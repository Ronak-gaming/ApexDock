import { requestPower } from "./worker.js";
import http from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { credentials, matches } from "./identity.js";
import { database, migrate, commerce, phonepe } from "./commerce.js";
const hash = (s) => createHash("sha256").update(s).digest("hex");
function check(ok) {
  if (!ok) throw Error("Request declined");
}
export function staging(
  db,
  gateway,
  origin,
  limits,
  choices = [],
  host = "local",
) {
  const fleet = host === "fleet";
  const rpc = async (msg) => (await import("./control5.js")).rpc(msg);
  const service = commerce(db, gateway, limits);
  const sessions = new Map(),
    attempts = new Map();
  const one = async (sql, args) => (await db.query(sql, args)).rows[0];
  return http.createServer(async (req, res) => {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'" +
        (fleet ? "; style-src 'self' 'unsafe-inline'" : ""),
    );
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const json = (data) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    };
    try {
      if (fleet && req.method === "GET") {
        const assets = {
          "/console.js": "console.js",
          "/console.css": "console.css",
          "/xterm.js": "node_modules/@xterm/xterm/lib/xterm.js",
          "/fit.js": "node_modules/@xterm/addon-fit/lib/addon-fit.js",
          "/xterm.css": "node_modules/@xterm/xterm/css/xterm.css",
        };
        if (Object.hasOwn(assets, req.url)) {
          res.setHeader(
            "Content-Type",
            req.url.endsWith(".css") ? "text/css" : "text/javascript",
          );
          return res.end(readFileSync(assets[req.url]));
        }
      }
      if (req.method === "GET" && req.url === "/healthz") {
        await db.query("SELECT 1");
        return json({ ok: true });
      }
      if (req.method === "GET" && req.url === "/mode")
        return json({ private: !gateway });
      if (
        req.method === "GET" &&
        ["/", "/stage.js", "/style.css"].includes(req.url)
      ) {
        const file = req.url === "/" ? "stage.html" : req.url.slice(1);
        res.setHeader(
          "Content-Type",
          {
            "stage.html": "text/html",
            "stage.js": "text/javascript",
            "style.css": "text/css",
          }[file] + "; charset=utf-8",
        );
        return res.end(readFileSync(file));
      }
      check(req.method === "POST");
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        check(
          raw.length < (fleet && req.url === "/control" ? 11900000 : 64000),
        );
      }
      if (req.url === "/phonepe/callback") {
        check(gateway && req.headers.authorization);
        await service.callback(req.headers.authorization, raw);
        return json({ ok: true });
      }
      check(
        req.headers.origin === origin &&
          req.headers["content-type"] === "application/json",
      );
      const p = JSON.parse(raw);
      const sid = hash(
        req.headers.cookie?.match(/__Host-apex=([a-f0-9]{64})/)?.[1] || "",
      );
      for (const [key, value] of sessions)
        if (value.end < Date.now()) sessions.delete(key);
      if (req.url === "/login") {
        const email = p.email.trim().toLowerCase();
        check(email.length < 255);
        const minute = Math.floor(Date.now() / 60000);
        if (!attempts.has(minute)) {
          attempts.clear();
          attempts.set(minute, 0);
        }
        attempts.set(minute, attempts.get(minute) + 1);
        check(attempts.get(minute) <= 30);
        const account = await one(
          "SELECT profile FROM accounts WHERE email=$1",
          [email],
        );
        check(
          account &&
            !account.profile.disabled &&
            matches(account.profile, p.password),
        );
        const key = randomBytes(32).toString("hex");
        sessions.delete(sid);
        sessions.set(hash(key), {
          email,
          end: Date.now() + 3600000,
          version: account.profile.version,
        });
        res.setHeader(
          "Set-Cookie",
          "__Host-apex=" + key + "; Secure; HttpOnly; SameSite=Strict; Path=/",
        );
        return json({ ok: true });
      }
      const session = sessions.get(sid);
      check(session);
      const { email } = session;
      const account = await one(
        "SELECT role,profile FROM accounts WHERE email=$1",
        [email],
      );
      check(
        account &&
          !account.profile.disabled &&
          account.profile.version === session.version,
      );
      const log = async (action, target) => {
        if (fleet)
          await db.query(
            "INSERT INTO activity(actor,action,target) VALUES($1,$2,$3)",
            [email, action, target],
          );
      };
      if (fleet && req.url === "/control")
        return json(await rpc({ email, sid, p }));
      switch (req.url) {
        case "/customer": {
          check(!gateway && ["super", "admin"].includes(account.role));
          const address = p.email.trim().toLowerCase();
          check(
            address.length <= 254 &&
              /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address) &&
              typeof p.password === "string" &&
              p.password.length >= 12,
          );
          await db.query("INSERT INTO accounts VALUES ($1,'customer',$2)", [
            address,
            JSON.stringify({
              ...credentials(p.password),
              version: randomBytes(16).toString("hex"),
            }),
          ]);
          await log("customer", address);
          return json({ ok: true });
        }
        case "/password": {
          check(
            matches(account.profile, p.current) &&
              p.password.length >= 12 &&
              p.password === p.confirm,
          );
          const v = randomBytes(16).toString("hex");
          await db.query(
            "UPDATE accounts SET profile=profile || $2::jsonb WHERE email=$1",
            [email, JSON.stringify({ ...credentials(p.password), version: v })],
          );
          session.version = v;
          return json({ ok: true });
        }
        case "/logout":
          sessions.delete(sid);
          res.setHeader(
            "Set-Cookie",
            "__Host-apex=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
          );
          return json({});
        case "/state": {
          const plans = (
            await db.query("SELECT * FROM plans WHERE active ORDER BY paise")
          ).rows;
          const orders = (
            await db.query(
              "SELECT p.id,p.node,p.email,p.engine,p.image,p.cpu,p.ram,p.disk,p.name,p.status,p.paise,(SELECT attempts FROM outbox WHERE purchase=p.id AND kind='provision' AND delivered IS NULL) retries,w.state,w.expires,(SELECT status FROM operations WHERE purchase=p.id ORDER BY created DESC LIMIT 1) AS operation FROM purchases p LEFT JOIN workloads w ON p.id=w.purchase WHERE (p.email=$1 OR $2) AND p.status<>'deleted' ORDER BY p.created DESC",
              [email, ["super", "admin"].includes(account.role)],
            )
          ).rows;
          const admin = ["super", "admin"].includes(account.role);
          const customers =
            !gateway && admin
              ? (
                  await db.query(
                    "SELECT email FROM accounts WHERE role='customer' AND coalesce((profile->>'disabled')::boolean,false)=false ORDER BY email",
                  )
                ).rows.map((r) => r.email)
              : [];
          return json({
            email,
            plans,
            orders,
            role: account.role,
            choices,
            host,
            customers,
            ...(fleet
              ? await rpc({ email, sid, p: { action: "locations" } })
              : {}),
            limits: admin ? limits : null,
            worker: !!(await one(
              "SELECT 1 FROM service_health WHERE name='worker' AND seen>now()-interval '90 seconds'",
              [],
            )),
            private: !gateway,
          });
        }
        case "/power":
          check(host !== "panel");
          {
            const task = await requestPower(db, email, p.id, p.action);
            await log(p.action, p.id);
            return json({ task });
          }
        case "/assign": {
          check(host !== "panel");
          check(
            !gateway &&
              ["admin", "super"].includes(account.role) &&
              choices.some((v) => v.engine === p.engine && v.image === p.image),
          );
          check(
            await one(
              "SELECT email FROM accounts WHERE email=$1 AND role='customer' AND coalesce((profile->>'disabled')::boolean,false)=false",
              [p.email],
            ),
          );
          if (fleet) {
            check(
              (
                await rpc({ email, sid, p: { action: "locations" } })
              ).places.some((l) => l.id === p.node),
            );
          } else p.node = "local";
          const order = await service.reserve(p.email, p, true);
          await log("assign", order.id);
          return json(order);
        }
        case "/checkout": {
          check(gateway);
          check(account.role === "customer");
          const order = await service.reserve(email, p);
          return json({ redirect: await service.checkout(email, order.id) });
        }
        default:
          check(false);
      }
    } catch {
      res.statusCode = 400;
      json({
        error: "Request declined. Check credentials, plan and capacity.",
      });
    }
  });
}
if (process.argv[2] === "serve") {
  const e = process.env;
  check(
    process.platform === "linux" &&
      e.NODE_ENV === "staging" &&
      e.DATABASE_URL &&
      new URL(e.PUBLIC_ORIGIN).protocol === "https:",
  );
  const db = database(e.DATABASE_URL);
  await migrate(db);
  const gateway = phonepe({
    clientId: e.PHONEPE_ID,
    version: e.PHONEPE_VERSION,
    secret: e.PHONEPE_SECRET,
    username: e.CALLBACK_USER,
    password: e.CALLBACK_PASSWORD,
    redirect: e.PUBLIC_ORIGIN + "/",
    production: false,
  });
  staging(db, gateway, e.PUBLIC_ORIGIN, {
    cpu: Number(e.CPU_MILLI),
    ram: Number(e.RAM_MIB),
    disk: Number(e.DISK_GIB),
  }).listen(7777, "127.0.0.1");
}
