import { database, migrate } from "./commerce.js";
import { staging } from "./staging.js";
import { adapter, call, remoteTransport } from "./engine.js";
import { expire, fulfill, processPower } from "./worker.js";
import { statSync } from "node:fs";
import { totalmem, availableParallelism } from "node:os";
export function configuration(e) {
  function requireField(ok, key) {
    if (!ok) throw Error("Invalid or missing " + key);
  }
  requireField(
    e.NODE_ENV === "production" && /^postgres(ql)?:\/\//.test(e.DATABASE_URL),
    "production database",
  );
  requireField(
    (/^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(e.PUBLIC_ORIGIN) &&
      new URL(e.PUBLIC_ORIGIN).origin === e.PUBLIC_ORIGIN) ||
      (e.APEX_MANAGER === "supervisor" &&
        ["panel", "remote", "docker"].includes(e.APEX_HOST) &&
        e.PUBLIC_ORIGIN === "http://localhost:7777"),
    "PUBLIC_ORIGIN",
  );
  const host = e.APEX_HOST || "local";
  requireField(
    ["local", "dir", "remote", "panel", "docker"].includes(host),
    "host mode",
  );
  if (host === "panel") {
    requireField(!e.IMAGE_MAP || e.IMAGE_MAP === "{}", "panel mode");
    return { limits: null, images: {}, choices: [], host };
  }
  const limits = { cpu: +e.CPU_MILLI, ram: +e.RAM_MIB, disk: +e.DISK_GIB };
  requireField(
    Object.values(limits).every((n) => Number.isSafeInteger(n) && n > 0),
    "capacity",
  );
  const images = JSON.parse(e.IMAGE_MAP || "{}"),
    choices = [];
  for (const [engine, map] of Object.entries(images)) {
    requireField(["Docker", "Incus LXC"].includes(engine), "engine");
    for (const [image, digest] of Object.entries(map)) {
      requireField(["Ubuntu 24.04", "Debian 12"].includes(image), "image");
      requireField(
        (engine === "Docker"
          ? /^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/
          : /^[a-f0-9]{64}$/
        ).test(digest),
        "pinned image",
      );
      choices.push({ engine, image });
    }
  }
  requireField(choices.length, "IMAGE_MAP");
  if (host === "docker")
    requireField(
      choices.length === 1 &&
        choices[0].engine === "Docker" &&
        choices[0].image === "Debian 12",
      "Docker profile",
    );
  if (host === "remote")
    requireField(
      choices.every((c) => c.engine === "Incus LXC"),
      "remote engine",
    );
  return { limits, images, choices, host };
}
export async function dispatch(db, manage) {
  await db.query(
    "INSERT INTO service_health VALUES ('worker',now()) ON CONFLICT(name) DO UPDATE SET seen=now()",
  );
  await expire(db, manage);
  await processPower(db, manage);
  const { rows } = await db.query(
    "SELECT id,purchase FROM outbox WHERE kind='provision' AND delivered IS NULL AND (retry_at IS NULL OR retry_at<=now()) ORDER BY attempts,id LIMIT 20",
  );
  for (const row of rows) {
    try {
      await fulfill(db, row.purchase, manage);
      await db.query("UPDATE outbox SET delivered=now() WHERE id=$1", [row.id]);
    } catch {
      await db.query(
        "UPDATE outbox SET attempts=attempts+1,retry_at=now()+interval '15 seconds'*least(20,attempts+1) WHERE id=$1",
        [row.id],
      );
      console.error("Provisioning failed", row.purchase);
    }
  }
}
async function main(mode) {
  if (process.platform !== "linux" || process.getuid() === 0)
    throw Error("Use an unprivileged Linux service user");
  const e = process.env,
    { limits, images, choices, host } = configuration(e);
  const db = database(e.DATABASE_URL);
  if (mode === "migrate") {
    await migrate(db);
    await db.close();
    return;
  }
  await db.query("SELECT id FROM purchases LIMIT 0");
  const fleet = host === "docker" && e.APEX_V5 === "1";
  if (fleet) choices.push({ engine: "Docker", image: "Ubuntu 24.04" });
  if (mode === "web") {
    const server = staging(
      db,
      null,
      e.PUBLIC_ORIGIN,
      limits,
      choices,
      fleet ? "fleet" : host,
    );
    server.listen(7777, "127.0.0.1");
    process.on("SIGTERM", () => server.close(() => db.close()));
    return;
  }
  if (host === "panel") throw Error("Panel only: no worker");
  const send = host === "remote" ? remoteTransport(e) : call;
  if (
    host !== "remote" &&
    (limits.cpu > availableParallelism() * 1000 ||
      limits.ram >= totalmem() / 1048576)
  )
    throw Error("Reduce sellable capacity below host capacity");
  for (const engine of new Set(choices.map((c) => c.engine))) {
    const path =
      engine === "Docker"
        ? "/var/run/docker.sock"
        : "/var/lib/incus/unix.socket";
    if (host !== "remote" && !statSync(path).isSocket())
      throw Error("Engine socket unavailable");
    for (const digest of Object.values(images[engine])) {
      if (engine === "Docker")
        await send(engine, "GET", "/v1.47/images/" + digest + "/json");
      else {
        await send(engine, "GET", "/1.0/images/" + digest);
        await send(engine, "GET", "/1.0/storage-pools/apexdock");
      }
    }
  }
  if (mode === "doctor") {
    console.log(
      "Database, capacity settings, engine access and configured images checked",
    );
    await db.close();
    return;
  }
  const bridge = fleet
    ? (await import("./control5.js")).bridge(db, limits)
    : null;
  const manage = fleet
    ? (await import("./fleet.js")).manage
    : adapter(images, send, host === "docker");
  let stopping = false;
  process.on("SIGTERM", () => {
    stopping = true;
    bridge?.close();
  });
  while (!stopping) {
    try {
      await dispatch(db, manage);
    } catch {
      console.error("Worker cycle failed");
    }
    if (!stopping) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  await db.close();
}
if (
  ["web", "worker", "migrate", "doctor"].includes(process.argv[2]) &&
  process.argv[1]?.endsWith("vps.js")
)
  await main(process.argv[2]);
