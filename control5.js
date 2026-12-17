import http from "node:http";
import fs from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import {
  nodes,
  check,
  image,
  docker,
  inspect,
  deploy,
  files,
  terminal,
  name,
  home,
} from "./fleet.js";
const root = "/var/lib/apexdock5",
  socket = root + "/control.sock";
const sum = (b) => createHash("sha256").update(b).digest("hex");
const row = async (db, q, a = []) => (await db.query(q, a)).rows[0];
const safe = /^[a-zA-Z0-9 ._-]{1,60}$/;
export function ports(p) {
  check(Array.isArray(p.ports) && p.ports.length <= 5);
  const result = [],
    used = new Set();
  if (p.key) {
    check(
      /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(p.key),
    );
    p.ports.push({ guest: 2222, host: p.ssh || 0 });
  }
  for (const pair of p.ports) {
    const { guest, host } = pair;
    check(
      Number.isInteger(guest) &&
        guest >= 1024 &&
        guest <= 65535 &&
        !used.has(guest) &&
        (guest !== 2222 || !!p.key),
    );
    check(
      Number.isInteger(host) && (!host || (host >= 22000 && host <= 22999)),
    );
    used.add(guest);
    result.push({ guest, host });
  }
  return result;
}
export async function archive(o, restore = null) {
  const vol = restore ? name(o) + "-home-" + randomUUID() : home(o);
  const args = [
    "run",
    "--rm",
    "-i",
    "--network",
    "none",
    "--read-only",
    "--user",
    "10000:10000",
    "--cap-drop",
    "ALL",
    "--pids-limit",
    "32",
    "--memory",
    "128m",
    "--security-opt",
    "no-new-privileges",
    "-v",
    vol + ":/home/tenant" + (restore ? "" : ":ro"),
    image(o.image),
    "tar",
  ];
  if (restore) {
    await docker(
      o.node,
      [...args, "-xzf", "-", "--no-same-owner", "--no-same-permissions"],
      restore,
    );
    return vol;
  }
  return docker(o.node, [...args, "-czf", "-", "."], null, 128 * 1024 * 1024);
}
export async function control(db, limits, { email, sid, p }) {
  const a = p.action;
  const user = await row(
    db,
    "SELECT role,profile FROM accounts WHERE email=$1",
    [email],
  );
  check(user && !user.profile.disabled);
  const admin = ["admin", "super"].includes(user.role);
  const query = (q, args) => db.query(q, args);
  const audit = (result = "ok") =>
    query(
      "INSERT INTO activity(actor,action,target,result) VALUES($1,$2,$3,$4)",
      [email, a, String(p.id || "fleet").slice(0, 64), result],
    );
  if (a === "locations") {
    const places = (
      await query("SELECT * FROM places ORDER BY id")
    ).rows.filter((l) => Object.hasOwn(nodes, l.id));
    return { places, available: admin ? Object.keys(nodes) : [] };
  }
  if (a === "place") {
    check(
      admin &&
        Object.hasOwn(nodes, p.id) &&
        safe.test(p.name) &&
        safe.test(p.region) &&
        /^[a-zA-Z0-9.-]{1,120}$/.test(p.address),
    );
    await docker(p.id, ["info", "--format", "{{.ServerVersion}}"]);
    await query(
      "INSERT INTO places VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET name=$2,region=$3,address=$4",
      [p.id, p.name, p.region, p.address],
    );
    await audit();
    return {};
  }
  if (a === "activity" && !p.id) {
    check(admin);
    return {
      rows: (await query("SELECT * FROM activity ORDER BY seq DESC LIMIT 100"))
        .rows,
    };
  }
  const o = await row(
    db,
    "SELECT p.*,w.state,w.expires>now() valid FROM purchases p JOIN workloads w ON p.id=w.purchase WHERE p.id=$1",
    [p.id],
  );
  check(
    o &&
      o.status === "running" &&
      (admin || (user.role === "customer" && o.email === email)),
  );
  if (a === "activity")
    return {
      rows: (
        await query(
          "SELECT * FROM activity WHERE target=$1 ORDER BY seq DESC LIMIT 80",
          [o.id],
        )
      ).rows,
    };
  if (a === "delete") {
    check(
      !(await row(db, "SELECT id FROM archives WHERE purchase=$1 LIMIT 1", [
        o.id,
      ])),
    );
    check(
      admin &&
        p.confirm === o.name &&
        ["stopped", "expired", "suspended"].includes(o.state),
    );
    await inspect(o);
    await docker(o.node, ["rm", name(o)]);
    await query("UPDATE purchases SET status='deleted' WHERE id=$1", [o.id]);
    await query(
      "UPDATE workloads SET state='expired',expires=now() WHERE purchase=$1",
      [o.id],
    );
    for (const [kind, id] of [
      ["network", name(o) + "-net"],
      ["volume", home(o)],
      ["volume", name(o) + "-keys"],
    ])
      await docker(o.node, [kind, "rm", id]).catch(() => {});
    await audit();
    return {};
  }
  check(
    (admin && ["archives", "forget"].includes(a)) ||
      (o.valid && ["running", "stopped"].includes(o.state)),
  );
  if (["open", "io", "close"].includes(a)) {
    check(o.state === "running");
    if (a === "open") await audit();
    return terminal(o, p, sid);
  }
  if (a === "overview") {
    const d = await inspect(o);
    const stats = d.State.Running
      ? JSON.parse(
          await docker(o.node, [
            "stats",
            "--no-stream",
            "--format",
            "{{json .}}",
            name(o),
          ]),
        )
      : {};
    return {
      stats,
      ip: Object.values(d.NetworkSettings.Networks)[0]?.IPAddress,
      bindings: d.NetworkSettings.Ports,
      legacy: d.Config.Labels["io.apexdock.version"] !== "5",
      settings: o.settings,
      live: d.State.Running,
    };
  }
  if (a === "archives")
    return {
      rows: (
        await query(
          "SELECT * FROM archives WHERE purchase=$1 ORDER BY created DESC",
          [o.id],
        )
      ).rows,
    };
  check(
    [
      "list",
      "mkdir",
      "remove",
      "rename",
      "upload",
      "download",
      "backup",
      "restore",
      "forget",
      "reinstall",
      "network",
      "resize",
      "settings",
    ].includes(a),
  );
  if (a !== "list") await audit("requested");
  if (["list", "mkdir", "remove", "rename", "upload", "download"].includes(a)) {
    check(o.state === "running");
    const response = await files(o, p);
    if (a !== "list") await audit();
    return response;
  }
  if (a === "settings") {
    check(/^[a-z][a-z0-9-]{1,31}$/.test(p.name));
    await query("UPDATE purchases SET name=$2 WHERE id=$1", [o.id, p.name]);
    if (admin && p.days) {
      check(Number.isInteger(p.days) && p.days >= 1 && p.days <= 365);
      await query(
        "UPDATE workloads SET expires=expires+$2::integer*interval '1 day' WHERE purchase=$1",
        [o.id, p.days],
      );
    }
  } else if (a === "backup") {
    check(
      Number(
        (
          await row(db, "SELECT count(*) n FROM archives WHERE purchase=$1", [
            o.id,
          ])
        ).n,
      ) < 3,
    );
    const d = await inspect(o);
    check(
      d.Config.Labels["io.apexdock.version"] === "5" &&
        fs.statfsSync(root).bavail * fs.statfsSync(root).bsize > 2147483648,
    );
    const id = randomUUID(),
      data = await archive(o);
    fs.writeFileSync(root + "/backups/" + id, data, {
      flag: "wx",
      mode: 0o600,
    });
    await query(
      "INSERT INTO archives(id,purchase,bytes,description,checksum) VALUES($1,$2,$3,$4,$5)",
      [
        id,
        o.id,
        data.length,
        String(p.description || "").slice(0, 100),
        sum(data),
      ],
    );
  } else if (a === "forget") {
    const b = await row(
      db,
      "DELETE FROM archives WHERE id=$1 AND purchase=$2 RETURNING id",
      [p.archive, o.id],
    );
    check(b);
    fs.unlinkSync(root + "/backups/" + b.id);
  } else if (a === "resize") {
    check(
      admin &&
        Number.isInteger(p.cpu) &&
        Number.isInteger(p.ram) &&
        p.cpu >= 100 &&
        p.ram >= 256,
    );
    await db.transaction(async (c) => {
      await c.query("LOCK TABLE purchases IN SHARE ROW EXCLUSIVE MODE");
      const used = await row(
        c,
        "SELECT sum(cpu) cpu,sum(ram) ram FROM purchases WHERE status IN ('running','assigned','paid') AND id<>$1",
        [o.id],
      );
      check(
        Number(used.cpu) + p.cpu <= limits.cpu &&
          Number(used.ram) + p.ram <= limits.ram,
      );
      await inspect(o);
      await docker(o.node, [
        "update",
        "--cpus",
        String(p.cpu / 1000),
        "--memory",
        p.ram + "m",
        "--memory-swap",
        p.ram + "m",
        name(o),
      ]);
      await c.query("UPDATE purchases SET cpu=$2,ram=$3 WHERE id=$1", [
        o.id,
        p.cpu,
        p.ram,
      ]);
    });
  } else {
    check(o.state === "stopped" && p.confirm === o.name);
    const next = structuredClone(o),
      s = next.settings;
    if (a === "network") {
      check(admin);
      s.online = !!p.online;
      s.public = !!p.public;
      s.key = p.key || "";
      s.ports = ports(p);
    } else if (a === "reinstall") {
      check(admin && image(p.image));
      next.image = p.image;
    } else {
      const b = await row(
        db,
        "SELECT * FROM archives WHERE purchase=$1 AND id=$2",
        [o.id, p.archive],
      );
      check(b);
      const data = fs.readFileSync(root + "/backups/" + b.id);
      check(sum(data) === b.checksum);
      s.volume = await archive(o, data);
    }
    await deploy(next, o, true);
    await query("UPDATE purchases SET image=$2,settings=$3 WHERE id=$1", [
      o.id,
      next.image,
      JSON.stringify(s),
    ]);
    await query("UPDATE workloads SET state='running' WHERE purchase=$1", [
      o.id,
    ]);
    if (a === "restore")
      await docker(o.node, ["volume", "rm", home(o)]).catch(() => {});
  }
  await audit();
  return {};
}
export function bridge(db, limits) {
  if (fs.existsSync(socket)) fs.unlinkSync(socket);
  const busy = new Set();
  const server = http.createServer(async (req, res) => {
    let key;
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const c of req) {
        raw += c;
        check(raw.length < 12000000);
      }
      const msg = JSON.parse(raw);
      if (
        ![
          "io",
          "close",
          "locations",
          "activity",
          "archives",
          "overview",
        ].includes(msg.p.action)
      ) {
        check(!busy.has(msg.p.id));
        key = msg.p.id;
        busy.add(key);
      }
      res.end(JSON.stringify(await control(db, limits, msg)));
    } catch (e) {
      console.error("Control request failed", e.message.slice(0, 100));
      res.statusCode = 400;
      res.end("{}");
    } finally {
      if (key) busy.delete(key);
    }
  });
  server.listen(socket, () => fs.chmodSync(socket, 0o660));
  return server;
}
export function rpc(msg) {
  return new Promise((resolve, reject) => {
    const req = http.request({ method: "POST", socketPath: socket }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try {
          check(res.statusCode === 200);
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(180000, () => req.destroy(Error("Timeout")));
    req.end(JSON.stringify(msg));
  });
}
