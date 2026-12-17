import { randomUUID } from "node:crypto";

import { adapter } from "./engine.js";
import { database } from "./commerce.js";
export async function fulfill(db, id, manage) {
  const {
    rows: [o],
  } = await db.query(
    "SELECT * FROM purchases WHERE id=$1 AND status IN ('paid','assigned')",
    [id],
  );
  if (!o) return;
  await manage(o, "provision");
  await db.transaction(async (c) => {
    const r = await c.query(
      "UPDATE purchases SET status='running' WHERE id=$1 AND status IN ('paid','assigned') RETURNING id",
      [id],
    );
    if (!r.rows.length) return;
    await c.query(
      "INSERT INTO workloads VALUES($1,'running',now()+$2::integer*interval '30 days')",
      [id, o.months],
    );
    if (o.status === "paid")
      await c.query(
        "INSERT INTO outbox(id,purchase,kind) VALUES($1,$2,'ready')",
        [randomUUID(), id],
      );
  });
}
export async function expire(db, manage) {
  const { rows } = await db.query(
    "SELECT p.* FROM purchases p JOIN workloads w ON w.purchase=p.id WHERE w.expires<=now() AND w.state!='expired'",
  );
  for (const o of rows) {
    try {
      await manage(o, "stop");
    } catch {
      console.error("Expiry stop failed", o.id);
      continue;
    }
    await db.query(
      "UPDATE workloads SET state='expired' WHERE purchase=$1 AND expires<=now()",
      [o.id],
    );
  }
}
export async function run(config) {
  if (
    process.platform !== "linux" ||
    config.NODE_ENV !== "staging" ||
    !config.DATABASE_URL ||
    !config.REDIS_URL ||
    !config.IMAGE_MAP
  )
    throw Error("Linux staging configuration required");
  const { Worker, Queue } = await import("bullmq");
  const { default: nodemailer } = await import("nodemailer");
  const db = database(config.DATABASE_URL);
  const manage = adapter(JSON.parse(config.IMAGE_MAP));
  const connection = { url: config.REDIS_URL, maxRetriesPerRequest: null };
  const queue = new Queue("apexdock", { connection });
  const smtp = config.SMTP_URL && nodemailer.createTransport(config.SMTP_URL);
  const worker = new Worker(
    "apexdock",
    async (job) => {
      const { purchase, kind } = job.data;
      if (kind === "provision") return fulfill(db, purchase, manage);
      const {
        rows: [order],
      } = await db.query("SELECT email,name FROM purchases WHERE id=$1", [
        purchase,
      ]);
      const text =
        "ApexDock · " +
        order.name +
        " · " +
        (kind === "ready"
          ? "Container started"
          : "Payment needs manual review");
      if (smtp)
        await smtp.sendMail({
          from: config.MAIL_FROM,
          to: order.email,
          subject: "ApexDock order update",
          text,
        });
      if (config.DISCORD_WEBHOOK) {
        const url = new URL(config.DISCORD_WEBHOOK);
        if (
          url.origin !== "https://discord.com" ||
          !url.pathname.startsWith("/api/webhooks/")
        )
          throw Error("Invalid webhook");
        const response = await fetch(url, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content: text,
            allowed_mentions: { parse: [] },
          }),
        });
        if (!response.ok) throw Error("Notification failed");
      }
    },
    { connection, concurrency: 1 },
  );
  worker.on("error", () => console.error("Queue connection error"));
  let busy = false;
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const { rows } = await db.query(
        "SELECT * FROM outbox WHERE delivered IS NULL LIMIT 50",
      );
      for (const r of rows) {
        await queue.add(
          r.kind,
          { purchase: r.purchase, kind: r.kind },
          {
            jobId: r.id,
            attempts: 5,
            backoff: { type: "exponential", delay: 5000 },
          },
        );
        await db.query("UPDATE outbox SET delivered=now() WHERE id=$1", [r.id]);
      }
      await processPower(db, manage);
      await expire(db, manage);
    } catch {
      console.error("Worker poll failed");
    } finally {
      busy = false;
    }
  }
  await poll();
  setInterval(poll, 15000);
}
if (process.argv[2] === "run") await run(process.env);
export async function requestPower(db, email, id, action) {
  const r = await db.query(
    `INSERT INTO operations(id,purchase,actor,action)
 SELECT $1,w.purchase,a.email,$4 FROM workloads w JOIN purchases p ON p.id=w.purchase JOIN accounts a ON a.email=$2
 WHERE w.purchase=$3 AND w.expires>now() AND (
 (a.role IN ('admin','super') AND (($4='resume' AND w.state='suspended') OR ($4='suspend' AND w.state!='suspended')))
 OR ((a.role IN ('admin','super') OR (a.role='customer' AND a.email=p.email))
 AND (($4='start' AND w.state='stopped') OR ($4 IN ('stop','restart') AND w.state='running'))))
 RETURNING id`,
    [randomUUID(), email, id, action],
  );
  if (!r.rows.length) throw Error("Invalid workload state");
  return r.rows[0].id;
}
export async function processPower(db, manage) {
  await db.transaction(async (c) => {
    const {
      rows: [job],
    } = await c.query(`SELECT o.id AS task,o.action,p.*,w.expires>now() valid
 FROM operations o JOIN purchases p ON p.id=o.purchase JOIN workloads w ON w.purchase=p.id
 WHERE o.status='pending' ORDER BY o.created LIMIT 1 FOR UPDATE OF o,w SKIP LOCKED`);
    if (!job) return;
    let status = "failed";
    if (job.valid) {
      try {
        const action =
          { suspend: "stop", resume: "start" }[job.action] ?? job.action;
        await manage(job, action);
        const state =
          { suspend: "suspended", stop: "stopped" }[job.action] ?? "running";
        await c.query("UPDATE workloads SET state=$1 WHERE purchase=$2", [
          state,
          job.id,
        ]);
        status = "done";
      } catch {
        status = "failed";
      }
    }
    await c.query(
      "UPDATE operations SET status=$1,finished=now() WHERE id=$2",
      [status, job.task],
    );
  });
}
