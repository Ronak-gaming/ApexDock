import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { archive, ports } from "./control5.js";
import {
  check,
  deploy,
  manage,
  inspect,
  docker,
  files,
  terminal,
  name,
  home,
} from "./fleet.js";
const tmp = mkdtempSync("/tmp/apexdock-test-");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (args) => docker("local", args);
const o = {
  id: randomUUID(),
  node: "local",
  settings: {},
  image: "Debian 12",
  ram: 256,
  cpu: 500,
};
const n = name(o),
  volumes = [home(o), n + "-keys"];
try {
  execFileSync("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-f",
    tmp + "/id",
  ]);
  console.log("Testing container, file management and interactive shell");
  await manage(o, "provision");
  const d = await inspect(o);
  check(
    d.HostConfig.Memory === 268435456 && d.HostConfig.NanoCpus === 500000000,
  );
  const path = "check.txt",
    data = Buffer.from("persistent").toString("base64");
  await files(o, { action: "upload", path, data });
  const { token } = await terminal(o, { action: "open" }, "probe");
  let output = "";
  for (let i = 0; i < 25; i++) {
    const r = await terminal(
      o,
      {
        action: "io",
        token,
        ...(i ? {} : { cols: 80, rows: 25, input: "cat check.txt; id -u\r" }),
      },
      "probe",
    );
    output += Buffer.from(r.data, "base64").toString();
    if (output.includes("persistent10000")) break;
    await delay(150);
  }
  await terminal(o, { action: "close", token }, "probe");
  check(output.includes("persistent10000"));
  await manage(o, "restart");
  check((await files(o, { action: "download", path })).data === data);
  console.log("Testing archive, restore and OS replacement");
  await manage(o, "stop");
  const vol = await archive(o, await archive(o));
  volumes.push(vol);
  const next = {
    ...o,
    image: "Ubuntu 24.04",
    settings: {
      volume: vol,
      online: true,
      key: readFileSync(tmp + "/id.pub", "utf8")
        .split(" ")
        .slice(0, 2)
        .join(" "),
    },
  };
  next.settings.ports = ports({
    ports: [{ guest: 8080, host: 0 }],
    key: next.settings.key,
  });
  console.log("Testing private bridge, loopback port allocation and SSH");
  await deploy(next, o);
  check((await files(next, { action: "download", path })).data === data);
  const bindings = (await inspect(next)).NetworkSettings.Ports;
  check(bindings["8080/tcp"][0].HostIp === "127.0.0.1");
  const port = bindings["2222/tcp"][0].HostPort;
  const publicKey = (
    await run(["exec", n, "cat", "/etc/apexkeys/host.pub"])
  ).toString();
  const { writeFileSync } = await import("node:fs");
  writeFileSync(tmp + "/hosts", "[127.0.0.1]:" + port + " " + publicKey);
  const uid = execFileSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "UserKnownHostsFile=" + tmp + "/hosts",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ConnectTimeout=5",
      "-i",
      tmp + "/id",
      "-p",
      port,
      "tenant@127.0.0.1",
      "id -u",
    ],
    { timeout: 12000 },
  );
  check(uid.toString().trim() === "10000");
  await run(["stats", "--no-stream", n]);
  console.log("Live Docker checks passed");
} finally {
  await run(["rm", "-f", n]).catch(() => {});
  for (const v of volumes) await run(["volume", "rm", v]).catch(() => {});
  await run(["network", "rm", n + "-net"]).catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
