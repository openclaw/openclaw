import fs from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveGatewayStartupMaintenanceReason } from "../cli/gateway-cli/startup-maintenance.js";
import { resolveDaemonRuntimePinStorePath } from "../daemon/runtime-pin-paths.js";
import { withDaemonRuntimePinStore } from "../daemon/runtime-pin-store.js";
import { SqliteIntegrityError } from "../infra/sqlite-integrity.js";
import {
  initializeFreshDaemonRuntimePinMigration,
  migrateDaemonRuntimePins,
} from "../infra/state-migrations.daemon-runtime-pins.js";
import { ExitError } from "../runtime.js";
import { classifyAgentDatabaseFailure } from "../state/agent-database-admission.js";
import { OpenClawStateDatabaseSchemaMigrationRequiredError } from "../state/openclaw-state-db-schema-migration-required.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  refuseStartupMigrationsForLiveGatewayOwner,
  rethrowStartupConfigFailure,
} from "./doctor-startup-migration-refusal.js";

describe("startup refusal handoff", () => {
  it.each(["work", "default"])(
    "names the supplied profile in the live gateway stop instruction for %s",
    async (profile) => {
      const gatewayLock = await import("../infra/gateway-lock.js");
      using readActiveGatewayLockIdentity = vi
        .spyOn(gatewayLock, "readActiveGatewayLockIdentity")
        .mockResolvedValueOnce({ pid: 1234, createdAt: "2026-01-01T00:00:00.000Z", port: 18789 });
      using output = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const env = { OPENCLAW_PROFILE: profile };
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv("OPENCLAW_PROFILE", "other");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);

      const refusal = refuseStartupMigrationsForLiveGatewayOwner(env);

      await expect(refusal).rejects.toBeInstanceOf(ExitError);
      await expect(refusal).rejects.toMatchObject({ code: 78 });
      expect(readActiveGatewayLockIdentity).toHaveBeenCalledWith({ env });
      expect(output).toHaveBeenCalledWith(
        expect.stringContaining(
          `Stop it with "openclaw --profile ${profile} gateway stop" in an interactive terminal`,
        ),
      );
    },
  );

  it("names the shared store and its recovery when native corruption stops startup", () => {
    const message = "SQLite integrity_check failed for state/openclaw.sqlite: malformed";
    const damage = new SqliteIntegrityError(message, Object.assign(new Error(), { errcode: 779 }));
    const locked = new SqliteIntegrityError(
      "database is locked",
      Object.assign(new Error(), { errcode: 5 }),
    );
    using output = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => rethrowStartupConfigFailure(locked)).toThrow(locked);
    expect(output).not.toHaveBeenCalled();
    expect(() => rethrowStartupConfigFailure(damage)).toThrow(
      expect.objectContaining({ code: 78, cause: damage }),
    );
    expect(output).toHaveBeenCalledWith(
      expect.stringMatching(
        /shared state database .*openclaw\.sqlite is corrupt: .*malformed.*-wal.*-shm.*openclaw doctor --fix.*openclaw backup restore/,
      ),
    );
    expect(damage.message).toBe(message);
  });

  it.each([
    ["non-SQLite bytes", "file is not a database"],
    ["a truncated database", "database disk image is malformed"],
  ])(
    "gives Doctor's service database advice instead of blaming the shared store for %s",
    async (damage, reason) => {
      await withOpenClawTestState({ label: "startup-service-database" }, async ({ env }) => {
        withDaemonRuntimePinStore(env, true, () => undefined);
        const file = resolveDaemonRuntimePinStorePath(env);
        const damaged =
          damage === "non-SQLite bytes"
            ? Buffer.from("not a database")
            : fs.readFileSync(file).subarray(0, 100);
        fs.writeFileSync(file, damaged);
        let failure: unknown;
        try {
          initializeFreshDaemonRuntimePinMigration(env);
        } catch (error) {
          failure = error;
        }
        using output = vi.spyOn(console, "error").mockImplementation(() => undefined);
        expect(() => rethrowStartupConfigFailure(failure)).toThrow(
          expect.objectContaining({ code: 78, cause: failure }),
        );
        const message = output.mock.calls.flat().join("\n");
        const doctor = await migrateDaemonRuntimePins(env);
        expect(message).toBe(`OpenClaw cannot start: ${doctor.warnings.join("\n")}`);
        expect(message).toContain("control/services.sqlite is damaged.");
        expect(message).toContain(`(${reason}): ${file}`);
        expect(fs.readFileSync(file)).toEqual(damaged);
      });
    },
  );

  it("does not blame the shared store for a corrupt agent auth source", () => {
    const failure = new Error("shared auth detection failed", {
      cause: classifyAgentDatabaseFailure(
        "main",
        "/synthetic/agents/main/agent/openclaw-agent.sqlite",
        Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
      ),
    });
    using output = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => rethrowStartupConfigFailure(failure)).toThrow();
    expect(output.mock.calls.flat().join("\n")).not.toContain("shared state database");
  });

  it("does not blame the shared store for an unclassified agent store failure", () => {
    const failure = new Error(
      "SQLite integrity_check failed for /synthetic/agents/beta/agent/openclaw-agent.sqlite: malformed",
      { cause: Object.assign(new Error("database disk image is malformed"), { errcode: 11 }) },
    );
    using output = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => rethrowStartupConfigFailure(failure)).toThrow();
    expect(output.mock.calls.flat().join("\n")).not.toContain("shared state database");
  });

  it("preserves maintenance classification after the preflight exit", () => {
    const cause = new OpenClawStateDatabaseSchemaMigrationRequiredError(
      "audit-events-v2",
      "/synthetic/state/openclaw.sqlite",
    );
    const output = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let refusal: unknown;
    try {
      rethrowStartupConfigFailure(cause);
    } catch (error) {
      refusal = error;
    } finally {
      output.mockRestore();
    }
    expect(resolveGatewayStartupMaintenanceReason(refusal)).toBe("state database schema migration");
  });
});
