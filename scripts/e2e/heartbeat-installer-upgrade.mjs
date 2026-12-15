import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const [baseline, candidate] = process.argv.slice(2);
assert.match(baseline ?? "", /^2026\.(?:9|10)\.\d+$/u);
const archive = fs.realpathSync(candidate);
const installer = fileURLToPath(new URL("../install.sh", import.meta.url));
const buildInfo = "dist/build-info.json";
const build = JSON.parse(execFileSync("tar", ["-xOf", archive, "package/" + buildInfo]));
assert.match(build.commit, /^[a-f0-9]{40}$/u);

for (const every of [undefined, "0m", ""]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heartbeat-installer-upgrade-"));
  const prefix = path.join(root, "npm");
  const state = path.join(root, "state");
  const config = path.join(state, "openclaw.json");
  const cli = path.join(prefix, "bin/openclaw");
  const env = {
    PATH: path.dirname(cli) + path.delimiter + process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    npm_config_prefix: prefix,
    CI: "1",
    NO_COLOR: "1",
  };
  const run = (binary, args) =>
    execFileSync(binary, args, { cwd: root, env, stdio: "inherit", timeout: 900_000 });
  const readJobs = () => {
    using db = new DatabaseSync(path.join(state, "state/openclaw.sqlite"), { readOnly: true });
    return db
      .prepare("SELECT job_json FROM cron_jobs")
      .all()
      .map((row) => JSON.parse(row.job_json));
  };
  try {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    fs.writeFileSync(config, JSON.stringify({ gateway: { mode: "local", bind: "loopback" } }));
    run("npm", ["install", "-g", "--no-audit", "--no-fund", "openclaw@" + baseline]);
    run(cli, [
      "agents",
      "add",
      "work1",
      "--workspace",
      path.join(root, "workspaces/work1"),
      "--non-interactive",
      "--json",
    ]);
    if (every !== undefined) {
      run(cli, ["config", "set", "agents.defaults.heartbeat.every", JSON.stringify(every)]);
    }
    run(cli, ["config", "validate"]);
    const original = fs.readFileSync(config, "utf8");
    assert.deepEqual(JSON.parse(original).agents.defaults.heartbeat, {
      agentId: "main",
      ...(every === undefined ? {} : { every }),
    });
    run("bash", [
      installer,
      "--install-method",
      "npm",
      "--version",
      archive,
      "--no-onboard",
      "--no-prompt",
    ]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(prefix, "lib/node_modules/openclaw", buildInfo))),
      build,
    );
    run(cli, ["config", "validate"]);
    const repaired = fs.readFileSync(config, "utf8");
    assert.equal(JSON.parse(repaired).agents.defaults.heartbeat, undefined);
    assert.ok(
      fs
        .readdirSync(state)
        .filter((name) => name.startsWith("openclaw.json.bak"))
        .some((name) => fs.readFileSync(path.join(state, name), "utf8") === original),
    );
    const jobs = readJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].agentId, "main");
    assert.equal(jobs[0].enabled, every === undefined);
    assert.equal(jobs[0].payload.kind, "agentTurn");
    const doctor = () =>
      run(cli, ["doctor", "--fix", "--non-interactive", "--no-workspace-suggestions"]);
    doctor();
    const standalone = fs.readFileSync(config, "utf8");
    doctor();
    assert.equal(fs.readFileSync(config, "utf8"), standalone);
    assert.deepEqual(readJobs(), jobs);
    console.log(
      "Verified heartbeat upgrade:",
      baseline,
      "->",
      build.commit,
      "every=" + JSON.stringify(every),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
