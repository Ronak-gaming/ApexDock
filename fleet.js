import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
export const nodes = {
  local: "/var/run/docker.sock",
  ...(existsSync("/etc/apexdock-worker/nodes.json")
    ? JSON.parse(readFileSync("/etc/apexdock-worker/nodes.json"))
    : {}),
};
export function check(v) {
  if (!v) throw Error("Invalid server request");
}
export const image = (os) =>
  ({ "Debian 12": "apexdock5:debian", "Ubuntu 24.04": "apexdock5:ubuntu" })[os];
export function docker(node, args, input = null, max = 16000000) {
  const sock = nodes[node];
  check(typeof sock === "string" && sock.startsWith("/"));
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "/usr/bin/docker",
      ["--host", "unix://" + sock, ...args],
      { timeout: 120000, env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" } },
    );
    let len = 0,
      out = [],
      err = "";
    proc.stdout.on("data", (b) => {
      len += b.length;
      if (len > max) proc.kill();
      else out.push(b);
    });
    proc.stderr.on("data", (b) => {
      if (err.length < 500) err += b;
    });
    proc.on("error", reject);
    proc.stdin.on("error", () => {});
    proc.stdin.end(input);
    proc.on("close", (c) => {
      if (c !== 0 || len > max) {
        console.error("Docker", args[0], c, err.slice(0, 180));
        reject(Error("Docker operation failed"));
      } else resolve(Buffer.concat(out));
    });
  });
}
export const name = (o) => "apex-" + o.id;
export const home = (o) => o.settings.volume || name(o) + "-home";
const label = "io.apexdock.id";
export async function inspect(o) {
  check(/^[a-f0-9-]{36}$/.test(o.id));
  const d = JSON.parse(
    await docker(o.node, ["container", "inspect", name(o)]),
  )[0];
  check(d.Config.Labels?.[label] === o.id);
  return d;
}
export function flags(o) {
  const s = o.settings,
    n = name(o);
  check(
    image(o.image) &&
      o.cpu >= 100 &&
      o.ram >= 128 &&
      /^apex-[a-f0-9-]+-home(-[a-f0-9-]+)?$/.test(home(o)),
  );
  const a = [
    "--label",
    label + "=" + o.id,
    "--label",
    "io.apexdock.version=5",
    "--read-only",
    "--security-opt",
    "no-new-privileges",
    "--cap-drop",
    "ALL",
    "--pids-limit",
    "256",
    "--memory",
    o.ram + "m",
    "--memory-swap",
    o.ram + "m",
    "--cpus",
    String(o.cpu / 1000),
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=64m,mode=1777",
    "--tmpfs",
    "/run:rw,nosuid,nodev,size=16m,mode=755",
    "-v",
    home(o) + ":/home/tenant",
    "--network",
    s.online ? n + "-net" : "none",
    "--log-opt",
    "max-size=2m",
    "--log-opt",
    "max-file=2",
  ];
  if (s.key && s.online) {
    for (const c of [
      "SETUID",
      "SETGID",
      "SYS_CHROOT",
      "CHOWN",
      "DAC_OVERRIDE",
      "FOWNER",
      "KILL",
      "AUDIT_WRITE",
    ])
      a.push("--cap-add", c);
    a.push("-v", n + "-keys:/etc/apexkeys", "-e", "APEX_KEY=" + s.key);
  } else a.push("--user", "10000:10000");
  if (s.online)
    for (const p of s.ports || [])
      a.push(
        "-p",
        (s.public ? "0.0.0.0" : "127.0.0.1") +
          ":" +
          p.host +
          ":" +
          p.guest +
          "/tcp",
      );
  return a;
}
async function network(o) {
  const n = name(o) + "-net";
  const run = (args) => docker(o.node, args);
  if (
    !(await run(["network", "ls", "-q", "--filter", "name=^" + n + "$"])).length
  )
    await run(["network", "create", "--label", label + "=" + o.id, n]);
  check(
    JSON.parse(await run(["network", "inspect", n]))[0].Labels[label] === o.id,
  );
}
export async function deploy(o, old = null, running = true) {
  const run = (args) => docker(o.node, args),
    n = name(o),
    saved = n + "-old-" + randomUUID();
  if (o.settings.online) await network(o);
  const args = ["create", "--name", n, ...flags(o), image(o.image)];
  let created = false,
    renamed = false,
    wasRunning = false;
  try {
    if (old) {
      const d = await inspect(old);
      wasRunning = d.State.Running;
      if (wasRunning) await run(["stop", "-t", "4", n]);
      await run(["rename", n, saved]);
      renamed = true;
    }
    await run(args);
    created = true;
    if (running) {
      await run(["start", n]);
      await new Promise((r) => setTimeout(r, 600));
      check((await inspect(o)).State.Running);
    }
  } catch (e) {
    if (created) await run(["rm", "-f", n]);
    if (renamed) await run(["rename", saved, n]);
    if (wasRunning) await run(["start", n]);
    throw e;
  }
  if (renamed) await run(["rm", saved]);
}
export async function manage(o, action) {
  const n = name(o),
    run = (args) => docker(o.node, args);
  if (action === "provision") {
    if (!(await run(["ps", "-aq", "--filter", "name=^/" + n + "$"])).length)
      return deploy(o);
    action = "start";
  }
  const d = await inspect(o);
  if (action === "inspect") return d;
  check(["start", "stop", "restart"].includes(action));
  if (
    (action === "stop" && !d.State.Running) ||
    (action === "start" && d.State.Running)
  )
    return;
  await run([action, n]);
  check((await inspect(o)).State.Running === (action !== "stop"));
}
export async function files(o, p) {
  await inspect(o);
  return JSON.parse(
    await docker(
      o.node,
      [
        "exec",
        "-i",
        "-u",
        "10000:10000",
        name(o),
        "python3",
        "-I",
        "-c",
        readFileSync("home.py", "utf8"),
      ],
      JSON.stringify(p),
    ),
  );
}
function request(o, path, data, upgrade = false) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const req = http.request(
      {
        socketPath: nodes[o.node],
        path: "/v1.47/" + path,
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...(upgrade ? { Connection: "Upgrade", Upgrade: "tcp" } : {}),
        },
      },
      (res) => {
        let s = "";
        res.on("data", (b) => (s += b));
        res.on("end", () => {
          try {
            if (upgrade || res.statusCode >= 300) throw Error("Exec failed");
            resolve(s ? JSON.parse(s) : {});
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("upgrade", (res, socket, head) => {
      socket.setTimeout(0);
      socket.on("error", () => socket.destroy());
      resolve({ socket, head });
    });
    req.on("error", reject);
    req.setTimeout(10000, () => req.destroy(Error("Timeout")));
    req.end(body);
  });
}
const terms = new Map();
setInterval(() => {
  for (const [id, t] of terms)
    if (t.socket.destroyed || Date.now() - t.last > 30000) {
      t.socket.destroy();
      terms.delete(id);
    }
}, 5000).unref();
export async function terminal(o, p, owner) {
  if (p.action === "open") {
    const d = await inspect(o);
    check(
      d.State.Running &&
        terms.size < 24 &&
        [...terms.values()].filter((t) => t.server === o.id).length < 4,
    );
    const { Id } = await request(o, "containers/" + d.Id + "/exec", {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      User: "10000:10000",
      WorkingDir:
        d.Config.Labels["io.apexdock.version"] === "5"
          ? "/home/tenant"
          : "/tmp",
      Env: ["TERM=xterm-256color", "HOME=/home/tenant"],
      Cmd: ["/bin/bash", "-il"],
    });
    const { socket, head } = await request(
      o,
      "exec/" + Id + "/start",
      { Detach: false, Tty: true },
      true,
    );
    const token = randomUUID(),
      t = { socket, Id, owner, server: o.id, last: Date.now(), data: head };
    socket.on("data", (b) => {
      t.data = Buffer.concat([t.data, b]);
      if (t.data.length > 65536) socket.pause();
    });
    terms.set(token, t);
    return { token };
  }
  const t = terms.get(p.token);
  check(t && t.owner === owner && t.server === o.id);
  if (p.action === "close") {
    t.socket.destroy();
    terms.delete(p.token);
    return {};
  }
  t.last = Date.now();
  if (p.cols) {
    check(
      Number.isInteger(p.cols) &&
        Number.isInteger(p.rows) &&
        p.cols > 0 &&
        p.cols <= 500 &&
        p.rows > 0 &&
        p.rows <= 250,
    );
    await request(
      o,
      "exec/" + t.Id + "/resize?h=" + p.rows + "&w=" + p.cols,
      {},
    );
  }
  if (p.input) {
    check(
      typeof p.input === "string" &&
        p.input.length <= 32768 &&
        t.socket.writableLength < 65536,
    );
    t.socket.write(p.input);
  }
  const data = t.data.toString("base64");
  t.data = Buffer.alloc(0);
  t.socket.resume();
  return { data, done: t.socket.destroyed };
}
