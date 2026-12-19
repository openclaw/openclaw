import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNativeRootPackageOnly,
  assertNativeUnit,
  assertNativeUpdate,
  measureNativeDowntime,
  planNativeUpgradeSurvivor,
} from "../../scripts/e2e/lib/upgrade-survivor/native-systemd-contract.mjs";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("native upgrade survivor", () => {
  it("runs the selected Node and npm from the fixture's own runtime", () => {
    const runtime = realpathSync(tempDirs.make("survivor-native-runtime-"));
    const prepared = execNodeEvalSync(
      `import { prepareNativeRuntimePath } from "./scripts/e2e/lib/upgrade-survivor/native-systemd-contract.mjs";
       console.log(process.version);
       console.log(prepareNativeRuntimePath(${JSON.stringify(runtime)}));`,
    );
    const [version, fixturePath] = prepared.trimEnd().split("\n");
    const result = spawnSync(
      "node",
      ["-p", "JSON.stringify({version:process.version,execPath:process.execPath})"],
      { env: { PATH: fixturePath }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      version,
      execPath: path.join(runtime, "node"),
    });
    const npm = spawnSync("npm", ["--version"], { env: { PATH: runtime }, encoding: "utf8" });
    expect(npm.status, npm.stderr).toBe(0);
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
    expect(() => planNativeUpgradeSurvivor({ baselines: ["latest"] })).toThrow("exact published");
  });

  it("measures each completed outage and flags a Gateway that never recovered", () => {
    const samples = [
      { at: 100, ok: true },
      { at: 200, ok: false },
      { at: 400, ok: true },
      { at: 500, ok: false },
      { at: 700, ok: true },
    ];
    expect(measureNativeDowntime(samples)).toEqual({
      downtimeMs: 600,
      outageOngoing: false,
      samples: 5,
    });
    expect(measureNativeDowntime(samples.slice(0, -1))).toEqual({
      downtimeMs: 400,
      outageOngoing: true,
      samples: 4,
    });
    expect(() => measureNativeDowntime([])).toThrow("no evidence");
    expect(() => measureNativeDowntime(samples.slice(1))).toThrow("healthy predecessor");
  });

  it("rejects root database access or maintenance while allowing package replacement", () => {
    const state = "/home/openclaw/.openclaw";
    expect(() =>
      assertNativeRootPackageOnly(
        '123 openat(AT_FDCWD, "/tmp/global/lib/node_modules/openclaw/package.json", O_RDONLY) = 3',
        state,
      ),
    ).not.toThrow();
    for (const trace of [
      `123 openat(AT_FDCWD, "${state}/state/openclaw.sqlite", O_RDONLY) = 3`,
      `123 openat(AT_FDCWD, "${state}/agents/main/agent/openclaw-agent.sqlite-wal", O_RDWR) = 3`,
      '123 execve("/tmp/global/bin/openclaw", ["openclaw", "doctor", "--fix"], []) = 0',
    ]) {
      expect(() => assertNativeRootPackageOnly(trace, state)).toThrow("performed state work");
    }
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
      live: undefined,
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

    const modern = {
      runId: "native-update",
      phase: "finished",
      status: "succeeded",
      verification: {
        serviceRunning: true,
        versionMatch: true,
        coreReady: true,
        booted: true,
        runningVersion: candidate.version,
        runningBuildId: candidate.buildId,
      },
      steps: [{ step: "restarting", status: "completed" }],
    };
    const live = {
      beforePid: 201,
      afterPid: 202,
      readyz: { status: 200, body: { ready: true, coreReady: true, failing: [] } },
      health: { ok: true, coreReady: true, channels: {} },
    };
    const modernEvidence = { ...evidence, result: modern, live };
    expect(() => assertNativeUpdate(modernEvidence)).not.toThrow();
    for (const receipt of [
      { ...modern, status: "failed" },
      { ...modern, phase: "prepared" },
      { ...modern, steps: [] },
      { ...modern, verification: { ...modern.verification, booted: false } },
      {
        ...modern,
        verification: { ...modern.verification, rollbackOutcome: { status: "succeeded" } },
      },
      { ...modern, verification: { ...modern.verification, runningBuildId: "old-build" } },
    ]) {
      expect(() => assertNativeUpdate({ ...modernEvidence, result: receipt })).toThrow();
    }
    for (const observation of [
      undefined,
      { ...live, afterPid: live.beforePid },
      {
        ...live,
        readyz: { status: 503, body: { ready: false, coreReady: true, failing: ["chat"] } },
      },
      { ...live, health: { ...live.health, coreReady: false } },
      {
        ...live,
        health: { ...live.health, plugins: { errors: ["plugin failed"], unavailable: [] } },
      },
      {
        ...live,
        health: { ...live.health, plugins: { errors: [], unavailable: ["missing plugin"] } },
      },
    ]) {
      expect(() => assertNativeUpdate({ ...modernEvidence, live: observation })).toThrow();
    }
  });
});
