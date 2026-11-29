import assert from "node:assert/strict";
import { chmodSync, copyFileSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { classifyReleaseTrain, parseReleaseVersion } from "../../../lib/release-version.mjs";

export function prepareNativeRuntimePath(runtime) {
  // A runner's selected Node may live below private toolchain directories.
  // Keep the fixture's executable accessible for its whole owned service lifetime.
  const node = path.join(runtime, "node");
  copyFileSync(process.execPath, node);
  chmodSync(node, 0o755);
  return `${runtime}:${path.dirname(process.execPath)}:${process.env.PATH}`;
}

export function observeNativeAdmissionGuidance(directory, printedOutput) {
  // Candidate admission emits reasons[].nextAction, not top-level guidance.
  const candidateNextActions = readdirSync(directory)
    .filter((name) => /^admission-\d+\.stdout$/u.test(name))
    .flatMap((name) => JSON.parse(readFileSync(path.join(directory, name), "utf8")).reasons)
    .map((reason) => reason.nextAction)
    .filter((nextAction) => typeof nextAction === "string");
  return {
    candidateNextActions,
    candidateNextActionPrinted:
      candidateNextActions.length > 0
        ? candidateNextActions.every(
            (nextAction) =>
              printedOutput.includes(nextAction) ||
              printedOutput.includes(JSON.stringify(nextAction)),
          )
        : null,
  };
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

// Shipped updaters cannot delegate another account's state to candidate admission.
export function assertNativeSystemRefusal({ result, exitCode, before, after, rpc, baseline }) {
  assert.equal(exitCode, 1, "Published cross-account updater must refuse");
  assert.equal(result.status, "error");
  assert.equal(result.reason, "service-account-mismatch");
  assert(
    result.failedStep?.failureFacts?.some(
      (fact) => fact.check === "candidate-admission" && fact.code === "service-account-mismatch",
    ),
    "Refusal did not come from candidate admission",
  );
  assert.equal(result.run, undefined, "Refused update must not record an update run");
  assert.equal(after.MainPID, before.MainPID, "Refused update restarted the service");
  assert.equal(rpc.rpc?.ok, true, "Published Gateway is no longer reachable");
  assert.equal(rpc.rpc.server.version, baseline.version);
  assert.equal(
    rpc.rpc.server.buildId,
    baseline.buildId,
    "Refused update changed the serving build",
  );
}

export function assertNativeUpdate({ result, before, after, rpc, candidate }) {
  assert.equal(result.status, "ok", `Native update failed: ${result.reason}`);
  assert.equal(result.run?.status, "succeeded", "Updater did not record success");
  const verification = result.run.verification;
  for (const fact of [
    "serviceRunning",
    "versionMatch",
    "channelsReady",
    "readyz",
    "coreReady",
    "settled",
  ]) {
    assert.equal(verification?.[fact], true, `Updater verification missing ${fact}`);
  }
  assert.deepEqual(verification.pluginErrors, []);
  assert(
    result.steps.some((step) => step.name === "gateway verification" && step.exitCode === 0),
    "Updater did not verify its restart",
  );
  assert.notEqual(before.MainPID, after.MainPID, "Native MainPID did not change");
  assert.equal(
    Number(verification.pid),
    Number(after.MainPID),
    "Recorded PID differs from native MainPID",
  );
  assert.equal(rpc.rpc?.ok, true, "Authenticated candidate RPC failed");
  assert.equal(rpc.rpc.server.version, candidate.version);
  assert.equal(rpc.rpc.server.buildId, candidate.buildId, "Serving build differs from candidate");
}
