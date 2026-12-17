import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import pg from "pg";
function ensure(value) {
  if (!value) throw Error("Order validation failed");
}
export function database(url) {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  return {
    query: (...args) => pool.query(...args),
    close: () => pool.end(),
    transaction: async (fn) => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const result = await fn(c);
        await c.query("COMMIT");
        return result;
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    },
  };
}
export async function migrate(db) {
  await db.transaction(async (c) => {
    for (const stmt of readFileSync(
      new URL("001.sql", import.meta.url),
      "utf8",
    ).split(";"))
      if (stmt.trim()) await c.query(stmt);
  });
}
export function phonepe(config) {
  const {
    clientId,
    secret,
    version,
    username,
    password,
    redirect,
    production,
  } = config;
  ensure(
    [clientId, secret, version, username, password, redirect].every(Boolean) &&
      new URL(redirect).protocol === "https:",
  );
  const sdk = createRequire(import.meta.url)("@phonepe-pg/pg-sdk-node");
  const client = sdk.StandardCheckoutClient.getInstance(
    clientId,
    secret,
    Number(version),
    production ? sdk.Env.PRODUCTION : sdk.Env.SANDBOX,
    false,
  );
  return {
    pay: (o) =>
      client.pay(
        sdk.StandardCheckoutPayRequest.builder()
          .merchantOrderId(o.id)
          .amount(Number(o.paise))
          .redirectUrl(redirect)
          .build(),
      ),
    validate: (header, body) =>
      client.validateCallback(username, password, header, body).payload,
    status: (id) => client.getOrderStatus(id, true),
  };
}
export function commerce(db, gateway, limits) {
  const one = async (c, q, args) => (await c.query(q, args)).rows[0];
  async function reserve(
    email,
    { plan, engine, image, name, months, node = "local" },
    manual = false,
  ) {
    ensure(/^[a-z][a-z0-9-]{1,31}$/.test(name) && [1, 3, 12].includes(months));
    return db.transaction(async (c) => {
      await c.query("LOCK TABLE purchases IN SHARE ROW EXCLUSIVE MODE");
      ensure(
        !(await one(
          c,
          "SELECT id FROM purchases WHERE email=$1 AND name=$2 AND (status IN ('assigned','paid','running') OR (status='reserved' AND hold_until>now()))",
          [email, name],
        )),
      );
      const p = await one(c, "SELECT * FROM plans WHERE id=$1 AND active", [
        plan,
      ]);
      ensure(p);
      const usage = await one(
        c,
        "SELECT sum(cpu) cpu,sum(ram) ram,sum(disk) disk FROM purchases WHERE status IN ('paid','running','assigned') OR (status='reserved' AND hold_until>now())",
        [],
      );
      for (const k of ["cpu", "ram", "disk"])
        ensure(Number(usage[k]) + p[k] <= limits[k]);
      const order = await one(
        c,
        "INSERT INTO purchases(id,email,plan,engine,image,name,months,cpu,ram,disk,paise) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
        [
          randomUUID(),
          email,
          plan,
          engine,
          image,
          name,
          months,
          p.cpu,
          p.ram,
          p.disk,
          manual ? 0 : Number(p.paise) * months,
        ],
      );
      if (manual) {
        await c.query("UPDATE purchases SET node=$2 WHERE id=$1", [
          order.id,
          node,
        ]);
        ensure(!gateway);
        await c.query("UPDATE purchases SET status='assigned' WHERE id=$1", [
          order.id,
        ]);
        await c.query(
          "INSERT INTO outbox(id,purchase,kind) VALUES($1,$2,'provision')",
          [randomUUID(), order.id],
        );
        order.status = "assigned";
      }
      return order;
    });
  }
  async function checkout(email, id) {
    const o = await one(
      db,
      "SELECT * FROM purchases WHERE id=$1 AND email=$2 AND status='reserved' AND hold_until>now() AND gateway_id IS NULL",
      [id, email],
    );
    ensure(o);
    const r = await gateway.pay(o);
    ensure(r.orderId && new URL(r.redirectUrl).protocol === "https:");
    ensure(
      await one(
        db,
        "UPDATE purchases SET gateway_id=$2 WHERE id=$1 AND gateway_id IS NULL RETURNING id",
        [id, r.orderId],
      ),
    );
    return r.redirectUrl;
  }
  async function callback(header, body) {
    const p = gateway.validate(header, body);
    ensure(p?.orderId && p.state === "COMPLETED");
    const o = await one(db, "SELECT * FROM purchases WHERE gateway_id=$1", [
      p.orderId,
    ]);
    ensure(o);
    const v = await gateway.status(o.id);
    ensure(
      v.state === "COMPLETED" &&
        v.orderId === o.gateway_id &&
        (!v.merchantOrderId || v.merchantOrderId === o.id) &&
        (!p.merchantOrderId || p.merchantOrderId === o.id) &&
        Number(o.paise) === v.amount &&
        (p.amount === undefined || p.amount === v.amount) &&
        [p.currency, v.currency].every(
          (c) => c === undefined || c === o.currency,
        ),
    );
    return db.transaction(async (c) => {
      const locked = await one(
        c,
        "SELECT *, hold_until>now() valid FROM purchases WHERE id=$1 FOR UPDATE",
        [o.id],
      );
      if (locked.status !== "reserved") return locked.status;
      await c.query(
        "INSERT INTO receipts(purchase,gateway_id,paise) VALUES($1,$2,$3)",
        [o.id, v.orderId, v.amount],
      );
      const status = locked.valid ? "paid" : "review";
      await c.query("UPDATE purchases SET status=$2 WHERE id=$1", [
        o.id,
        status,
      ]);
      await c.query("INSERT INTO outbox(id,purchase,kind) VALUES($1,$2,$3)", [
        randomUUID(),
        o.id,
        locked.valid ? "provision" : "review",
      ]);
      return status;
    });
  }
  return { reserve, checkout, callback };
}
