import test from "node:test";
import assert from "node:assert/strict";
import { configuration } from "./vps.js";
import { adapter } from "./engine.js";
const images = { Docker: { "Debian 12": "debian@sha256:" + "a".repeat(64) } };
test("Supervisor Docker profile requires a pinned Docker image", () => {
  const env = {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://localhost/test",
    APEX_MANAGER: "supervisor",
    PUBLIC_ORIGIN: "http://localhost:7777",
    APEX_HOST: "docker",
    CPU_MILLI: "1500",
    RAM_MIB: "5461",
    DISK_GIB: "30",
    IMAGE_MAP: JSON.stringify(images),
  };
  assert.deepEqual(configuration(env).images, images);
  assert.throws(() =>
    configuration({
      ...env,
      IMAGE_MAP: JSON.stringify({
        "Incus LXC": { "Debian 12": "a".repeat(64) },
      }),
    }),
  );
});
test("temporary Docker create, start, stop, restart and failed start detection", async () => {
  const o = {
    id: "12345678-1234-1234-1234-123456789abc",
    engine: "Docker",
    image: "Debian 12",
    cpu: 500,
    ram: 2048,
    disk: 15,
  };
  let config,
    running = false,
    fail = false;
  const manage = adapter(
    images,
    async (engine, m, path, body) => {
      if (m === "GET") {
        if (!config) throw Object.assign(Error(), { status: 404 });
        return { Config: config, State: { Running: running } };
      }
      if (path.includes("/create?")) config = body;
      else running = !fail && !path.endsWith("/stop");
    },
    true,
  );
  await manage(o, "provision");
  assert.equal(config.HostConfig.StorageOpt, undefined);
  assert.equal(config.HostConfig.ReadonlyRootfs, true);
  assert.equal(config.HostConfig.NetworkMode, "none");
  assert.match(config.HostConfig.Tmpfs["/tmp"], /size=64m/);
  assert.deepEqual(config.Cmd, ["sleep", "infinity"]);
  await manage(o, "restart");
  await manage(o, "stop");
  fail = true;
  await assert.rejects(manage(o, "start"));
});
