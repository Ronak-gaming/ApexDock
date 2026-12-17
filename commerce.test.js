import { PGlite } from "@electric-sql/pglite";
import { commerce, migrate } from "./commerce.js";
import test from "node:test";
import assert from "node:assert/strict";
test("PostgreSQL capacity, checkout, authoritative reconciliation and idempotency", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await migrate(db);
  await migrate(db);
  await db.exec(
    "INSERT INTO accounts VALUES ('a','customer','{}');INSERT INTO plans VALUES ('small','Small',14900,500,2048,15,true)",
  );
  const response = { state: "COMPLETED", orderId: "gateway", amount: 14900 };
  const gateway = {
    pay: async () => ({
      orderId: "gateway",
      redirectUrl: "https://example.test",
    }),
    validate: () => response,
    status: async () => response,
  };
  const store = commerce(db, gateway, { cpu: 500, ram: 2048, disk: 15 });
  const order = {
    plan: "small",
    engine: "Docker",
    image: "Debian 12",
    months: 1,
    name: "test",
  };
  const p = await store.reserve("a", order);
  await assert.rejects(store.reserve("a", order));
  await assert.rejects(store.checkout("b", p.id));
  await store.checkout("a", p.id);
  response.amount = 1;
  await assert.rejects(store.callback());
  response.amount = 14900;
  response.currency = "USD";
  await assert.rejects(store.callback());
  response.currency = "INR";
  assert.equal(await store.callback(), "paid");
  assert.equal(await store.callback(), "paid");
  for (const table of ["receipts", "outbox"])
    assert.equal((await db.query("select * from " + table)).rows.length, 1);
  const jobs = [];
  const manage = async (o, a) => jobs.push(a);
  await fulfill(db, p.id, manage);
  await fulfill(db, p.id, manage);
  await assert.rejects(requestPower(db, "b", p.id, "stop"));
  await assert.rejects(requestPower(db, "a", p.id, "suspend"));
  await requestPower(db, "a", p.id, "stop");
  await processPower(db, manage);
  await requestPower(db, "a", p.id, "start");
  await processPower(db, manage);
  await db.exec("UPDATE workloads SET expires=now()-interval '1 day'");
  await expire(db, manage);
  assert.deepEqual(jobs, ["provision", "stop", "start", "stop"]);
});
import { requestPower, processPower, fulfill, expire } from "./worker.js";

import { staging } from "./staging.js";
import { credentials } from "./identity.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
test("staging HTTP routing, sessions, ownership, checkout, verified callback", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await migrate(db);
  const password = randomUUID(),
    email = "stage@example.test";
  await db.query("INSERT INTO accounts VALUES ($1,'customer',$2)", [
    email,
    JSON.stringify(credentials(password)),
  ]);
  await db.exec(
    "INSERT INTO plans VALUES ('small','Small',14900,500,2048,15,true)",
  );
  const origin = "https://stage.example.test";
  const response = { orderId: "pg", state: "COMPLETED", amount: 14900 };
  const server = staging(
    db,
    {
      pay: async () => ({ orderId: "pg", redirectUrl: origin }),
      validate: () => response,
      status: async () => response,
    },
    origin,
    { cpu: 500, ram: 2048, disk: 15 },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  let cookie = "";
  async function post(path, p = {}, status = 200, authorization = "") {
    const r = await fetch(
      "http://127.0.0.1:" + server.address().port + "/" + path,
      {
        method: "POST",
        headers: {
          cookie,
          origin,
          authorization,
          "content-type": "application/json",
        },
        body: JSON.stringify(p),
      },
    );
    assert.equal(r.status, status);
    cookie = r.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return r.json();
  }
  await post("state", {}, 400);
  await post("login", { email, password });
  assert.equal((await post("state")).plans.length, 1);
  await post("checkout", {
    plan: "small",
    engine: "Docker",
    image: "Debian 12",
    months: 1,
    name: "site",
  });
  await post("phonepe/callback", {}, 400);
  await post("phonepe/callback", {}, 200, "test");
  assert.equal((await post("state")).orders[0].status, "paid");
  await post("logout");
  await post("state", {}, 400);
});
