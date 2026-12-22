import assert from "node:assert/strict";
import { chmodSync, copyFileSync } from "node:fs";
import path from "node:path";
import { classifyReleaseTrain, parseReleaseVersion } from "../../../lib/release-version.mjs";
import { assertCompletedUpdate } from "./update-receipt.mjs";

export function prepareNativeRuntimePath(runtime) {
  // A runner's selected Node may live below private toolchain directories.
  // Keep the fixture's executable accessible for its whole owned service lifetime.
  const node = path.join(runtime, "node");
  copyFileSync(process.execPath, node);
  chmodSync(node, 0o755);
  return `${runtime}:${path.dirname(process.execPath)}:${process.env.PATH}`;
}

// Native cells run sequentially on one disposable Linux guest. Container flows
// retain their own planner and manual restart contract.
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

export function assertNativeUpdate({ result, before, after, rpc, candidate, live }) {
  if (result.phase === undefined) {
    assert.equal(result.status, "ok", `Native update failed: ${result.reason}`);
  }
  const modern = assertCompletedUpdate(result);
  const receipt = modern ? result : result.run;
  assert.equal(receipt?.status, "succeeded", "Updater did not record success");
  const verification = receipt.verification;
  for (const fact of ["serviceRunning", "versionMatch", "coreReady"]) {
    assert.equal(verification?.[fact], true, `Updater verification missing ${fact}`);
  }
  if (modern) {
    assert.equal(verification.booted, true, "Updater did not confirm candidate boot");
    assert.equal(verification.runningVersion, candidate.version);
    assert.equal(verification.runningBuildId, candidate.buildId);
    assert(
      receipt.steps.some((step) => step.step === "restarting" && step.status === "completed"),
      "Updater did not verify its restart",
    );
    assert(Number.isSafeInteger(live?.beforePid) && live.beforePid > 1);
    assert(Number.isSafeInteger(live?.afterPid) && live.afterPid > 1);
    assert.notEqual(live.beforePid, live.afterPid, "Serving Gateway PID did not change");
    assert.equal(live.readyz.status, 200);
    assert.equal(live.readyz.body.ready, true);
    assert.equal(live.readyz.body.coreReady, true);
    assert.deepEqual(live.readyz.body.failing, []);
    assert.equal(live.health.ok, true);
    assert.equal(live.health.coreReady, true);
    assert.deepEqual(live.health.channels, {}, "Disabled channels appeared in the fixture");
    if (live.health.plugins !== undefined) {
      assert.deepEqual(live.health.plugins.errors, []);
      assert.deepEqual(live.health.plugins.unavailable, []);
    }
  } else {
    for (const fact of ["channelsReady", "readyz", "settled"]) {
      assert.equal(verification?.[fact], true, `Updater verification missing ${fact}`);
    }
    assert.deepEqual(verification.pluginErrors, []);
    assert(
      result.steps.some((step) => step.name === "gateway verification" && step.exitCode === 0),
      "Updater did not verify its restart",
    );
    assert.equal(
      Number(verification.pid),
      Number(after.MainPID),
      "Recorded PID differs from native MainPID",
    );
  }
  assert.notEqual(before.MainPID, after.MainPID, "Native MainPID did not change");
  assert.equal(rpc.rpc?.ok, true, "Authenticated candidate RPC failed");
  assert.equal(rpc.rpc.server.version, candidate.version);
  assert.equal(rpc.rpc.server.buildId, candidate.buildId, "Serving build differs from candidate");
}
