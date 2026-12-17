import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import fs from "node:fs";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { control, ports } from "./control5.js";
import { flags, terminal } from "./fleet.js";
import { migrate, commerce } from "./commerce.js";
import { staging } from "./staging.js";
import { once } from "node:events";
const limits = { cpu: 1500, ram: 5120, disk: 30 };
test("Docker v5 private network, SSH key, storage and port policy", () => {
  const base = {
    cpu: 500,
    ram: 512,
    image: "Debian 12",
    id: randomUUID(),
    settings: {},
  };
  const args = flags(base);
  assert.ok(
    args.includes("none") &&
      args.includes("10000:10000") &&
      args.includes("--read-only") &&
      args.includes("apex-" + base.id + "-home:/home/tenant"),
  );
  assert.ok(!args.includes("-p"));
  const pub = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32);
  const key =
    "ssh-ed25519 " +
    Buffer.concat([
      Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
      pub,
    ]).toString("base64");
  base.settings = {
    online: true,
    key,
    ports: ports({ key, ssh: 22001, ports: [{ guest: 8080, host: 22000 }] }),
  };
  assert.ok(flags(base).includes("127.0.0.1:22001:2222/tcp"));
  assert.throws(() => ports({ key: "unsupported", ports: [] }));
  for (const [guest, host] of [
    [22, 22000],
    [1024, 22],
    [2222, 22000],
    [1024, 70000],
  ])
    assert.throws(() => ports({ ports: [{ guest, host }] }));
});
test("Management enforces ownership, roles, disabled accounts and suspension", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await migrate(db);
  await migrate(db);
  await db.exec(
    "INSERT INTO plans VALUES ('launch','Launch',100,500,2048,15,true); INSERT INTO accounts VALUES ('owner','customer','{}'),('other','customer','{}'),('admin','super','{}')",
  );
  const o = await commerce(db, null, limits).reserve(
    "owner",
    {
      name: "demo",
      months: 1,
      node: "local",
      plan: "launch",
      engine: "Docker",
      image: "Ubuntu 24.04",
    },
    true,
  );
  await db.exec(
    "UPDATE purchases SET status='running'; INSERT INTO workloads SELECT id,'running',now()+interval '1 day' FROM purchases",
  );
  const api = (email, action, extra = {}) =>
    control(db, limits, {
      email,
      sid: "example",
      p: { id: o.id, action, ...extra },
    });
  assert.equal((await api("owner", "locations")).places[0].id, "local");
  for (const action of [
    "open",
    "io",
    "list",
    "download",
    "backup",
    "restore",
    "settings",
    "delete",
    "activity",
    "overview",
  ])
    await assert.rejects(api("other", action));
  await assert.rejects(api("owner", "resize", { cpu: 500, ram: 256 }));
  await assert.rejects(api("admin", "resize", { cpu: 2000, ram: 9000 }));
  await api("owner", "settings", { name: "renamed" });
  assert.equal((await api("owner", "activity")).rows[0].action, "settings");
  assert.deepEqual((await api("owner", "archives")).rows, []);
  await assert.rejects(
    terminal(o, { action: "io", token: "unknown" }, "example"),
  );
  await db.exec("UPDATE workloads SET state='suspended'");
  await assert.rejects(api("owner", "archives"));
  await db.exec(
    "UPDATE accounts SET profile='{\"disabled\":true}' WHERE email='owner'",
  );
  await assert.rejects(api("owner", "activity"));
});
test("v5 server delivers terminal and file UI resources and blocks anonymous control", async (t) => {
  const s = staging({}, null, "https://example.org", limits, [], "fleet");
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  t.after(() => s.close());
  const url = "http://127.0.0.1:" + s.address().port;
  for (const path of [
    "/console.css",
    "/console.js",
    "/xterm.js",
    "/fit.js",
    "/xterm.css",
  ])
    assert.ok((await (await fetch(url + path)).text()).length > 500);
  assert.equal(
    (
      await fetch(url + "/control", {
        method: "POST",
        headers: {
          origin: "https://example.org",
          "content-type": "application/json",
        },
        body: "{}",
      })
    ).status,
    400,
  );
});
test("Location picker and management tabs render for an administrator", async (t) => {
  const dom = new JSDOM(fs.readFileSync("stage.html", "utf8"), {
    runScripts: "outside-only",
  });
  t.after(() => dom.window.close());
  const w = dom.window,
    d = w.document;
  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  w.eval(fs.readFileSync("console.js", "utf8"));
  const o = {
    node: "local",
    state: "running",
    name: "demo",
    cpu: 500,
    ram: 512,
    id: randomUUID(),
  };
  w.fleetUI.mount(
    {
      places: [{ id: "local", name: "Paris", region: "FR" }],
      available: ["local"],
      orders: [o],
      choices: [{ image: "Debian 12" }],
    },
    true,
    async () => ({ settings: {}, rows: [], files: [] }),
    () => {},
  );
  assert.equal(d.querySelector("[name=node]").value, "local");
  w.fleetUI.buttons(d.querySelector("#orders"), o);
  await d.querySelector("#fleet button").onclick();
  assert.match(d.querySelector("dialog").textContent, /Paris/);
  await d.querySelector("#orders button").onclick();
  for (const label of ["Files", "Network", "Settings", "Backups", "Activity"]) {
    const b = [...d.querySelectorAll("dialog nav button")].find(
      (b) => b.textContent === label,
    );
    await b.onclick();
    assert.equal(d.querySelector(".workspace .message").textContent, "");
  }
});
