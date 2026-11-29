import { spawnSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNativeSystemRefusal,
  assertNativeUnit,
  assertNativeUpdate,
  observeNativeAdmissionGuidance,
  planNativeUpgradeSurvivor,
  prepareNativeRuntimePath,
} from "../../scripts/e2e/lib/upgrade-survivor/native-systemd-contract.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("native upgrade survivor", () => {
  it("runs the selected Node from the fixture's own runtime", () => {
    const runtime = realpathSync(tempDirs.make("survivor-native-runtime-"));
    const result = spawnSync(
      "node",
      ["-p", "JSON.stringify({version:process.version,execPath:process.execPath})"],
      { env: { PATH: prepareNativeRuntimePath(runtime) }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      version: process.version,
      execPath: path.join(runtime, "node"),
    });
  });

  it("selects sequential systemd cells with restart enabled and the extended-channel hop", () => {
    expect(planNativeUpgradeSurvivor()).toEqual([
      { flow: "systemd", baseline: "openclaw@2026.10.9", version: "2026.10.9", updateArgs: [] },
    ]);
    expect(planNativeUpgradeSurvivor({ baselines: ["2026.10.9", "2026.9.36"] })[1]).toEqual({
      flow: "systemd",
      baseline: "openclaw@2026.9.36",
      version: "2026.9.36",
      updateArgs: ["--channel", "stable"],
    });
    expect(() => planNativeUpgradeSurvivor({ flow: "manual" })).toThrow("Unknown native");
    expect(() => planNativeUpgradeSurvivor({ baselines: ["latest"] })).toThrow("exact published");
  });

  it("records nested service-account admission guidance omitted by the published driver", () => {
    const directory = tempDirs.make("survivor-native-admission-");
    const nextAction =
      "This installed updater cannot safely update another account's state. Follow the manual package replacement and ownership-repair instructions at https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account.";
    writeFileSync(
      path.join(directory, "admission-7310.stdout"),
      JSON.stringify({
        protocol: 1,
        verdict: "refuse",
        reasons: [{ code: "service-account-mismatch", nextAction }],
        warnings: [],
      }),
    );
    const receipt = observeNativeAdmissionGuidance(
      directory,
      '{"reason":"service-account-mismatch"}',
    );
    expect(receipt.candidateNextActions).toHaveLength(1);
    expect(receipt.candidateNextActions[0]).toContain(
      "https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account",
    );
    expect(receipt.candidateNextActionPrinted).toBe(false);
    expect(
      observeNativeAdmissionGuidance(directory, JSON.stringify({ nextAction }))
        .candidateNextActionPrinted,
    ).toBe(true);
  });

  it("requires a cross-account refusal to preserve the published package service", () => {
    const baseline = { version: "2026.11.11", buildId: "published-build" };
    const unit = { MainPID: "5101" };
    const result = {
      status: "error",
      reason: "service-account-mismatch",
      failedStep: {
        failureFacts: [{ check: "candidate-admission", code: "service-account-mismatch" }],
      },
    };
    const evidence = {
      result,
      exitCode: 1,
      before: unit,
      after: unit,
      rpc: { rpc: { ok: true, server: baseline } },
      baseline,
    };
    expect(() => assertNativeSystemRefusal(evidence)).not.toThrow();
    expect(() => assertNativeSystemRefusal({ ...evidence, exitCode: 0 })).toThrow("must refuse");
    expect(() => assertNativeSystemRefusal({ ...evidence, after: { MainPID: "5102" } })).toThrow(
      "restarted the service",
    );
    expect(() =>
      assertNativeSystemRefusal({ ...evidence, result: { ...result, failedStep: {} } }),
    ).toThrow("candidate admission");
    expect(() =>
      assertNativeSystemRefusal({
        ...evidence,
        rpc: { rpc: { ok: true, server: { ...baseline, buildId: "candidate-build" } } },
      }),
    ).toThrow("changed the serving build");
  });

  it("rejects manual starts and failed updates even when candidate RPC is healthy", () => {
    const unit = {
      ActiveState: "active",
      SubState: "running",
      MainPID: "200",
      FragmentPath: "/home/fixture/.config/systemd/user/openclaw-gateway.service",
      ControlGroup:
        "/user.slice/user-1001.slice/user@1001.service/app.slice/openclaw-gateway.service",
    };
    const candidate = { version: "2026.10.9", buildId: "candidate-build" };
    const result = {
      status: "ok",
      run: {
        status: "succeeded",
        verification: {
          serviceRunning: true,
          versionMatch: true,
          channelsReady: true,
          readyz: true,
          coreReady: true,
          settled: true,
          pluginErrors: [],
          pid: 200,
        },
      },
      steps: [{ name: "gateway verification", exitCode: 0 }],
    };
    const evidence = {
      result,
      before: { ...unit, MainPID: "100" },
      after: unit,
      rpc: { rpc: { ok: true, server: candidate } },
      candidate,
    };
    expect(() => assertNativeUnit(unit, { home: "/home/fixture", uid: "1001" })).not.toThrow();
    expect(() => assertNativeUpdate(evidence)).not.toThrow();
    expect(() =>
      assertNativeUnit(
        { ...unit, ControlGroup: "/fixture" },
        { home: "/home/fixture", uid: "1001" },
      ),
    ).toThrow("native user manager");
    expect(() =>
      assertNativeUpdate({
        ...evidence,
        result: { ...result, status: "error", reason: "state-migrated-no-rollback" },
      }),
    ).toThrow("state-migrated-no-rollback");
    expect(() => assertNativeUpdate({ ...evidence, result: { ...result, steps: [] } })).toThrow(
      "verify its restart",
    );
    expect(() => assertNativeUpdate({ ...evidence, before: unit })).toThrow("did not change");
    expect(() =>
      assertNativeUpdate({ ...evidence, candidate: { ...candidate, buildId: "other-build" } }),
    ).toThrow("Serving build");
  });
});
