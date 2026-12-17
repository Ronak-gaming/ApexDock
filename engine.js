import https from "node:https";
import { readFileSync } from "node:fs";
import http from "node:http";
const sockets = {
  Docker: "/var/run/docker.sock",
  "Incus LXC": "/var/lib/incus/unix.socket",
};
export function remoteTransport(e) {
  const url = new URL(e.INCUS_ENDPOINT);
  if (
    url.protocol !== "https:" ||
    url.origin !== e.INCUS_ENDPOINT ||
    !e.INCUS_PROJECT ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(e.INCUS_PROJECT)
  )
    throw Error("Invalid remote configuration");
  const tls = {
    hostname: url.hostname,
    port: url.port || 443,
    ca: readFileSync(e.INCUS_CA),
    cert: readFileSync(e.INCUS_CERT),
    key: readFileSync(e.INCUS_KEY),
    rejectUnauthorized: true,
    minVersion: "TLSv1.2",
    agent: false,
  };
  return (engine, method, path, data) => {
    if (
      engine !== "Incus LXC" ||
      !path.startsWith("/1.0/") ||
      path.includes("project=")
    )
      throw Error("Unexpected engine request");
    return call(
      engine,
      method,
      path + (path.includes("?") ? "&" : "?") + "project=" + e.INCUS_PROJECT,
      data,
      tls,
    );
  };
}
export function call(engine, method, path, data, tls) {
  return new Promise((resolve, reject) => {
    const body = data === undefined ? "" : JSON.stringify(data);
    const req = (tls ? https : http).request(
      {
        ...(tls ?? { socketPath: sockets[engine] }),
        method,
        path,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let text = "";
        res.on("error", reject);
        res.on("data", (chunk) => {
          text += chunk;
          if (text.length > 2000000)
            res.destroy(Error("Engine response too large"));
        });
        res.on("end", () => {
          try {
            if (res.statusCode >= 300)
              throw Object.assign(Error("Engine returned " + res.statusCode), {
                status: res.statusCode,
              });
            resolve(text ? JSON.parse(text) : {});
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.setTimeout(65000, () => req.destroy(Error("Engine timeout")));
    req.on("error", reject);
    req.end(body);
  });
}
function ensure(ok) {
  if (!ok) throw Error("Invalid workload or engine configuration");
}
export function adapter(images, send = call, temporary = false) {
  return async function manage(o, action) {
    ensure(
      ["provision", "start", "stop", "restart", "inspect"].includes(action) &&
        Object.hasOwn(sockets, o.engine) &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(o.id),
    );
    const image = images[o.engine]?.[o.image],
      name = "apex-" + o.id;
    const docker = o.engine === "Docker";
    if (temporary) ensure(docker && o.image === "Debian 12");
    const root = docker ? "/v1.47/containers" : "/1.0/instances";
    const request = (m, path, body) => send(o.engine, m, path, body);
    const base = root + "/" + name;
    async function operation(method, path, body) {
      const r = await request(method, path, body);
      if (!docker && r.type === "async") {
        const op = r.operation.split("?")[0];
        ensure(/^\/1\.0\/operations\/[a-f0-9-]+$/.test(op));
        const completed = await request("GET", op + "/wait?timeout=60");
        ensure(completed.metadata.status_code === 200);
      }
    }
    const inspect = () => request("GET", base + (docker ? "/json" : ""));
    let info;
    try {
      info = await inspect();
    } catch (e) {
      if (e.status !== 404 || action !== "provision") throw e;
    }
    if (info)
      ensure(
        (docker
          ? info.Config.Labels["io.apexdock.id"]
          : info.metadata.config["user.apexdock"]) === o.id,
      );
    if (action === "inspect") return info;
    if (!info) {
      ensure(
        [o.cpu, o.ram, o.disk].every((n) => Number.isSafeInteger(n) && n > 0) &&
          o.cpu <= 64000 &&
          o.ram <= 524288 &&
          o.disk <= 10000,
      );
      if (docker) {
        ensure(/^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/.test(image));
        await operation("POST", root + "/create?name=" + name, {
          Image: image,
          ...(temporary ? { Cmd: ["sleep", "infinity"] } : {}),
          Labels: { "io.apexdock.id": o.id },
          User: "10000:10000",
          HostConfig: {
            NetworkMode: "none",
            Privileged: false,
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges:true"],
            PidsLimit: 256,
            NanoCpus: o.cpu * 1000000,
            Memory: o.ram * 1048576,
            MemorySwap: o.ram * 1048576,
            ...(temporary
              ? {
                  ReadonlyRootfs: true,
                  Tmpfs: {
                    "/tmp": "rw,noexec,nosuid,nodev,size=64m,mode=1777",
                  },
                }
              : { StorageOpt: { size: o.disk + "G" } }),
          },
        });
      } else {
        ensure(/^[0-9a-f]{64}$/.test(image));
        await operation("POST", root, {
          name,
          type: "container",
          profiles: [],
          source: { type: "image", fingerprint: image },
          config: {
            "user.apexdock": o.id,
            "security.privileged": "false",
            "security.nesting": "false",
            "limits.cpu.allowance": o.cpu + "ms/1000ms",
            "limits.memory": o.ram + "MiB",
            "limits.processes": "256",
          },
          devices: {
            root: {
              type: "disk",
              pool: "apexdock",
              path: "/",
              size: o.disk + "GiB",
            },
          },
        });
      }
    }
    if (action === "provision") action = "start";
    if (info) {
      const running = docker
        ? info.State.Running
        : info.metadata.status === "Running";
      if ((action === "start" && running) || (action === "stop" && !running))
        return;
    }
    if (docker) {
      await operation("POST", base + "/" + action);
      if (temporary) {
        const current = await inspect();
        ensure(
          current.Config.Labels["io.apexdock.id"] === o.id &&
            current.State.Running === (action !== "stop"),
        );
      }
    } else
      await operation("PUT", base + "/state", {
        action,
        timeout: 30,
        force: false,
      });
  };
}
