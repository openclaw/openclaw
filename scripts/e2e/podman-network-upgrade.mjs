import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseJsonOutputValues } from "./lib/json-output.mjs";
const [baseline, archive] = process.argv.slice(2);
const network = "slirp4netns:allow_host_loopback=true";
assert.match(baseline ?? "", /^2026\.\d+\.\d+$/);
const target = path.resolve(archive);
const expected = JSON.parse(
  execFileSync("tar", ["-xOf", target, "package/dist/build-info.json"], { encoding: "utf8" }),
);
const root = mkdtempSync(path.join(tmpdir(), "openclaw-podman-upgrade-"));
const prefix = path.join(root, "npm"),
  state = path.join(root, "state"),
  packageRoot = path.join(prefix, "lib/node_modules/openclaw"),
  cli = path.join(packageRoot, "openclaw.mjs");
const env = {
  ...process.env,
  HOME: root,
  OPENCLAW_HOME: root,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  npm_config_prefix: prefix,
  NPM_CONFIG_PREFIX: prefix,
  PATH: path.join(prefix, "bin") + path.delimiter + process.env.PATH,
};
const updateEnv = { ...env, OPENCLAW_UPDATE_PACKAGE_SPEC: `file:${target}` };
const run = (bin, args) =>
  execFileSync(bin, args, {
    env: bin === cli && args[0] === "update" ? updateEnv : env,
    cwd: bin === cli ? packageRoot : root,
    stdio: "inherit",
  });
const installedBuild = () =>
  JSON.parse(readFileSync(path.join(packageRoot, "dist/build-info.json"), "utf8"));
const get = (key) =>
  JSON.parse(
    execFileSync(cli, ["config", "get", key, "--json"], {
      env,
      cwd: packageRoot,
      encoding: "utf8",
    }),
  );
try {
  mkdirSync(state, { mode: 0o700 });
  const npmMajor = Number(execFileSync("npm", ["--version"], { encoding: "utf8" }).split(".")[0]);
  run("npm", [
    "install",
    "--global",
    "--no-audit",
    "--no-fund",
    ...(npmMajor >= 12 ? ["--allow-scripts=openclaw"] : []),
    `openclaw@${baseline}`,
  ]);
  const baselineBuild = installedBuild();
  assert.notDeepEqual(baselineBuild, expected, "baseline already has the candidate build");
  run(cli, ["config", "set", "gateway.mode", "local"]);
  run(cli, ["config", "set", "agents.defaults.sandbox.backend", "podman"]);
  run(cli, ["config", "set", "agents.defaults.sandbox.docker.network", network]);
  run(cli, ["config", "validate"]);
  assert.equal(get("agents.defaults.sandbox.docker.network"), network);
  const candidatePrefix = path.join(root, "candidate");
  const candidateRoot = path.join(candidatePrefix, "node_modules/openclaw");
  const candidateState = path.join(root, "candidate-state");
  mkdirSync(candidateState, { mode: 0o700 });
  run("npm", [
    "install",
    "--prefix",
    candidatePrefix,
    "--no-audit",
    "--no-fund",
    ...(npmMajor >= 12 ? ["--allow-scripts=openclaw"] : []),
    target,
  ]);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(candidateRoot, "dist/build-info.json"), "utf8")),
    expected,
  );
  copyFileSync(env.OPENCLAW_CONFIG_PATH, path.join(candidateState, "openclaw.json"));
  const validation = spawnSync(
    path.join(candidateRoot, "openclaw.mjs"),
    ["config", "validate", "--json"],
    {
      env: {
        ...env,
        OPENCLAW_STATE_DIR: candidateState,
        OPENCLAW_CONFIG_PATH: path.join(candidateState, "openclaw.json"),
      },
      cwd: candidateRoot,
      encoding: "utf8",
    },
  );
  assert.equal(validation.status, 1);
  const invalid = parseJsonOutputValues(validation.stdout).find((value) => value?.valid === false);
  assert.ok(
    invalid?.issues?.some(
      (issue) =>
        issue.path === "agents.defaults.sandbox.docker.network" &&
        issue.message.includes(network) &&
        issue.message.includes("sandbox.dangerous_network_mode=true"),
    ),
    "candidate validation must explain the exact Podman refusal",
  );
  let refusal;
  try {
    execFileSync(
      cli,
      [
        "update",
        "--channel",
        "stable",
        "--tag",
        `file:${target}`,
        "--yes",
        "--no-restart",
        "--json",
      ],
      {
        env: updateEnv,
        cwd: packageRoot,
        encoding: "utf8",
        stdio: "pipe",
        maxBuffer: 16 * 1024 * 1024,
      },
    );
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal, "unsafe upgrade unexpectedly succeeded without explicit consent");
  assert.equal(refusal.signal, null);
  assert.equal(refusal.status, 1);
  const report = parseJsonOutputValues(String(refusal.stdout ?? "")).find((value) =>
    ["error", "failed", "rolled-back"].includes(value?.status),
  );
  assert.ok(report, "updater did not return its structured failure report");
  console.log(
    JSON.stringify({ baseline, refusedReason: report.reason, failedStep: report.failedStep }),
  );
  const diagnostic = JSON.stringify({
    reason: report.reason,
    releaseAdmission: report.origin?.releaseAdmission,
    failedStep: report.failedStep,
    steps: report.steps,
    error: report.error,
  });
  assert.match(
    diagnostic,
    /invalid-config|config-invalid/,
    "updater must classify the config refusal",
  );
  assert.ok(
    diagnostic.includes("agents.defaults.sandbox.docker.network"),
    "updater refusal must identify the network field",
  );
  assert.equal(
    get("agents.defaults.sandbox.docker.network"),
    network,
    "refused update changed the network",
  );
  assert.deepEqual(
    installedBuild(),
    baselineBuild,
    "refused update did not preserve the old installation",
  );
  run(cli, ["config", "set", "agents.defaults.sandbox.docker.network", "none"]);
  run(cli, [
    "update",
    "--channel",
    "stable",
    "--tag",
    `file:${target}`,
    "--yes",
    "--no-restart",
    "--json",
  ]);
  assert.deepEqual(
    JSON.parse(
      readFileSync(path.join(prefix, "lib/node_modules/openclaw/dist/build-info.json"), "utf8"),
    ),
    expected,
  );
  assert.equal(get("agents.defaults.sandbox.docker.network"), "none");
  run(cli, [
    "config",
    "set",
    "agents.defaults.sandbox.dangerous_network_mode",
    "true",
    "--strict-json",
  ]);
  assert.equal(get("agents.defaults.sandbox.dangerous_network_mode"), true);
  run(cli, ["config", "set", "agents.defaults.sandbox.docker.network", network]);
  assert.equal(get("agents.defaults.sandbox.docker.network"), network);
  const audit = JSON.parse(
    execFileSync(cli, ["security", "audit", "--json"], { env, cwd: packageRoot, encoding: "utf8" }),
  );
  assert.ok(audit.findings.some((f) => f.checkId === "sandbox.dangerous_network_mode"));
  run(cli, ["config", "validate"]);
  console.log(
    JSON.stringify({
      baseline,
      commit: expected.commit,
      network,
      dangerous_network_mode: true,
      result: "passed",
    }),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
