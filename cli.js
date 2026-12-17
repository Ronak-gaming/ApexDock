import { database, migrate } from "./commerce.js";
import { credentials } from "./identity.js";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { spawnSync } from "node:child_process";
const [command, file] = process.argv.slice(2);
function check(v) {
  if (!v) throw Error("Invalid settings or request");
}
check(
  process.env.DATABASE_URL &&
    ["production", "staging"].includes(process.env.NODE_ENV),
);
const db = database(process.env.DATABASE_URL);
const query = (sql, args) => db.query(sql, args);
async function ask(label, hidden = false) {
  check(process.stdin.isTTY);
  const sink = new Writable({
    write(c, e, next) {
      next();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output: hidden ? sink : process.stdout,
    terminal: true,
  });
  try {
    if (hidden) process.stdout.write(label);
    return await rl.question(hidden ? "" : label);
  } finally {
    rl.close();
    if (hidden) console.log();
  }
}
async function requiredName(label) {
  while (true) {
    const value = (await ask(label)).trim();
    if (value) return value;
    console.log(
      "This field is required. Enter first and last names separately.",
    );
  }
}
async function password() {
  while (true) {
    const pass = await ask("Password: ", true);
    if (pass.length < 12 || pass.length > 256) {
      console.log("Use 12 to 256 characters.");
      continue;
    }
    if (pass !== (await ask("Confirm password: ", true))) {
      console.log("Passwords differ. Please try again.");
      continue;
    }
    return { ...credentials(pass), version: randomUUID() };
  }
}
try {
  await migrate(db);
  if (command === "migrate") console.log("Schema installed");
  else if (command === "plans:import") {
    const plans = JSON.parse(readFileSync(file, "utf8"));
    check(Array.isArray(plans));
    await db.transaction(async (c) => {
      for (const p of plans) {
        check(
          /^[a-z0-9-]+$/.test(p.id) &&
            typeof p.name === "string" &&
            p.name.trim() &&
            [p.cpu, p.ram, p.disk, p.paise].every(
              (v) => Number.isSafeInteger(v) && v > 0,
            ),
        );
        await c.query(
          "INSERT INTO plans(id,name,paise,cpu,ram,disk) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET name=excluded.name,paise=excluded.paise,cpu=excluded.cpu,ram=excluded.ram,disk=excluded.disk",
          [p.id, p.name, p.paise, p.cpu, p.ram, p.disk],
        );
      }
    });
  } else if (command === "admin:list")
    console.table(
      (
        await query(
          "SELECT email,role,profile->>'disabled' disabled FROM accounts WHERE role!='customer'",
        )
      ).rows,
    );
  else if (
    [
      "admin:create",
      "customer:create",
      "admin:disable",
      "admin:enable",
      "admin:reset-password",
    ].includes(command)
  ) {
    const email = (await ask("Email: ")).trim().toLowerCase();
    check(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email));
    if (command.endsWith(":create")) {
      const first = await requiredName("First name: "),
        last = await requiredName("Last name: ");
      const role =
        command === "customer:create"
          ? "customer"
          : file === "--super"
            ? "super"
            : await ask("Role (super/admin/support): ");
      check(
        first.trim() &&
          last.trim() &&
          (command === "customer:create" ||
            ["super", "admin", "support"].includes(role)),
      );
      await query("INSERT INTO accounts VALUES ($1,$2,$3)", [
        email,
        role,
        { first, last, ...(await password()) },
      ]);
    } else {
      const update =
        command === "admin:reset-password"
          ? await password()
          : { disabled: command === "admin:disable", version: randomUUID() };
      await db.transaction(async (c) => {
        await c.query("LOCK TABLE accounts IN SHARE ROW EXCLUSIVE MODE");
        const row = await c.query(
          "UPDATE accounts SET profile=profile || $2::jsonb WHERE email=$1 AND role!='customer' RETURNING email",
          [email, update],
        );
        check(
          row.rows.length &&
            (!update.disabled ||
              (
                await c.query(
                  "SELECT email FROM accounts WHERE role='super' AND coalesce((profile->>'disabled')::boolean,false)=false",
                )
              ).rows.length),
        );
      });
    }
  } else if (["status", "logs"].includes(command)) {
    const r = spawnSync(
      command === "status" ? "systemctl" : "journalctl",
      command === "status"
        ? [
            "status",
            "apexdock",
            ...(process.env.APEX_HOST === "panel" ? [] : ["apexdock-worker"]),
          ]
        : ["-u", "apexdock", "-u", "apexdock-worker", "-n", "80", "--no-pager"],
      { stdio: "inherit" },
    );
    process.exitCode = r.status ?? 1;
  } else
    throw Error(
      "Use migrate, plans:import, customer:create, admin:create, admin:list, admin:reset-password, admin:disable, admin:enable, status or logs",
    );
} finally {
  await db.close();
}
