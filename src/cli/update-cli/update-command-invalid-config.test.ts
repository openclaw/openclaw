import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as deferredMigrations from "../../infra/deferred-plugin-migrations.js";
import { GatewayLockNamespaceError } from "../../infra/gateway-lock-payload.js";
import { GatewayLockError } from "../../infra/gateway-lock.js";
import { SqliteReadOnlyInspectionContentionError } from "../../infra/sqlite-readonly-worker-protocol.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import { UpdateRequesterRevokedError } from "../../infra/update-requester-authority.js";
import * as updateRuns from "../../infra/update-run-reader.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import { defaultRuntime } from "../../runtime.js";
import { withUpdateAdmissionReporting } from "./update-command-admission-report.js";
import { readUpdateChannelConfig } from "./update-command-config.js";
import { installFreshUpdateFixture } from "./update-command-fresh.test-support.js";
import * as commandResult from "./update-command-result.js";
import { updateCommand } from "./update-command.js";

const { fixture } = installFreshUpdateFixture();

it("preserves the ownership refusal through dry-run config loading without leaking holder details", async () => {
  const privateDetail = "synthetic-private-holder";
  const cause = new DoctorMaintenanceRefusalError(
    privateDetail,
    { kind: "data-at-risk", reason: "gateway-state-unverified" },
    {
      cause: new GatewayLockError(
        privateDetail,
        new GatewayLockNamespaceError({ host: privateDetail, pid: 4242 }),
      ),
    },
  );
  vi.spyOn(deferredMigrations, "readDeferredPluginMigrationsAsync").mockRejectedValue(cause);

  await expect(updateCommand({ channel: "dev", dryRun: true, json: true })).rejects.toMatchObject({
    code: 1,
  });

  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "config-read-failed",
      recovery: expect.objectContaining({
        serviceRestartSafe: false,
        dataAtRisk: "gateway-state-unverified",
      }),
      failedStep: expect.objectContaining({
        failureFacts: [expect.objectContaining({ code: "gateway-ownership-unverified" })],
      }),
    }),
  );
  const output = JSON.stringify([
    vi.mocked(defaultRuntime.writeJson).mock.calls,
    vi.mocked(defaultRuntime.error).mock.calls,
  ]);
  expect(output).toContain("Stop the recorded Gateway");
  expect(output).not.toContain(privateDetail);
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
});

it.each(["contention", "cleanup", "data-at-risk", "revoked"] as const)(
  "preserves config read control flow for %s before reporting",
  async (kind) => {
    const cause =
      kind === "contention"
        ? new SqliteReadOnlyInspectionContentionError("Synthetic contention")
        : kind === "cleanup"
          ? new CommandProcessCleanupError({
              cause: new GatewayLockNamespaceError({ host: "synthetic-private-holder", pid: 4242 }),
            })
          : kind === "revoked"
            ? new UpdateRequesterRevokedError()
            : new DoctorMaintenanceRefusalError(
                "synthetic-private-holder",
                { kind: "data-at-risk", reason: "gateway-state-unverified" },
                {
                  cause: new GatewayLockNamespaceError({
                    host: "synthetic-private-holder",
                    pid: 4242,
                  }),
                },
              );
    vi.spyOn(deferredMigrations, "readDeferredPluginMigrationsAsync").mockRejectedValue(cause);

    const caught = await readUpdateChannelConfig(false).catch((error: unknown) => error);
    expect(caught).toBe(cause);
    const retained = await readUpdateChannelConfig(false, { tolerateReadFailure: true });
    expect(retained.configReadFailure).toBe(cause);

    if (kind !== "cleanup" && kind !== "data-at-risk") {
      return;
    }
    const originalRecovery = vi.fn(async () => ({
      serviceRestartSafe: true as const,
      version: "2026.10.3",
    }));
    const outcome = commandResult.resolveMutableUpdateFailure({
      cause: caught,
      durationMs: 0,
      mode: "npm",
      root: fixture.root,
      originalRecovery,
    });
    if (kind === "cleanup") {
      await expect(outcome).rejects.toBe(cause);
      await expect(
        withUpdateAdmissionReporting({ json: true }, async () => {
          throw caught;
        }),
      ).rejects.toBe(cause);
    } else {
      const { result, failure } = await outcome;
      expect(failure.cause).toBe(cause);
      expect(result.recovery).toMatchObject({
        serviceRestartSafe: false,
        dataAtRisk: "gateway-state-unverified",
      });
      expect(result.failedStep?.failureFacts).toEqual([
        expect.objectContaining({ code: "gateway-ownership-unverified" }),
      ]);
      expect(JSON.stringify([result, vi.mocked(defaultRuntime.error).mock.calls])).not.toContain(
        "synthetic-private-holder",
      );
    }
    expect(originalRecovery).not.toHaveBeenCalled();
  },
);

it.each([
  { kind: "unknown key", config: { unknownSetting: true } },
  { kind: "malformed source", config: "{" },
])("identifies $kind during a preview", async ({ config }) => {
  const migrations = vi.spyOn(deferredMigrations, "readDeferredPluginMigrationsAsync");
  const history = vi.spyOn(updateRuns, "getUpdateRun");
  const configPath = process.env.OPENCLAW_CONFIG_PATH!;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const original = typeof config === "string" ? config : JSON.stringify(config);
  fs.writeFileSync(configPath, original);

  await updateCommand({
    admission: "installed",
    tag: "2026.9.2",
    json: true,
    yes: true,
    restart: false,
    dryRun: true,
  });

  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      dryRun: true,
      notes: [
        expect.stringMatching(
          typeof config === "string"
            ? /openclaw\.json has a JSON5 syntax error at line 1, column 2[\s\S]*Edit [\s\S]*retry the update/
            : /configuration is invalid[\s\S]*openclaw doctor --fix/,
        ),
      ],
    }),
  );
  expect(fs.readFileSync(configPath, "utf8")).toBe(original);
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
  if (typeof config === "string") {
    expect(migrations).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  }
});

it("classifies an unreadable config preview without changing its source", async () => {
  const configPath = process.env.OPENCLAW_CONFIG_PATH!;
  fs.mkdirSync(configPath, { recursive: true });

  await expect(
    updateCommand({
      admission: "installed",
      channel: "stable",
      tag: "2026.9.2",
      json: true,
      yes: true,
      restart: false,
      dryRun: true,
    }),
  ).rejects.toMatchObject({ exitCode: 1 });

  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "error",
      reason: "config-read-failed",
      steps: [
        expect.objectContaining({
          failureFacts: [expect.objectContaining({ check: "config", code: "EISDIR" })],
        }),
      ],
    }),
  );
  expect(fs.statSync(configPath).isDirectory()).toBe(true);
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
});

it("reports a config-source admission cause once in non-JSON output without changing raw facts", async () => {
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
  const result = vi.spyOn(commandResult, "createUpdateCommandFailureResult");
  const configPath = process.env.OPENCLAW_CONFIG_PATH!;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const original = "{\n";
  fs.writeFileSync(configPath, original);

  await expect(updateCommand({ tag: "2026.9.2", yes: true, restart: false })).rejects.toMatchObject(
    { name: "ExitError", code: 1 },
  );

  expect(result).toHaveBeenCalledOnce();
  const failure = result.mock.results[0]!.value;
  expect(failure).toMatchObject({
    reason: "invalid-config",
    failedStep: {
      exitCode: 1,
      failureFacts: [
        {
          check: "invalid-config",
          code: "invalid-config",
          affectedKey: "<root>",
          message: "openclaw.json has a JSON5 syntax error at line 2, column 1.",
        },
      ],
    },
  });
  const output = log.mock.calls.map(([message]) => String(message)).join("\n");
  expect(output.split("openclaw.json has a JSON5 syntax error at line 2, column 1.")).toHaveLength(
    2,
  );
  expect(output).not.toMatch(/Exit code:|Failing check|Failed step:/u);
  expect(output).toContain(`Edit ${configPath} to fix its syntax, then retry the update.`);
  expect(output).not.toMatch(/Invalid configuration field|doctor --fix|SyntaxError:|JSON5:/u);
  expect(output).toContain(configPath);
  expect(JSON.stringify(failure.failedStep.failureFacts)).not.toContain(process.env.HOME!);
  expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
  expect(fs.readFileSync(configPath, "utf8")).toBe(original);
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
});
