import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withPublishedDriverUpdate } from "./lib/upgrade-survivor/published-driver-update.mjs";

const [baseline, archive] = process.argv.slice(2);
assert.match(baseline ?? "", /^2026\.(?:9|10)\.\d+$/u);
const tarball = fs.realpathSync(archive);
const buildInfo = "dist/build-info.json";
const build = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/" + buildInfo]));
assert.match(build.commit, /^[a-f0-9]{40}$/u);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "workshop-plugin-upgrade-"));
try {
  const prefix = path.join(root, "prefix");
  const state = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  const configPath = path.join(state, "openclaw.json");
  const packageRoot = path.join(prefix, "lib/node_modules/openclaw");
  const cli = path.join(packageRoot, "openclaw.mjs");
  const env = {
    HOME: root,
    PATH: path.join(prefix, "bin") + path.delimiter + process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    CI: "true",
    NO_COLOR: "1",
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: configPath,
    npm_config_prefix: prefix,
  };
  const run = (bin, args, commandEnv = env) =>
    execFileSync(bin, args, {
      cwd: bin === cli ? packageRoot : root,
      env: commandEnv,
      encoding: "utf8",
      timeout: 900_000,
    });
  console.log("Installing baseline:", baseline);
  run("npm", ["install", "-g", "--no-audit", "--no-fund", "openclaw@" + baseline]);
  run(cli, ["config", "set", "gateway.mode", "local"]);
  run(cli, ["config", "set", "agents.defaults.workspace", JSON.stringify(workspace)]);
  run(cli, ["config", "set", "plugins.allow", '["memory-core"]']);
  run(cli, ["config", "set", "plugins.entries.memory-core.enabled", "true"]);
  const files = [
    [path.join(workspace, "skills/user-proof/SKILL.md"), "user-proof"],
    [path.join(state, "agents/main/agent/workshop-skills/learned-proof/SKILL.md"), "learned-proof"],
  ];
  for (const [file, name] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      "---\nname: " +
        name +
        "\ndescription: Retained upgrade proof.\n---\nUse the saved checklist.\n",
    );
  }
  const retained = files.map(([file]) => fs.readFileSync(file));
  run(cli, ["config", "validate"]);
  const before = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(before.plugins.allow, ["memory-core"]);
  const oldSkills = JSON.parse(run(cli, ["skills", "list", "--json"])).skills;
  assert(oldSkills.some((skill) => skill.name === "user-proof"));
  console.log("Running published updater:", baseline, "->", build.commit);
  await withPublishedDriverUpdate({
    fromVersion: baseline,
    toVersion: build.version,
    tarball,
    env,
    runtime: root,
    timeoutMs: 900_000,
    extra: ["--no-restart", "--timeout", "600"],
    run: (args, updateEnv) => run(cli, args, updateEnv),
  });
  const installed = path.join(packageRoot, buildInfo);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed)), build);
  run(cli, ["config", "validate"]);
  const after = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(after.gateway.mode, before.gateway.mode);
  assert.equal(after.agents.defaults.workspace, before.agents.defaults.workspace);
  assert.equal(after.plugins.entries["memory-core"].enabled, true);
  assert(after.plugins.allow.includes("memory-core"));
  assert(after.plugins.allow.includes("skill-workshop"));
  assert.equal(after.meta.migrations.skillWorkshopPlugin, true);
  const active = (name) => {
    const skills = JSON.parse(run(cli, ["skills", "list", "--agent", "main", "--json"])).skills;
    return skills.some(
      (skill) => skill.name === name && skill.eligible && !skill.disabled && skill.modelVisible,
    );
  };
  assert(active("user-proof"));
  assert(active("learned-proof"));
  run(cli, ["plugins", "disable", "skill-workshop"]);
  assert.equal(active("learned-proof"), false);
  assert(active("user-proof"));
  const doctor = () => run(cli, ["doctor", "--fix", "--yes", "--non-interactive"]);
  doctor();
  assert.equal(active("learned-proof"), false);
  const repaired = fs.readFileSync(configPath);
  doctor();
  assert(fs.readFileSync(configPath).equals(repaired));
  run(cli, ["plugins", "enable", "skill-workshop", "--accept-capabilities"]);
  assert(active("learned-proof"));
  for (const [index, [file]] of files.entries()) {
    assert(fs.readFileSync(file).equals(retained[index]));
  }
  console.log("Verified Workshop upgrade:", baseline, "->", build.commit);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
