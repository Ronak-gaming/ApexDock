import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
const files =
  "001.sql cli.js commerce.js engine.js identity.js package.json package-lock.json stage.html stage.js staging.js style.css vps.js worker.js fleet.js control5.js console.js console.css home.py boot.sh Containerfile.v5 probe5.js".split(
    " ",
  );
const digest = (b) => createHash("sha256").update(b).digest("hex");
const tmp = fs.mkdtempSync(join(tmpdir(), "apexv5-"));
for (const f of files) {
  if (f.endsWith(".js")) execFileSync(process.execPath, ["--check", f]);
  fs.writeFileSync(
    join(tmp, f),
    fs.readFileSync(f, "utf8").replaceAll("\r", ""),
  );
}
const payload = execFileSync("tar", ["-czf", "-", "-C", tmp, ...files]);
const script =
  fs
    .readFileSync("upgrade5.bash", "utf8")
    .replaceAll("\r", "")
    .trimEnd()
    .replace("@HASH@", digest(payload)) +
  "\n" +
  payload
    .toString("base64")
    .match(/.{1,76}/g)
    .join("\n") +
  "\n";
if (!Buffer.from(script.split("\n__V5__\n")[1], "base64").equals(payload))
  throw Error("Bad payload");
fs.writeFileSync("upgrade-v5.sh", script, { mode: 0o755 });
fs.writeFileSync("upgrade-v5.sh.sha256", digest(script) + "  upgrade-v5.sh\n");
console.log(digest(script));
