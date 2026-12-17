import { test } from "node:test";
import assert from "node:assert/strict";
import { configuration, dispatch } from "./vps.js";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "./commerce.js";
import { credentials } from "./identity.js";
import { randomUUID } from "node:crypto";
import { staging } from "./staging.js";
import { once } from "node:events";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
const origin = "https://panel.example.test";
const env = {
  NODE_ENV: "production",
  PUBLIC_ORIGIN: origin,
  DATABASE_URL: "postgres://localhost/apex",
  CPU_MILLI: "1000",
  RAM_MIB: "4096",
  DISK_GIB: "40",
  IMAGE_MAP: JSON.stringify({
    Docker: { "Debian 12": "example/app@sha256:" + "a".repeat(64) },
  }),
};
test("private configuration refuses insecure origins, missing images and invalid quotas", () => {
  for (const change of [
    { PUBLIC_ORIGIN: "http://localhost" },
    { IMAGE_MAP: "{}" },
    { CPU_MILLI: "0" },
    { NODE_ENV: "development" },
  ])
    assert.throws(() => configuration({ ...env, ...change }));
});
test("VPS private assignment, isolation, execution, retries and UI", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await migrate(db);
  const { limits, choices } = configuration(env);
  const pass = randomUUID();
  for (const role of ["super", "customer", "support"])
    await db.query("INSERT INTO accounts VALUES($1,$2,$3)", [
      role + "@example.test",
      role,
      JSON.stringify(credentials(pass)),
    ]);
  await db.exec(
    "INSERT INTO plans VALUES ('launch','Launch',14900,500,2048,15,true)",
  );
  const server = staging(db, null, origin, limits, choices);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  let cookie = "";
  async function api(path, p = {}, expected = 200) {
    const res = await fetch(base + "/" + path, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify(p),
    });
    assert.equal(res.status, expected);
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return res.json();
  }
  const order = {
    email: "customer@example.test",
    name: "web",
    plan: "launch",
    months: 1,
    image: "Debian 12",
    engine: "Docker",
  };
  for (const role of ["customer", "support", "super"]) {
    await api("login", { email: role + "@example.test", password: pass });
    await api("checkout", order, 400);
    if (role !== "super") await api("assign", order, 400);
  }
  await api("assign", { ...order, image: "Ubuntu 24.04" }, 400);
  await api("customer", { email: "new@example.test", password: pass });
  const o = await api("assign", order);
  await api("assign", order, 400);
  assert.equal(o.status, "assigned");
  assert.equal(+o.paise, 0);
  const calls = [];
  const manage = async (_, a) => calls.push(a);
  await dispatch(db, manage);
  await dispatch(db, manage);
  assert.deepEqual(calls, ["provision"]);
  assert.equal((await db.query("SELECT * FROM receipts")).rows.length, 0);
  const data = await api("state");
  const dom = new JSDOM(readFileSync("stage.html", "utf8"), {
    runScripts: "outside-only",
    url: origin,
  });
  t.after(() => dom.window.close());
  dom.window.fetch = async () => ({ ok: true, json: async () => data });
  await dom.window.eval(readFileSync("stage.js", "utf8") + "\nrefresh()");
  assert.equal(
    dom.window.document.querySelector("#owner select").options.length,
    2,
  );
  assert.equal(
    dom.window.document.querySelector("#login [name=email]").tagName,
    "INPUT",
  );
  assert.match(
    dom.window.document.querySelector("#heartbeat").textContent,
    /ONLINE/,
  );
  assert.equal(dom.window.document.querySelectorAll("progress").length, 3);
  assert.equal(
    dom.window.document.querySelector("#order button").textContent,
    "Assign container",
  );
  assert.match(
    dom.window.document.querySelector("#orders").textContent,
    /running/,
  );
  await api("login", { email: "support@example.test", password: pass });
  assert.equal((await api("state")).orders.length, 0);
  await api("customer", { email: "other@example.test", password: pass }, 400);
  await api("power", { id: o.id, action: "stop" }, 400);
  await api("login", { email: order.email, password: pass });
  await api("power", { id: o.id, action: "stop" });
  await dispatch(db, manage);
  assert.deepEqual(calls, ["provision", "stop"]);
  await api("login", { email: "super@example.test", password: pass });
  await api("power", { id: o.id, action: "suspend" });
  await dispatch(db, manage);
  await api("login", { email: order.email, password: pass });
  for (const action of ["restart", "start", "stop"])
    await api("power", { id: o.id, action }, 400);
});
test("non-KVM profiles validate image and quota settings", () => {
  const images = JSON.stringify({
    "Incus LXC": { "Debian 12": "a".repeat(64) },
  });
  for (const host of ["remote", "dir", "local"])
    assert.equal(
      configuration({ ...env, APEX_HOST: host, IMAGE_MAP: images }).host,
      host,
    );
  assert.throws(() => configuration({ ...env, APEX_HOST: "remote" }));
  assert.throws(() => configuration({ ...env, APEX_HOST: "panel" }));
  assert.equal(
    configuration({ ...env, APEX_HOST: "panel", IMAGE_MAP: "{}" }).choices
      .length,
    0,
  );
});
test("panel-only has working login, no assignment or power access", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await migrate(db);
  const password = randomUUID(),
    email = "admin@panel.test";
  await db.query("INSERT INTO accounts VALUES ($1,'super',$2)", [
    email,
    JSON.stringify(credentials(password)),
  ]);
  const server = staging(db, null, origin, null, [], "panel");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  let cookie = "";
  async function post(path, body = {}) {
    const res = await fetch(
      "http://127.0.0.1:" + server.address().port + "/" + path,
      {
        method: "POST",
        headers: { origin, cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return res;
  }
  assert.equal((await post("login", { email, password })).status, 200);
  const data = await (await post("state")).json();
  assert.equal(data.host, "panel");
  assert.equal((await post("assign")).status, 400);
  assert.equal((await post("power")).status, 400);
  const dom = new JSDOM(readFileSync("stage.html", "utf8"), {
    runScripts: "outside-only",
    url: origin,
  });
  t.after(() => dom.window.close());
  dom.window.fetch = async () => ({ ok: true, json: async () => data });
  await dom.window.eval(readFileSync("stage.js", "utf8") + "\nrefresh()");
  assert(dom.window.document.querySelector("#provision").hidden);
  assert.match(
    dom.window.document.querySelector("#heartbeat").textContent,
    /PANEL ONLY/,
  );
});
test("Supervisor private origin is limited to localhost and non-local engines", () => {
  const config = {
    ...env,
    APEX_MANAGER: "supervisor",
    APEX_HOST: "panel",
    IMAGE_MAP: "{}",
    PUBLIC_ORIGIN: "http://localhost:7777",
  };
  assert.equal(configuration(config).host, "panel");
  for (const override of [
    { APEX_MANAGER: "systemd" },
    { PUBLIC_ORIGIN: "http://example.com:7777" },
    { PUBLIC_ORIGIN: "http://localhost:80" },
    { APEX_HOST: "local", IMAGE_MAP: env.IMAGE_MAP },
  ])
    assert.throws(() => configuration({ ...config, ...override }));
});
