import "./doctor-maintenance.settlement.test-support.js";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { registerMaintenanceCommands } from "../cli/program/register.maintenance.js";
import { resolveGatewayService } from "../daemon/service.js";
import { ExitError } from "../runtime.js";
import { beginDoctorMaintenance } from "./doctor-maintenance.js";
import { doctorCommand } from "./doctor.js";

const runtime = vi.hoisted(() => ({ log: vi.fn(), error: vi.fn(), exit: vi.fn() }));
vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: runtime,
}));
vi.mock("./doctor.js", () => ({ doctorCommand: vi.fn() }));

const settlement = await import("./doctor-maintenance.settlement.test-support.js");
const { begin, boundary } = settlement;

it.each([
  { outcome: "starting", phase: "waiting for Gateway listener", elapsedMs: 60_000, code: 0 },
  {
    outcome: "failed",
    phase: "waiting for Gateway health and identity",
    elapsedMs: 60_000,
    code: 0,
  },
  { outcome: "starting", phase: "initializing plugins", elapsedMs: 60_000, code: 0 },
  { outcome: "failed", phase: "waiting for managed service", elapsedMs: 60_000, code: 1 },
] as const)("doctor --fix exits $code for $phase", async ({ outcome, phase, elapsedMs, code }) => {
  boundary.health.mockResolvedValue({
    outcome,
    healthy: false,
    staleGatewayPids: [],
    runtime:
      code === 0
        ? { status: "running", pid: 4242 }
        : { status: "stopped", state: "failed", lastExitStatus: 1 },
    portUsage: { port: 18789, status: "free", listeners: [], hints: [] },
    waitOutcome:
      outcome === "starting" ? "still-starting" : code === 0 ? "timeout" : "stopped-free",
    elapsedMs,
    startupPhase: phase,
  });
  runtime.error.mockClear();
  runtime.exit.mockImplementation((exitCode) => {
    throw new ExitError(exitCode);
  });
  const maintenance = await begin();
  // Run restoration through the real CLI exit boundary without unrelated repair scans.
  vi.mocked(doctorCommand).mockImplementation(async () => maintenance!.finish({}));
  const program = new Command();
  registerMaintenanceCommands(program);
  await expect(
    program.parseAsync(["doctor", "--fix", "--non-interactive"], { from: "user" }),
  ).rejects.toMatchObject({ code });

  if (code === 0) {
    const warning = maintenance!.warnings.join("\n");
    expect(warning).toContain(
      "Gateway started after Doctor maintenance, but readiness was not verified",
    );
    expect(warning).toContain(phase);
    expect(warning).toContain("openclaw gateway status --deep");
    expect(warning).toContain("openclaw gateway diagnostics export");
    expect(maintenance!.failureFacts).toEqual([]);
    expect(boundary.log).toHaveBeenCalledWith(warning);
    expect(runtime.error).not.toHaveBeenCalled();
  } else {
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("Doctor gateway-restoration failed"),
    );
    expect(maintenance!.warnings).toEqual([
      expect.stringMatching(
        /repair children have exited.*openclaw doctor --fix.*After repair succeeds.*openclaw gateway status --deep.*openclaw gateway start/s,
      ),
    ]);
  }
  expect(boundary.log).not.toHaveBeenCalledWith(
    "Gateway restarted and verified after Doctor maintenance.",
  );
  // A stop duration is reported only for a verified restart.
  expect(boundary.log).not.toHaveBeenCalledWith(expect.stringMatching(/^The Gateway was stopped/u));
  expect(boundary.restart).toHaveBeenCalledOnce();
});

it("preserves an explicitly stopped service after accepted interactive maintenance", async () => {
  boundary.stop.mockImplementation(async () => ({ ...settlement.stopped, stopped: false }));
  boundary.read.mockResolvedValue({
    ...(await boundary.read(resolveGatewayService())),
    loadState: { status: "not-loaded" },
  });
  const maintenance = await beginDoctorMaintenance({
    root: settlement.root,
    options: {},
    interactiveRepair: true,
    runtime: { log: boundary.log, error: () => {}, exit: () => {} },
  });
  await expect(maintenance!.finish({}, async (cfg) => cfg)).resolves.toBeUndefined();
  expect(boundary.restart).not.toHaveBeenCalled();
  expect(boundary.health).not.toHaveBeenCalled();
  expect(boundary.repair).not.toHaveBeenCalled();
  expect(boundary.resume).toHaveBeenCalledOnce();
});

it.each(["Gateway startup", "foreign maintenance"] as const)(
  "verifies a Gateway activated by service repair while %s owns SQLite",
  async (owner) => {
    boundary.stop.mockResolvedValue({ ...settlement.stopped, stopped: false });
    const state = await boundary.read(resolveGatewayService());
    boundary.read.mockResolvedValue({ ...state, loadState: { status: "not-loaded" } });
    boundary.repair.mockImplementation(async () => {
      expect(boundary.release).toHaveBeenCalled();
      boundary.read.mockResolvedValue({
        ...state,
        running: true,
        runtime: { status: "running" },
      });
      boundary.admission.mockImplementation(() => {
        throw new Error("SQLite is held by " + owner);
      });
      return {};
    });
    boundary.health.mockImplementation(async () => {
      if (owner === "Gateway startup") {
        boundary.admission.mockReturnValue({ kind: "recovery", runs: [] });
      }
      return { outcome: "ready", healthy: true };
    });
    const maintenance = await begin();
    const finish = maintenance!.finish({}, async (config) => config);
    if (owner === "Gateway startup") {
      await expect(finish).resolves.toBeUndefined();
    } else {
      await expect(finish).rejects.toThrow("SQLite is held by foreign maintenance");
    }
    expect(boundary.health).toHaveBeenCalledOnce();
    expect(boundary.restart).not.toHaveBeenCalled();
  },
);
