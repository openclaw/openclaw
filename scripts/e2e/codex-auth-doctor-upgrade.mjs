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
  const agent = path.join(state, "agents/main/agent");
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(
    path.join(agent, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "openai-codex:test": {
          provider: "openai-codex",
          type: "oauth",
          access: "test-access",
          refresh: "test-refresh",
          expires: Date.UTC(2036, 0, 1),
          accountId: "test-account",
        },
      },
    }),
  );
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
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(prefix, "lib/node_modules/openclaw", buildInfo))),
    build,
  );
  const after = fs.readFileSync(config, "utf8");
  assert.equal(
    JSON.parse(after).plugins?.entries?.codex?.enabled,
    true,
    "Updater left Codex repair pending",
  );
  run(cli, ["doctor", "--fix", "--yes", "--non-interactive"]);
  assert.equal(
    fs.readFileSync(config, "utf8") === after,
    true,
    "Repeat Doctor changed the upgraded config",
  );
  console.log("Unchanged after Doctor:", baseline, "->", build.commit);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
