import test from "node:test";
import assert from "node:assert/strict";
import { identity, totp } from "./identity.js";
import { randomUUID } from "node:crypto";
test("TOTP vector", () =>
  assert.equal(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1), "287082"));
test("verification, reset, TOTP, recovery and session revocation", () => {
  const s = { users: [], sessions: {}, log: [] };
  let code, sid;
  const auth = identity(s, (_, kind, c) => (code = c));
  const call = (a, p = {}, u = s.users[0]) =>
    auth.handle(a, p, u, sid, { setHeader: (_, c) => (sid = c.slice(4, 52)) });
  const email = "customer@example.test",
    password = randomUUID();
  const registration = {
    email,
    password,
    confirm: password,
    first: "A",
    last: "B",
    terms: "on",
    privacy: "on",
    admin: true,
  };
  assert.throws(() => call("register", { ...registration, terms: false }));
  call("register", registration);
  assert.equal(s.users[0].admin, false);
  call("verify", { code });
  assert.throws(() => call("verify", { code }));
  const { secret } = call("beginMfa", { current: password });
  const { codes } = call("enableMfa", { code: totp(secret) });
  call("logout");
  assert.throws(() => call("login", { email, password }));
  call("login", { email, password, factor: codes[0] });
  assert.throws(() => call("login", { email, password, factor: codes[0] }));
  call("forgot", { email });
  const reset = { email, code, password: randomUUID(), factor: codes[1] };
  call("reset", reset);
  assert.equal(Object.keys(s.sessions).length, 0);
  assert.throws(() => call("reset", reset));
  call("login", { email, password: reset.password, factor: codes[2] });
  call("logoutAll");
  assert.equal(Object.keys(s.sessions).length, 0);
});
