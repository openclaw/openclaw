import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayStateOwnerContentionError } from "../../infra/gateway-state-owner-errors.js";
import { findStartupMaintenanceRequiredError } from "../../infra/startup-maintenance-required.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import {
  type AgentDatabaseAdmissionError,
  classifyAgentDatabaseFailure,
  createAgentDatabaseInspectionRefusal,
} from "../../state/agent-database-admission.js";
import { OpenClawDatabaseSchemaPreflightError } from "../../state/openclaw-database-preflight.messages.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { resolveGatewayStartupFailureExitCode } from "./startup-maintenance.js";
import { prepareSystemdGatewayActivation } from "./systemd-activation.js";

const clock = vi.hoisted(() => ({ nowMs: 0 }));
const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  preflight: vi.fn(),
  fullRepair: vi.fn(),
  migrate: vi.fn(async () => ({ changes: [], warnings: [] })),
}));

vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    clock.nowMs += ms;
  },
}));
// mock-isolation: activation owns the outcome; Doctor and state are exercised natively.
vi.mock("../../commands/doctor-database-preflight.js", () => ({
  prepareDoctorDatabasePreflight: mocks.preflight,
}));
// mock-isolation: activation owns the outcome; Doctor and state are exercised natively.
vi.mock("../../commands/doctor-maintenance.js", () => ({
  beginDoctorMaintenance: mocks.begin,
}));
// mock-isolation: activation owns the outcome; Doctor and state are exercised natively.
vi.mock("../../commands/doctor-schema-migrations.js", () => ({
  prepareDoctorDatabaseMigrations: mocks.migrate,
}));
// mock-isolation: activation owns the outcome; Doctor and state are exercised natively.
vi.mock("../../infra/state-migrations.media-persistence.js", () => ({
  migrateLegacyMediaPersistence: async () => ({ changes: [], warnings: [] }),
}));
// mock-isolation: activation owns the outcome; Doctor and state are exercised natively.
vi.mock("../../state/openclaw-state-db.js", () => ({
  prepareOpenClawStateDatabaseSchema: mocks.fullRepair,
}));
// mock-isolation: activation owns the outcome; Doctor and state are exercised natively.
vi.mock("../run-main-service-installation.js", () => ({
  readOwnGatewayServiceCommand: async () => ({ programArguments: ["openclaw"] }),
}));

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
const activate = () =>
  prepareSystemdGatewayActivation({ runtime, beforeStatePreparation: async () => true });
const contention = () =>
  new DoctorMaintenanceRefusalError(
    "Doctor could not enter maintenance.",
    { kind: "deferred", reason: "coordinator-contention" },
    { cause: new GatewayStateOwnerContentionError("/synthetic/openclaw.sqlite") },
  );
const owner = (run = vi.fn(async (operation: () => Promise<boolean>) => operation())) => ({
  run,
  release: vi.fn(async () => {}),
});

describe("prepareSystemdGatewayActivation", () => {
  beforeEach(() => {
    clock.nowMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock.nowMs);
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "openclaw");
    vi.stubEnv("OPENCLAW_SERVICE_KIND", "gateway");
    mocks.begin.mockReset();
    mocks.preflight.mockReset();
    mocks.fullRepair.mockReset().mockResolvedValue({ changes: [], warnings: [] });
    mocks.preflight.mockResolvedValue({
      indeterminate: [],
      pendingMigrations: [{ path: "/synthetic/agent.sqlite" }],
    });
  });

  afterEach(restoreMocksAndEnvs);

  it("migrates healthy stores past a corrupt agent but still stops on other refusals", async () => {
    const corrupt = classifyAgentDatabaseFailure(
      "beta",
      "/synthetic/beta/openclaw-agent.sqlite",
      Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
    ) as AgentDatabaseAdmissionError;
    const pending = createAgentDatabaseInspectionRefusal({
      agentId: "gamma",
      paths: ["/synthetic/gamma/openclaw-agent.sqlite"],
      reason: "gamma inspection timed out",
    });
    const acquired = owner();
    mocks.begin.mockResolvedValue(acquired);
    const healthy = { agentId: "main", path: "/synthetic/main/openclaw-agent.sqlite" };
    mocks.preflight.mockResolvedValue({
      indeterminate: [],
      agentRefusals: [corrupt.refusal],
      pendingMigrations: [{ path: healthy.path }],
      agentDatabaseMigrationDiscovery: { discovery: { schemaTargets: [healthy] } },
    });

    await expect(activate()).resolves.toBe(false);
    expect(acquired.run).toHaveBeenCalledOnce();
    expect(mocks.migrate).toHaveBeenCalledWith(
      expect.objectContaining({
        databasePaths: [healthy.path],
        agentDatabaseTargets: [healthy],
        pendingDatabasePaths: [healthy.path],
      }),
    );

    mocks.preflight.mockResolvedValue({
      indeterminate: [],
      agentRefusals: [corrupt.refusal, pending],
      pendingMigrations: [{ path: "/synthetic/main/openclaw-agent.sqlite" }],
    });
    const failure = await activate().catch((error: unknown) => error);
    expect(findStartupMaintenanceRequiredError(failure)?.message).toContain(
      "gamma inspection timed out",
    );
    expect(findStartupMaintenanceRequiredError(failure)?.message).not.toContain("beta");
  });

  it("leaves a newer database schema to ordinary startup admission", async () => {
    const newer = new OpenClawDatabaseSchemaPreflightError(
      [
        {
          kind: "agent",
          agentId: "main",
          path: "/synthetic/main/openclaw-agent.sqlite",
          foundVersion: 49,
          supportedVersion: 48,
        },
      ],
      { operation: "doctor" },
    );
    mocks.preflight.mockRejectedValue(newer);

    await expect(activate()).resolves.toBe(false);
    expect(mocks.begin).not.toHaveBeenCalled();

    // Maintenance for older stores still refuses a newer store under custody.
    mocks.preflight
      .mockResolvedValueOnce({ indeterminate: [], pendingMigrations: [{ path: "/synthetic/a" }] })
      .mockRejectedValueOnce(newer);
    const acquired = owner();
    mocks.begin.mockResolvedValue(acquired);
    const failure = await activate().catch((error: unknown) => error);
    expect(acquired.release).toHaveBeenCalledOnce();
    expect(findStartupMaintenanceRequiredError(failure)?.message).toContain("uses schema 49");
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(78);
  });

  it("waits for a transient state holder, then enters maintenance", async () => {
    const acquired = owner();
    mocks.begin.mockRejectedValueOnce(contention()).mockResolvedValueOnce(acquired);

    await expect(activate()).resolves.toBe(true);

    expect(mocks.begin).toHaveBeenCalledTimes(2);
    expect(mocks.begin).toHaveBeenCalledWith(expect.objectContaining({ waitForMaintenance: true }));
    expect(acquired.run).toHaveBeenCalledOnce();
    expect(acquired.release).toHaveBeenCalledOnce();
  });

  it("leaves persistent contention retryable instead of parking the unit", async () => {
    mocks.begin.mockImplementation(async () => {
      throw contention();
    });

    const failure = await activate().catch((error: unknown) => error);

    expect(clock.nowMs).toBeGreaterThanOrEqual(5 * 60_000);
    expect(findStartupMaintenanceRequiredError(failure)).toBeUndefined();
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(1);
  });

  it("does not repeat repair in-process when a reader blocks the migration", async () => {
    const acquired = owner(
      vi.fn(async () => {
        throw new Error("Failed migrating shared state database schema", {
          cause: Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
        });
      }),
    );
    mocks.begin.mockResolvedValue(acquired);

    const failure = await activate().catch((error: unknown) => error);

    expect(mocks.begin).toHaveBeenCalledOnce();
    expect(acquired.release).toHaveBeenCalledOnce();
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(1);
  });

  it("treats a full repair blocked by a reader as retryable", async () => {
    mocks.fullRepair.mockResolvedValue({
      changes: [],
      warnings: ["Failed migrating shared state database schema"],
      failure: Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
    });
    const release = vi.fn(async () => {});
    mocks.begin.mockResolvedValue({
      run: async (operation: () => Promise<void>) => await operation(),
      release,
    });

    const failure = await activate().catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "SQLITE_BUSY" });
    expect(release).toHaveBeenCalledOnce();
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(1);
  });

  it("withholds store readiness when maintenance reported an unsettled result", async () => {
    mocks.fullRepair.mockResolvedValue({
      changes: [],
      warnings: ["Synthetic repair warning"],
      failure: new Error("Synthetic schema repair deferred"),
    });
    const acquired = owner();
    mocks.begin.mockResolvedValue(acquired);

    await expect(activate()).resolves.toBe(false);
    expect(acquired.release).toHaveBeenCalledOnce();
    expect(runtime.error).toHaveBeenCalledWith("Synthetic repair warning");
  });

  it.each([
    ["a failed repair", new Error("synthetic migration failure")],
    [
      "contention behind data at risk",
      new DoctorMaintenanceRefusalError(
        "Doctor could not enter maintenance.",
        { kind: "data-at-risk", reason: "gateway-state-unverified" },
        { cause: new GatewayStateOwnerContentionError("/synthetic/openclaw.sqlite") },
      ),
    ],
  ])("parks the unit after %s", async (_name, error) => {
    mocks.begin.mockRejectedValue(error);

    const failure = await activate().catch((caught: unknown) => caught);

    expect(mocks.begin).toHaveBeenCalledOnce();
    expect(findStartupMaintenanceRequiredError(failure)?.kind).toBe("state-migrations");
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(78);
  });
});
