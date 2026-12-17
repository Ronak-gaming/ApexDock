import test from "node:test";
import assert from "node:assert/strict";
import { adapter } from "./engine.js";
import { randomUUID } from "node:crypto";
for (const engine of ["Docker", "Incus LXC"])
  test(engine + " provisioning and ownership", async () => {
    const o = {
      id: randomUUID(),
      cpu: 500,
      ram: 1024,
      disk: 12,
      engine,
      image: "Debian 12",
    };
    const calls = [];
    let exists = false;
    const manage = adapter(
      {
        [engine]: {
          [o.image]:
            (engine === "Docker" ? "example/app@sha256:" : "") + "a".repeat(64),
        },
      },
      async (_, method, path, data) => {
        calls.push({ method, path, data });
        if (method === "GET") {
          if (!exists) throw Object.assign(Error(), { status: 404 });
          return { Config: { Labels: {} }, metadata: { config: {} } };
        }
        return {};
      },
    );
    await manage(o, "provision");
    assert.equal(calls.length, 3);
    if (engine === "Docker")
      assert.equal(calls[1].data.HostConfig.Memory, 1073741824);
    else assert.equal(calls[1].data.config["security.privileged"], "false");
    exists = true;
    await assert.rejects(manage(o, "stop"));
    await assert.rejects(manage({ ...o, id: "invalid" }, "restart"));
  });
