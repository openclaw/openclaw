import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withPublishedDriverUpdate } from "./lib/upgrade-survivor/published-driver-update.mjs";

const [baseline, archive] = process.argv.slice(2);
assert.match(
  baseline ?? "",
  /^2026\.(?:9|10)\.\d+$/u,
  "Pass a published baseline and candidate archive",
);
const tarball = fs.realpathSync(archive);
const buildInfo = "dist/build-info.json";
const build = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/" + buildInfo]));
assert.match(build.commit, /^[a-f0-9]{40}$/u);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-upgrade-"));
try {
  const prefix = path.join(root, "prefix");
  const state = path.join(root, "state");
  const config = path.join(state, "openclaw.json");
  const cli = path.join(prefix, "bin/openclaw");
  const env = {
    HOME: root,
    PATH: path.dirname(cli) + path.delimiter + process.env.PATH,
    CI: "true",
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    npm_config_prefix: prefix,
  };
  const run = (bin, args, commandEnv = env) =>
    execFileSync(bin, args, { cwd: root, env: commandEnv, stdio: "inherit" });
  run("npm", ["install", "-g", "--no-audit", "--no-fund", "openclaw@" + baseline]);
  run(cli, ["config", "set", "gateway.mode", "local"]);
  const packageRoot = path.join(prefix, "lib/node_modules/openclaw");
  // These releases already required SQLite credentials. Seed with the installed writer, not JSON.
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { upsertAuthProfile } from "openclaw/plugin-sdk/provider-auth";
     upsertAuthProfile({ profileId: "openai-codex:test", credential: {
       type: "oauth", provider: "openai-codex", access: "test-access", refresh: "test-refresh",
       expires: Date.UTC(2036, 0, 1), accountId: "test-account"
     }});`,
    ],
    { cwd: packageRoot, env, stdio: "inherit" },
  );
  const before = JSON.parse(fs.readFileSync(config, "utf8"));
  assert.equal(before.agents?.defaults?.model, undefined);
  assert.notEqual(before.plugins?.entries?.codex?.enabled, true);
  await withPublishedDriverUpdate({
    fromVersion: baseline,
    toVersion: build.version,
    tarball,
    env,
    runtime: root,
    timeoutMs: 900_000,
    extra: ["--no-restart"],
    run: (args, updateEnv) => run(cli, args, updateEnv),
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(packageRoot, buildInfo))), build);
  const readConfig = () => fs.readFileSync(config);
  const codexEnabled = () =>
    JSON.parse(readConfig().toString("utf8")).plugins?.entries?.codex?.enabled;
  assert.equal(codexEnabled(), true, "Updater left Codex repair pending");
  // Updates preserve optional skills; the first standalone repair may disable unavailable ones.
  const doctor = () => run(cli, ["doctor", "--fix", "--yes", "--non-interactive"]);
  doctor();
  const afterRepair = readConfig();
  assert.equal(codexEnabled(), true, "Standalone Doctor disabled the restored Codex runtime");
  doctor();
  assert.ok(readConfig().equals(afterRepair), "Second standalone Doctor changed the config");
  console.log("Unchanged after Doctor:", baseline, "->", build.commit);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
