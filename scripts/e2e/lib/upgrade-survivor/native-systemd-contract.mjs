import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { classifyReleaseTrain, parseReleaseVersion } from "../../../lib/release-version.mjs";
import { assertCompletedUpdate } from "../../../lib/update-receipt.mjs";
import { readDatabase } from "./observations.mjs";

export function prepareNativeRuntimePath(runtime) {
  const node = path.join(runtime, "node");
  copyFileSync(process.execPath, node);
  chmodSync(node, 0o755);
  const npmCli = realpathSync(path.join(path.dirname(process.execPath), "npm"));
  assert(npmCli.endsWith("/bin/npm-cli.js"), `Unexpected npm entry point: ${npmCli}`);
  cpSync(path.resolve(npmCli, "../.."), path.join(runtime, "node_modules/npm"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  const expose = (file) => {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      return;
    }
    chmodSync(file, (stat.mode & 0o777) | (stat.isDirectory() ? 0o555 : 0o444));
    if (stat.isDirectory()) {
      for (const entry of readdirSync(file)) {
        expose(path.join(file, entry));
      }
    }
  };
  expose(path.join(runtime, "node_modules"));
  chmodSync(path.join(runtime, "node_modules/npm/bin/npm-cli.js"), 0o755);
  symlinkSync("node_modules/npm/bin/npm-cli.js", path.join(runtime, "npm"));
  return `${runtime}:${path.dirname(process.execPath)}:${process.env.PATH}`;
}

export function measureNativeDowntime(observations) {
  assert(observations.length > 1, "Availability monitor produced no evidence");
  assert.equal(observations[0].ok, true, "Availability monitor missed the healthy predecessor");
  let lastHealthy = observations[0].at;
  let outageStart;
  let downtimeMs = 0;
  for (const { at, ok } of observations) {
    if (!ok && outageStart === undefined) {
      outageStart = lastHealthy;
    }
    if (ok) {
      if (outageStart !== undefined) {
        downtimeMs += at - outageStart;
      }
      outageStart = undefined;
      lastHealthy = at;
    }
  }
  if (outageStart !== undefined) {
    downtimeMs += observations.at(-1).at - outageStart;
  }
  return { downtimeMs, outageOngoing: outageStart !== undefined, samples: observations.length };
}

export function planNativeUpgradeSurvivor({ flow = "systemd", baselines = ["2026.10.9"] } = {}) {
  assert.equal(flow, "systemd", "Unknown native upgrade-survivor flow");
  assert(baselines.length > 0, "At least one published baseline is required");
  return [...new Set(baselines)].map((version) => {
    const parsed = parseReleaseVersion(version);
    assert(
      parsed && ["stable", "extended-stable"].includes(classifyReleaseTrain(parsed)),
      "Native baselines must be exact published stable or extended-stable versions",
    );
    return {
      flow,
      baseline: `openclaw@${version}`,
      version,
      updateArgs: classifyReleaseTrain(parsed) === "extended-stable" ? ["--channel", "stable"] : [],
    };
  });
}

export function assertNativeUnit(unit, { home, uid }) {
  assert.equal(unit.ActiveState, "active", "Native unit is not active");
  assert.equal(unit.SubState, "running", "Native unit is not running");
  assert(Number(unit.MainPID) > 0, "Native unit has no MainPID");
  assert.equal(unit.FragmentPath, `${home}/.config/systemd/user/openclaw-gateway.service`);
  assert(
    unit.ControlGroup.startsWith(`/user.slice/user-${uid}.slice/user@${uid}.service/`),
    "Gateway is outside the native user manager",
  );
  assert(unit.ControlGroup.endsWith("/openclaw-gateway.service"));
}

export function inspectNativeSystemState({ state, uid, packageRoot }) {
  assert.equal(process.getuid(), Number(uid), "State inspection must run as the service account");
  const files = [];
  function visit(file) {
    const stat = lstatSync(file);
    assert.equal(stat.uid, Number(uid), `State is not owned by the service account: ${file}`);
    files.push({ path: file, uid: stat.uid });
    if (stat.isDirectory()) {
      for (const name of readdirSync(file)) {
        visit(path.join(file, name));
      }
    }
  }
  visit(state);
  const expected = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")).openclaw
    .schemaVersions;
  const schemas = [
    ["state", path.join(state, "state/openclaw.sqlite")],
    ["agent", path.join(state, "agents/main/agent/openclaw-agent.sqlite")],
  ].map(([role, file]) =>
    readDatabase(file, (db) => {
      const version = db.prepare("PRAGMA user_version").get().user_version;
      const marker = db
        .prepare("SELECT schema_version FROM schema_meta WHERE meta_key='primary'")
        .get().schema_version;
      assert.equal(version, expected[role], `${role} schema differs from candidate`);
      assert.equal(marker, expected[role], `${role} schema metadata differs from candidate`);
      return { role, file, version, marker };
    }),
  );
  return { uid: process.getuid(), files, schemas };
}

export function assertNativeRootPackageOnly(trace, state) {
  const forbidden = trace
    .split("\n")
    .find(
      (line) =>
        (line.includes(state) && /\.(?:sqlite|db)["./-]/u.test(line)) ||
        (/execve\(/u.test(line) && /"doctor"|"backup"|"repair"/u.test(line)),
    );
  assert.equal(forbidden, undefined, `Root package route performed state work: ${forbidden}`);
}

export function assertNativeUpdate({ result, before, after, rpc, candidate }) {
  const lifecycle = result.phase !== undefined;
  assert.equal(
    result.status,
    lifecycle ? "succeeded" : "ok",
    `Native update failed: ${result.reason}`,
  );
  assertCompletedUpdate(result);
  const run = lifecycle ? result : result.run;
  assert.equal(run?.status, "succeeded", "Updater did not record success");
  const verification = run.verification;
  const facts = lifecycle
    ? ["booted", "serviceRunning", "versionMatch", "coreReady"]
    : ["serviceRunning", "versionMatch", "channelsReady", "readyz", "coreReady", "settled"];
  for (const fact of facts) {
    assert.equal(verification?.[fact], true, `Updater verification missing ${fact}`);
  }
  if (lifecycle) {
    assert.equal(
      verification.runningVersion,
      candidate.version,
      "Recorded version differs from candidate",
    );
    assert.equal(
      verification.runningBuildId,
      candidate.buildId,
      "Serving build in receipt differs from candidate",
    );
  } else {
    assert.deepEqual(verification.pluginErrors, []);
  }
  assert(
    result.steps.some((step) =>
      lifecycle
        ? step.step === "activating" && step.status === "completed"
        : step.name === "gateway verification" && step.exitCode === 0,
    ),
    "Updater did not verify its restart",
  );
  assert.notEqual(before.MainPID, after.MainPID, "Native MainPID did not change");
  assert.equal(
    Number(lifecycle ? rpc.service?.runtime?.pid : verification.pid),
    Number(after.MainPID),
    "Recorded PID differs from native MainPID",
  );
  assert.equal(rpc.rpc?.ok, true, "Authenticated candidate RPC failed");
  assert.equal(rpc.rpc.server.version, candidate.version);
  assert.equal(rpc.rpc.server.buildId, candidate.buildId, "Serving build differs from candidate");
}
