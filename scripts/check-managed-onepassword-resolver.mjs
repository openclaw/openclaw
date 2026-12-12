import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const prefix = realpathSync(process.argv[2]);
const installed = join(prefix, "lib/node_modules/openclaw");
const fixture = mkdtempSync(join(prefix, "managed-onepassword-"));
const managed = join(fixture, "git-install/releases/candidate/openclaw");
const id = "op://qa/item/password";

try {
  const token = join(fixture, ".openclaw/credentials/onepassword/service-account-token");
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, "synthetic-qa-token", { mode: 0o600 });

  // Move the installed tree with its dependencies, not a symlink back to the npm prefix.
  mkdirSync(dirname(managed), { recursive: true });
  renameSync(installed, managed);
  try {
    const resolver = realpathSync(
      join(managed, "dist/extensions/onepassword/onepassword-secret-ref-resolver.js"),
    );
    for (let dir = dirname(resolver); ; dir = dirname(dir)) {
      assert(!existsSync(join(dir, "node_modules/openclaw")), `OpenClaw alias in ${dir}`);
      if (dir === dirname(dir)) {
        break;
      }
    }

    const result = spawnSync(process.execPath, [resolver], {
      cwd: managed,
      // printf uses op's first argument ("read") as its literal format string.
      env: { HOME: fixture, CLAW_1PASSWORD_OP: "/usr/bin/printf" },
      input: JSON.stringify({ protocolVersion: 1, ids: [id] }),
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `1Password resolver exit ${result.status}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), {
      protocolVersion: 1,
      values: { [id]: "read" },
      errors: {},
    });
    console.log(`Managed 1Password resolver exit 0: ${result.stdout.trim()}`);
  } finally {
    renameSync(managed, installed);
  }
} finally {
  // Keep the installed tree recoverable if restoring it failed.
  if (!existsSync(managed)) {
    rmSync(fixture, { recursive: true, force: true });
  }
}
