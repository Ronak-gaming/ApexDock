import assert from "node:assert/strict";
const origin = "http://localhost:7777";
let cookie = "";
const api = async (path, p = {}) => {
  const r = await fetch("http://127.0.0.1:7777/" + path, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(p),
  });
  assert.equal(r.status, 200, path + " " + (p.action || ""));
  cookie = r.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return r.json();
};
await api("login", {
  email: "admin@example.test",
  password: "fixture-only-password",
});
await api("customer", {
  email: "guest@example.test",
  password: "fixture-only-password",
});
const state = await api("state");
await api("control", {
  action: "place",
  id: "local",
  name: "Test",
  region: "East",
  address: "127.0.0.1",
});
const { id } = await api("assign", {
  email: "guest@example.test",
  plan: state.plans[0].id,
  months: 1,
  name: "demo",
  node: "local",
  engine: "Docker",
  image: "Debian 12",
});
const control = (action, p = {}) => api("control", { action, id, ...p });
const wait = async (state) => {
  for (let i = 0; i < 45; i++) {
    const o = (await api("state")).orders.find((x) => x.id === id);
    if (o?.state === state) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw Error("Timeout " + state);
};
await wait("running");
console.log("Provisioning passed");
await control("resize", { cpu: 400, ram: 512 });
await control("settings", { name: "demo", days: 1 });
await control("mkdir", { path: "data" });
await control("upload", { path: "data/demo", data: "YWJj" });
await control("rename", { path: "data/demo", new: "x" });
assert.equal((await control("download", { path: "data/x" })).data, "YWJj");
assert.ok((await control("list", { path: "data" })).files.length);
await control("backup", { description: "test" });
await control("remove", { path: "data/x" });
const archive = (await control("archives")).rows[0].id;
await api("power", { id, action: "stop" });
await wait("stopped");
await control("restore", { archive, confirm: "demo" });
assert.equal((await control("download", { path: "data/x" })).data, "YWJj");
await control("forget", { archive });
console.log("Files and backups passed");
await api("power", { id, action: "stop" });
await wait("stopped");
await control("network", {
  online: true,
  ports: [{ guest: 8080, host: 22003 }],
  confirm: "demo",
});
assert.ok((await control("overview")).ip);
await api("power", { id, action: "stop" });
await wait("stopped");
await control("reinstall", { image: "Ubuntu 24.04", confirm: "demo" });
await api("login", {
  email: "guest@example.test",
  password: "fixture-only-password",
});
const { token } = await control("open");
await control("io", { token, input: "pwd\r", cols: 80, rows: 24 });
await control("close", { token });
assert.ok((await control("activity")).rows.length);
console.log("Console, activity, network and reinstall passed");
if (process.env.BROWSER_TEST)
  await (await import("./browser5.js")).browserCheck();
await api("login", {
  email: "admin@example.test",
  password: "fixture-only-password",
});
await api("power", { id, action: "stop" });
await wait("stopped");
await control("delete", { confirm: "demo" });
assert.equal((await api("state")).orders.length, 0);
console.log("Deletion passed");
