import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
execFileSync(process.execPath, ["build-upgrade.cjs"], {stdio:"inherit"});
const digest = (b) => createHash("sha256").update(b).digest("hex");
const stage = mkdtempSync(
  join(process.env.APEX_BUILD_DIR || tmpdir(), "apex-v4-"),
);
const files =
  "package.json package-lock.json identity.js commerce.js worker.js engine.js cli.js staging.js stage.js stage.html style.css plans.json 001.sql portable.sh upgrade-docker.sh vps.js".split(
    " ",
  );
for (const f of files) {
  if (f.endsWith(".js")) execFileSync(process.execPath, ["--check", f]);
  writeFileSync(
    join(stage, f),
    readFileSync(f, "utf8").replaceAll("\r\n", "\n"),
  );
}
const payload = execFileSync("tar", ["-czf", "-", "-C", stage, ...files], {
  maxBuffer: 2000000,
});
const head = readFileSync("installer.bash", "utf8")
  .replaceAll("\r\n", "\n")
  .trimEnd();
if (!head.endsWith("__APEXDOCK_DATA__") || !head.includes("__ARCHIVE_HASH__"))
  throw Error("Installer source incomplete");
const script =
  head.replace("__ARCHIVE_HASH__", digest(payload)) +
  "\n" +
  payload
    .toString("base64")
    .match(/.{1,76}/g)
    .join("\n") +
  "\n";
writeFileSync("install.sh", script, { mode: 0o755 });
writeFileSync("install.sh.sha256", digest(script) + "  install.sh\n");
console.log(
  "Standalone installer",
  script.length,
  "bytes · SHA-256",
  digest(script),
);
