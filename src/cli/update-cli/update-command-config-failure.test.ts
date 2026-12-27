import fs from "node:fs";
import nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createConfigIO } from "../../config/io.js";
import { createConfigFileSnapshot } from "../../config/io.snapshot-shared.js";
import { describeUnconfirmedHolderRecovery } from "../../infra/gateway-lock-payload.js";
import { GatewayStateOwnerContentionError } from "../../infra/gateway-state-owner-errors.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import {
  createUpdateConfigFailure,
  resolveUpdateOwnershipFailure,
} from "./update-command-config-failure.js";
import { updateMaintenanceError } from "./update-maintenance-error.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("update config failure guidance", () => {
  it("only advises stopping a verified holder when the state owner is unconfirmed", () => {
    const owner = new GatewayStateOwnerContentionError(
      "/synthetic/openclaw.sqlite",
      undefined,
      "recovery steps",
      {
        pid: 42,
        role: "gateway",
        recovery: describeUnconfirmedHolderRecovery({ OPENCLAW_PROFILE: "work" }),
      },
      "unconfirmed",
    );
    const error = new Error("maintenance lock", { cause: new Error("lock", { cause: owner }) });

    expect(String(updateMaintenanceError(error))).toContain("recovery steps");
    expect(String(updateMaintenanceError(error))).not.toContain("gateway stop");
    const failure = resolveUpdateOwnershipFailure(error);
    expect(failure?.failureFacts[0]?.code).toBe("gateway-ownership-unverified");
    expect(failure?.nextAction).toMatch(
      /PID 42.*only if it is an OpenClaw process that uses this state directory.*--profile work gateway recover-lock/u,
    );
    expect(failure?.nextAction).not.toContain("service manager");
  });

  it.each([
    {
      kind: "syntax error",
      files: { "openclaw.json": '{\n  "gateway": {\n' },
      error: /JSON5 parse failed: .*at 3:1/u,
      fact: "Configuration file syntax error",
      nextAction: (home: string) =>
        `Fix the syntax error in ${nodePath.join(home, "openclaw.json")}, then rerun the update.`,
    },
    {
      kind: "circular include",
      files: {
        "openclaw.json": '{ "$include": "a.json5" }',
        "a.json5": '{ "$include": "b.json5" }',
        "b.json5": '{ "$include": "a.json5" }',
      },
      error: /Circular include detected: .*a\.json5 -> .*b\.json5 -> .*a\.json5/u,
      fact: "Configuration include error",
      nextAction: (home: string) =>
        `Fix the $include entries in ${nodePath.join(home, "openclaw.json")} and the files it includes, then rerun the update.`,
    },
  ])("reports a config $kind as a file to fix, not a Doctor repair", async (fixture) => {
    const home = tempDirs.make("update-config-source-");
    for (const [name, source] of Object.entries(fixture.files)) {
      fs.writeFileSync(nodePath.join(home, name), source);
    }
    const snapshot = await createConfigIO({
      env: {
        HOME: home,
        OPENCLAW_STATE_DIR: nodePath.join(home, "state"),
        OPENCLAW_CONFIG_PATH: nodePath.join(home, "openclaw.json"),
      },
      observe: false,
      pluginValidation: "core-only",
    }).readConfigFileSnapshot();

    const failure = createUpdateConfigFailure(snapshot);

    expect(failure.reason).toBe("invalid-config");
    expect(failure.message).toMatch(fixture.error);
    expect(failure.nextAction).toMatch(fixture.error);
    expect(failure.nextAction).toContain(fixture.nextAction(home));
    expect(failure.message).not.toMatch(/doctor|retired|Invalid configuration field/iu);
    expect(failure.failureFacts.map((fact) => fact.message)).toEqual([fixture.fact]);
    expect(JSON.stringify(failure.failureFacts)).not.toContain(home);
  });

  it.each([
    {
      code: "EACCES",
      contention: false,
      expectedCode: "EACCES",
      guidance: "Check configuration file access",
    },
    {
      code: null,
      contention: true,
      expectedCode: "gateway-maintenance-busy",
      guidance: "Wait for the active Gateway or maintenance operation",
    },
  ])(
    "preserves config access and live maintenance guidance ($expectedCode)",
    ({ code, contention, expectedCode, guidance }) => {
      const snapshot = createConfigFileSnapshot({
        path: "/fixture/openclaw.json",
        exists: true,
        raw: null,
        parsed: null,
        sourceConfig: {},
        runtimeConfig: {},
        valid: false,
        issues: [],
        warnings: [],
        legacyIssues: [],
        readError: { code },
      });
      const cause = contention
        ? new DoctorMaintenanceRefusalError("synthetic-private-owner", {
            kind: "deferred",
            reason: "coordinator-contention",
          })
        : undefined;
      const failure = createUpdateConfigFailure(snapshot, cause);
      expect(failure.reason).toBe("config-read-failed");
      expect(failure.failureFacts?.[0]?.code).toBe(expectedCode);
      expect(failure.nextAction).toContain(guidance);
      expect(failure.nextAction).not.toContain("recover-lock");
      expect(JSON.stringify(failure)).not.toContain("synthetic-private-owner");
    },
  );

  it.each([
    { path: "agents.list", included: true, manual: true, retired: false },
    { path: "agents.entries", included: true, manual: true, retired: false },
    { path: "agents.list", included: false, manual: false, retired: false },
    { path: "gateway.port", included: true, manual: false, retired: false },
    { path: "agents.list", included: true, manual: true, retired: true },
  ])(
    "preserves safe recovery guidance for $path (included=$included, retired=$retired)",
    ({ path, included, manual, retired }) => {
      const rejectedValue = "synthetic-private-rejected-value";
      const issue = { path, message: `Rejected ${rejectedValue}` };
      const originalConfig = {
        agents: {},
        ...(retired ? { heartbeat: { every: rejectedValue } } : {}),
      };
      const snapshot = createConfigFileSnapshot({
        path: "/fixture/openclaw.json",
        exists: true,
        raw: rejectedValue,
        parsed: {},
        sourceConfigBeforeMigrations: originalConfig,
        sourceConfig: {},
        runtimeConfig: {},
        valid: false,
        agentRosterIncludeOwned: included,
        issues: [issue],
        warnings: [],
        legacyIssues: [issue],
      });

      const failure = createUpdateConfigFailure(snapshot);

      expect(failure.reason).toBe("invalid-config");
      expect(failure.message).toContain(`${path}: Invalid configuration field`);
      expect(failure.message).toContain(failure.nextAction);
      if (retired) {
        expect(failure.message).toContain(
          "configuration contains retired fields that current Doctor cannot migrate",
        );
        expect(failure.nextAction).toMatch(
          /Install OpenClaw 2026\.9\.5[\s\S]*openclaw doctor --fix/,
        );
        expect(failure.nextAction).not.toContain("consolidate");
      } else if (manual) {
        expect(failure.nextAction).toContain(
          "Back up the root config, included files, and persisted state",
        );
        expect(failure.nextAction).toContain(
          "temporarily consolidate the original legacy config into one openclaw.json",
        );
        expect(failure.nextAction).toContain(
          "Preserve roster order, legacy markers, environment and secret references",
        );
        expect(failure.nextAction).toContain(
          "split the repaired config back into includes and validate again",
        );
        expect(failure.nextAction).toContain(
          "https://docs.openclaw.ai/gateway/doctor/config-migrations#agent-roster-migration",
        );
      } else {
        expect(failure.nextAction).toMatch(/^Run `openclaw doctor --fix`/);
        expect(failure.nextAction).not.toContain("consolidate");
      }
      expect(
        JSON.stringify({
          message: failure.message,
          nextAction: failure.nextAction,
          failureFacts: failure.failureFacts,
        }),
      ).not.toContain(rejectedValue);
    },
  );

  it("names unrecognized keys in the local refusal but not in failure facts", () => {
    const issues = [
      { path: "tools.web", message: 'Unrecognized key: "x_search"' },
      { path: "gateway", message: 'Unrecognized keys: "controlUi", "tailscale"' },
      { path: "gateway.port", message: "Rejected synthetic-private-rejected-value" },
    ];
    const snapshot = createConfigFileSnapshot({
      path: "/fixture/openclaw.json",
      exists: true,
      raw: "{}",
      parsed: {},
      sourceConfig: {},
      runtimeConfig: {},
      valid: false,
      issues,
      warnings: [],
      legacyIssues: [],
    });

    const failure = createUpdateConfigFailure(snapshot);

    expect(failure.reason).toBe("invalid-config");
    expect(failure.message).toContain('- tools.web: Unrecognized key: "x_search"');
    expect(failure.message).toContain('- gateway: Unrecognized keys: "controlUi", "tailscale"');
    expect(failure.message).toContain("- gateway.port: Invalid configuration field");
    expect(failure.message).not.toContain("synthetic-private-rejected-value");
    expect(failure.failureFacts.map((fact) => [fact.affectedKey, fact.message])).toEqual([
      ["tools.web", "unrecognized key <key>"],
      ["gateway", "unrecognized key <key>"],
      ["gateway.port", "Invalid configuration field"],
    ]);
    expect(JSON.stringify(failure.failureFacts)).not.toMatch(/x_search|controlUi|tailscale/);
  });

  it("strips terminal control sequences from unrecognized key names", () => {
    const snapshot = createConfigFileSnapshot({
      path: "/fixture/openclaw.json",
      exists: true,
      raw: "{}",
      parsed: {},
      sourceConfig: {},
      runtimeConfig: {},
      valid: false,
      issues: [{ path: "tools", message: 'Unrecognized key: "bad\u001b[31mkey"' }],
      warnings: [],
      legacyIssues: [],
    });

    const failure = createUpdateConfigFailure(snapshot);

    expect(failure.message).toContain('tools: Unrecognized key: "badkey"');
    expect(failure.message).not.toContain("\u001b");
  });

  it("strips terminal control sequences from the config file to fix", () => {
    const snapshot = createConfigFileSnapshot({
      path: "/fixture/openclaw.json",
      exists: true,
      raw: "{",
      parsed: {},
      sourceConfig: {},
      runtimeConfig: {},
      valid: false,
      issues: [
        {
          path: "",
          errorCode: "CONFIG_SOURCE_INVALID",
          source: "/fixture/bad\u001b[31m.json5",
          message: "JSON5 parse failed: SyntaxError: JSON5: invalid end of input at 2:1",
        },
      ],
      warnings: [],
      legacyIssues: [],
    });

    const failure = createUpdateConfigFailure(snapshot);

    expect(failure.nextAction).toContain(
      "Fix the syntax error in /fixture/bad.json5, then rerun the update.",
    );
    expect(failure.message).not.toContain("\u001b");
  });
});
