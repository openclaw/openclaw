import fs from "node:fs";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createConfigIO } from "../../config/io.js";
import { createConfigFileSnapshot } from "../../config/io.snapshot-shared.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { createUpdateConfigFailure } from "./update-command-config-failure.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

describe("update config failure guidance", () => {
  it.each([
    { included: false, column: 1, originalSource: '{"apiKey":"synthetic-private-parser-value",\n' },
    { included: true, column: 1, originalSource: '{"apiKey":"synthetic-private-parser-value",\n' },
    { included: false, column: 0, originalSource: '{"apiKey":"synthetic-private-parser-value\n' },
  ])(
    "names the failing source and safe position (included=$included, column=$column)",
    async ({ included, column, originalSource }) => {
      const home = dirs.make("update-source-failure-");
      const configPath = nodePath.join(home, "openclaw.json");
      const sourcePath = included ? nodePath.join(home, "included.json5") : configPath;
      vi.stubEnv("HOME", home);
      vi.stubEnv("OPENCLAW_STATE_DIR", nodePath.join(home, "state"));
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      if (included) {
        fs.writeFileSync(configPath, JSON.stringify({ $include: "included.json5" }));
      }
      fs.writeFileSync(sourcePath, originalSource);
      const snapshot = await createConfigIO({
        observe: false,
        pluginValidation: "core-only",
      }).readConfigFileSnapshot();
      expect(snapshot.issues[0]).toMatchObject({
        errorCode: "CONFIG_SOURCE_INVALID",
        source: sourcePath,
      });
      if (column === 0) {
        expect(snapshot.issues[0]?.message).toMatch(/JSON5:.* at 2:0$/u);
      }
      const original = JSON.stringify(snapshot);
      const failure = createUpdateConfigFailure(snapshot);
      const filename = nodePath.basename(sourcePath);
      expect(failure.failureFacts[0]).toMatchObject({
        check: "invalid-config",
        code: "invalid-config",
        affectedKey: "<root>",
        message: `${filename} has a JSON5 syntax error at line 2, column ${column}.`,
      });
      expect(failure.message).toContain(
        `${filename} has a JSON5 syntax error at line 2, column ${column}.`,
      );
      expect(failure.nextAction).toBe(
        `Edit ${sourcePath} to fix its syntax, then retry the update.`,
      );
      expect(JSON.stringify(failure)).not.toMatch(
        /SyntaxError:|JSON5:|doctor --fix|Invalid configuration field|synthetic-private-parser-value/u,
      );
      expect(failure.message).toContain(sourcePath);
      expect(JSON.stringify(failure.failureFacts)).not.toContain(home);
      expect(failure.message).not.toContain(snapshot.issues[0]!.message);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe(originalSource);
      expect(JSON.stringify(snapshot)).toBe(original);
      expect(fs.existsSync(resolveOpenClawStateSqlitePath(process.env))).toBe(false);
    },
  );

  it("keeps non-parse include failures distinct from syntax and read-access failures", async () => {
    const home = dirs.make("update-include-failure-");
    const configPath = nodePath.join(home, "openclaw.json");
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", nodePath.join(home, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const original = JSON.stringify({ $include: 42 });
    fs.writeFileSync(configPath, original);
    const snapshot = await createConfigIO({
      observe: false,
      pluginValidation: "core-only",
    }).readConfigFileSnapshot();
    expect(snapshot.issues[0]).toMatchObject({ errorCode: "CONFIG_SOURCE_INVALID" });
    expect(snapshot.issues[0]?.source).toBeUndefined();
    const failure = createUpdateConfigFailure(snapshot);
    expect(failure.reason).toBe("invalid-config");
    expect(failure.failureFacts[0]?.message).toBe(
      "OpenClaw couldn’t resolve configuration includes for openclaw.json.",
    );
    expect(failure.nextAction).toBe(
      `Check the $include entries starting in ${configPath}, then retry the update.`,
    );
    expect(failure.message).not.toMatch(/syntax|line \d|column \d|doctor --fix|file access/u);
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    expect(fs.existsSync(resolveOpenClawStateSqlitePath(process.env))).toBe(false);
  });

  it("targets the known circular include relationship without exposing source values", async () => {
    const home = dirs.make("update-circular-include-");
    const configPath = nodePath.join(home, "openclaw.json");
    const first = nodePath.join(home, "a.json5");
    const last = nodePath.join(home, "b.json5");
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", nodePath.join(home, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const sources = new Map([
      [configPath, JSON.stringify({ $include: "a.json5" })],
      [first, JSON.stringify({ $include: "b.json5" })],
      [last, JSON.stringify({ $include: "a.json5", apiKey: "synthetic-private-include-value" })],
    ]);
    for (const [file, source] of sources) {
      fs.writeFileSync(file, source);
    }
    const snapshot = await createConfigIO({
      observe: false,
      pluginValidation: "core-only",
    }).readConfigFileSnapshot();
    expect(snapshot.issues[0]).toMatchObject({ errorCode: "CONFIG_SOURCE_INVALID" });
    expect(snapshot.issues[0]?.source).toBeUndefined();
    const original = JSON.stringify(snapshot);
    const failure = createUpdateConfigFailure(snapshot);
    expect(failure.failureFacts[0]?.message).toBe(
      "b.json5 includes a.json5, creating a circular configuration include.",
    );
    expect(failure.nextAction).toBe(
      `Edit ${last} to remove its circular $include reference to ${first}, then retry the update.`,
    );
    expect(failure.message).not.toMatch(
      /syntax|line \d|column \d|doctor --fix|synthetic-private-include-value/u,
    );
    expect(JSON.stringify(failure.failureFacts)).not.toContain(home);
    expect(JSON.stringify(snapshot)).toBe(original);
    for (const [file, source] of sources) {
      expect(fs.readFileSync(file, "utf8")).toBe(source);
    }
    expect(fs.existsSync(resolveOpenClawStateSqlitePath(process.env))).toBe(false);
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
});
