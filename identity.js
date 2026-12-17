import {
  argon2Sync,
  scryptSync,
  timingSafeEqual,
  randomBytes,
  createHash,
  createHmac,
} from "node:crypto";
const token = () => randomBytes(24).toString("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");
function requireValid(ok) {
  if (!ok) throw Error("Invalid details");
}
function derive(password, salt) {
  requireValid(
    typeof password === "string" &&
      password.length >= 10 &&
      password.length <= 256,
  );
  return argon2Sync("argon2id", {
    message: password,
    nonce: salt,
    parallelism: 1,
    memory: 19456,
    passes: 2,
    tagLength: 32,
  });
}
export function credentials(password) {
  const salt = token();
  return {
    salt,
    hash: derive(password, salt).toString("hex"),
    algorithm: "argon2id",
  };
}
export function matches(u, password) {
  if (!u || typeof password !== "string" || password.length > 256) return false;
  const hash =
    u.algorithm === "argon2id"
      ? derive(password, u.salt)
      : scryptSync(password, u.salt, 32);
  return timingSafeEqual(hash, Buffer.from(u.hash, "hex"));
}
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function totp(secret, step = Math.floor(Date.now() / 30000)) {
  const bits = Array.from(secret, (c) =>
    alphabet.indexOf(c).toString(2).padStart(5, "0"),
  ).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((v) => parseInt(v, 2)));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", key).update(buf).digest();
  return String(
    (h.readUInt32BE(h.at(-1) & 15) & 0x7fffffff) % 1000000,
  ).padStart(6, "0");
}
function factor(u, value) {
  if (!u.secret) return;
  const step = Math.floor(Date.now() / 30000);
  if (totp(u.secret, step) === value && step > (u.lastStep ?? 0)) {
    u.lastStep = step;
    return;
  }
  const index = u.recovery.indexOf(digest(String(value)));
  requireValid(index >= 0);
  u.recovery.splice(index, 1);
}
export function identity(s, send) {
  const rates = new Map();
  function log(u, event) {
    s.log.unshift({ email: u.email, event, time: Date.now() });
    s.log.length = Math.min(500, s.log.length);
  }
  function challenge(u, kind) {
    const code = token();
    send(u.email, kind, code);
    u[kind] = { hash: digest(code), end: Date.now() + 900000 };
  }
  function revoke(u, except) {
    for (const [key, row] of Object.entries(s.sessions))
      if (row.email === u.email && key !== except) delete s.sessions[key];
  }
  function state(u, sid) {
    return {
      verified: !!u.verified,
      mfa: !!u.secret,
      first: u.first,
      last: u.last,
      devices: Object.entries(s.sessions)
        .filter(([k, v]) => v.email === u.email && v.end > Date.now())
        .map(([k, v]) => ({ id: digest(k), current: k === sid, end: v.end })),
    };
  }
  function handle(a, p, user, sid, res) {
    if (
      ![
        "register",
        "login",
        "forgot",
        "reset",
        "verify",
        "resend",
        "logout",
        "logoutAll",
        "revoke",
        "password",
        "beginMfa",
        "enableMfa",
        "disableMfa",
      ].includes(a)
    )
      return null;
    const email = p.email?.trim().toLowerCase();
    if (!["logout", "logoutAll", "revoke"].includes(a)) {
      const key = user?.email || email || "anonymous";
      const now = Date.now();
      if (rates.size > 1000)
        for (const [k, v] of rates) if (v.end < now) rates.delete(k);
      const row = rates.get(key);
      if (!row || row.end < now) rates.set(key, { count: 1, end: now + 60000 });
      else requireValid(++row.count <= 15);
    }
    if (a === "forgot" || a === "reset") {
      const u = s.users.find((v) => v.email === email && !v.disabled);
      if (a === "forgot") {
        if (u) challenge(u, "reset");
        return {};
      }
      requireValid(
        u?.reset?.end > Date.now() &&
          u.reset.hash === digest(p.code) &&
          p.password.length >= 12,
      );
      const next = credentials(p.password);
      factor(u, p.factor);
      Object.assign(u, next);
      delete u.pending;
      delete u.reset;
      revoke(u);
      log(u, "Password reset");
      return {};
    }
    if (a === "login" || a === "register") {
      requireValid(
        email?.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
      );
      let u = s.users.find((v) => v.email === email);
      if (a === "register") {
        requireValid(
          !u &&
            p.first?.trim() &&
            p.last?.trim() &&
            p.terms === "on" &&
            p.privacy === "on" &&
            p.confirm === p.password &&
            p.password.length >= 12,
        );
        u = {
          email,
          first: p.first.trim(),
          last: p.last.trim(),
          accepted: Date.now(),
          admin: false,
          ...credentials(p.password),
        };
        challenge(u, "verify");
        s.users.push(u);
      } else {
        requireValid(u && !u.disabled && matches(u, p.password));
        factor(u, p.factor);
        if (!u.algorithm) Object.assign(u, credentials(p.password));
      }
      const key = token(),
        life = p.remember ? 2592000 : 86400;
      delete s.sessions[sid];
      s.sessions[key] = { email, end: Date.now() + life * 1000 };
      res.setHeader(
        "Set-Cookie",
        "sid=" +
          key +
          "; Path=/; HttpOnly; SameSite=Strict" +
          (p.remember ? "; Max-Age=" + life : ""),
      );
      log(u, "Signed in");
      return {};
    }
    requireValid(user);
    switch (a) {
      case "logout":
        delete s.sessions[sid];
        break;
      case "logoutAll":
        revoke(user);
        break;
      case "revoke":
        for (const [k, v] of Object.entries(s.sessions))
          if (v.email === user.email && digest(k) === p.id)
            delete s.sessions[k];
        break;
      case "verify":
        requireValid(
          user.verify?.end > Date.now() && user.verify.hash === digest(p.code),
        );
        user.verified = true;
        delete user.verify;
        break;
      case "resend":
        requireValid(!user.verified);
        challenge(user, "verify");
        break;
      case "beginMfa": {
        requireValid(!user.secret && matches(user, p.current));
        const secret = Array.from(
          randomBytes(32),
          (b) => alphabet[b % 32],
        ).join("");
        user.pending = { secret, end: Date.now() + 600000, sid: digest(sid) };
        return { secret };
      }
      case "enableMfa": {
        const pending = user.pending;
        requireValid(
          !user.secret &&
            pending?.end > Date.now() &&
            pending.sid === digest(sid) &&
            totp(pending.secret) === p.code,
        );
        user.secret = pending.secret;
        delete user.pending;
        const codes = Array.from({ length: 8 }, () => token().slice(0, 16));
        user.recovery = codes.map(digest);
        revoke(user, sid);
        log(user, "Two-factor enabled");
        return { codes };
      }
      case "disableMfa":
        requireValid(user.secret && matches(user, p.current));
        factor(user, p.factor);
        delete user.secret;
        delete user.recovery;
        delete user.lastStep;
        revoke(user, sid);
        break;
      case "password":
        requireValid(matches(user, p.current) && p.password.length >= 12);
        Object.assign(user, credentials(p.password));
        delete user.reset;
        delete user.pending;
        revoke(user, sid);
        break;
    }
    log(user, a);
    return {};
  }
  return { handle, state };
}
