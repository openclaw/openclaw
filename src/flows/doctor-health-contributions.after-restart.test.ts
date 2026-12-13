import { assert, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { CORE_HEALTH_CHECKS } from "./doctor-core-checks.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contribution-types.js";
import {
  createDoctorHealthContribution,
  renderStructuredHealthFindings,
} from "./doctor-health-contribution.js";
import { runDoctorAfterRestartContributions } from "./doctor-health-contributions.js";
import {
  createDoctorHealthFlowContext,
  createDoctorPrompterFixture,
  resolveDoctorHealthContributions,
  runDoctorHealthContributionList,
} from "./doctor-health-contributions.test-support.js";

// Under Doctor's own stop, contributions placed after the restart are held back while the
// stopped pass runs, then run in their original order with the same failure reporting.

function recordingList(calls: string[]) {
  const writer = (id: string, effect?: (ctx: DoctorHealthFlowContext) => void) =>
    createDoctorHealthContribution(`doctor:${id}`, id, async (ctx) => {
      calls.push(id);
      effect?.(ctx);
    });
  const diagnostic = (id: string, run?: () => Promise<void>) =>
    createDoctorHealthContribution(`doctor:${id}`, id, {
      pending: "diagnostic-only",
      placement: "after-restart",
      run:
        run ??
        (async (ctx) => {
          calls.push(id);
          renderStructuredHealthFindings(ctx, [
            { checkId: `core/doctor/${id}`, severity: "warning", message: `${id} finding` },
          ]);
        }),
    });
  return { writer, diagnostic };
}

function stoppedContext(): DoctorHealthFlowContext {
  return createDoctorHealthFlowContext({
    env: {},
    // Without repair options a refusal reports no legacy state, so no store is read here.
    options: { nonInteractive: true },
    prompter: createDoctorPrompterFixture(true),
    gatewayMaintenanceActive: true,
    afterRestartContributions: [],
  });
}

it("holds placed diagnostics during the stopped pass and runs them afterwards in order", async () => {
  const calls: string[] = [];
  const { writer, diagnostic } = recordingList(calls);
  const ctx = stoppedContext();

  await runDoctorHealthContributionList(ctx, [
    diagnostic("first-diagnostic"),
    writer("repair"),
    diagnostic("second-diagnostic"),
  ]);
  expect(calls).toEqual(["repair"]);
  expect(ctx.healthFindings ?? []).toEqual([]);

  await runDoctorAfterRestartContributions(ctx);
  expect(calls).toEqual(["repair", "first-diagnostic", "second-diagnostic"]);
  expect(ctx.healthFindings?.map((finding) => finding.message)).toEqual([
    "first-diagnostic finding",
    "second-diagnostic finding",
  ]);
  expect(ctx.afterRestartContributions).toBeUndefined();

  await runDoctorAfterRestartContributions(ctx);
  expect(calls).toHaveLength(3);
});

it("runs placed diagnostics in place without Doctor's own stop", async () => {
  const calls: string[] = [];
  const { writer, diagnostic } = recordingList(calls);
  const ctx = createDoctorHealthFlowContext({ env: {} });

  await runDoctorHealthContributionList(ctx, [diagnostic("diagnostic"), writer("repair")]);

  expect(calls).toEqual(["diagnostic", "repair"]);
});

it.each(["Database engines", "Provider catalog projection"])(
  "prints progress only for work still running after restart (slow: %s)",
  async (slow) => {
    const ctx = createDoctorHealthFlowContext({ env: {} });
    const engine = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<void>();
    const collecting = Promise.withResolvers<void>();
    const selected = resolveDoctorHealthContributions().filter((entry) =>
      ["doctor:database-engine", "doctor:provider-catalog-projection"].includes(entry.id),
    );
    const [scan, projection] = selected;
    assert(scan && projection);
    using scanRun = vi.spyOn(scan, "run").mockImplementation(() => engine.promise);
    using catalogDetect = vi
      .spyOn(
        CORE_HEALTH_CHECKS.find((check) => check.id === projection.healthCheckIds[0])!,
        "detect",
      )
      .mockImplementation(async () => {
        collecting.resolve();
        await catalog.promise;
        return [];
      });
    ctx.afterRestartContributions = selected;
    using stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers();
    const running = runDoctorAfterRestartContributions(ctx);
    const lines = () => stderr.mock.calls.map(([chunk]) => String(chunk).trimEnd());
    const starts = ["Doctor: Database engines", "Doctor: Provider catalog projection"];
    const expected = [...starts, `Doctor: ${slow} (10s elapsed)`];
    try {
      await collecting.promise;
      expect.soft(lines()).toEqual(starts);
      (slow === "Database engines" ? catalog : engine).resolve();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lines()).toEqual(expected);
    } finally {
      engine.resolve();
      catalog.resolve();
      await running;
      vi.useRealTimers();
    }
    expect(scanRun).toHaveBeenCalledOnce();
    expect(catalogDetect).toHaveBeenCalledOnce();
    expect(lines()).toEqual(expected); // Publishing a prepared report is not a second check.
  },
);

it.each([false, true])(
  "joins the physical scan and reports projections in order (cancel=%s)",
  async (cancel) => {
    const ctx = stoppedContext();
    const work = new AsyncWorkScope();
    const reason = new DOMException("Doctor cancelled", "AbortError");
    const database = Promise.withResolvers<void>();
    const selected = resolveDoctorHealthContributions().filter((entry) =>
      [
        "doctor:database-engine",
        "doctor:provider-catalog-projection",
        "doctor:runtime-tool-schemas",
      ].includes(entry.id),
    );
    const [engine, catalog, tools] = selected;
    assert(engine && catalog && tools, "expected the three registered diagnostics");
    using scan = vi.spyOn(engine, "run").mockImplementation(async () => {
      await database.promise;
      renderStructuredHealthFindings(ctx, [
        { checkId: engine.id, message: "database", severity: "warning" },
      ]);
    });
    using project = vi
      .spyOn(
        CORE_HEALTH_CHECKS.find((check) => check.id === catalog.healthCheckIds[0])!,
        "detect",
      )
      .mockImplementation(async () => {
        if (cancel) {
          work.beginClose(reason);
        }
        throw new Error("bad catalog");
      });
    using schemas = vi
      .spyOn(
        CORE_HEALTH_CHECKS.find((check) => check.id === tools.healthCheckIds[0])!,
        "detect",
      )
      .mockResolvedValue([{ checkId: tools.id, message: "tools", severity: "warning" }]);
    await runDoctorHealthContributionList(ctx, selected);
    expect(project).not.toHaveBeenCalled();
    const run = work.track(() => runDoctorAfterRestartContributions(ctx));
    try {
      await vi.waitFor(() => expect(cancel ? project : schemas).toHaveBeenCalledOnce());
      expect(ctx.healthFindings ?? []).toEqual([]);
    } finally {
      database.resolve();
      if (cancel) {
        await expect(run).rejects.toBe(reason);
      } else {
        await run;
      }
    }
    expect(scan).toHaveBeenCalledOnce();
    if (cancel) {
      expect(schemas).not.toHaveBeenCalled();
      return;
    }
    expect(project).toHaveBeenCalledOnce();
    expect(ctx.healthFindings?.map((finding) => finding.message)).toEqual([
      "database",
      "Doctor could not complete Provider catalog projection: bad catalog",
      "tools",
    ]);
    expect(ctx.healthOk).toBe(false);
  },
);

it("defers only the diagnostics a refused pass reached, and runs them without refusal handling", async () => {
  const calls: string[] = [];
  const { writer, diagnostic } = recordingList(calls);
  const ctx = stoppedContext();

  await runDoctorHealthContributionList(ctx, [
    diagnostic("before-refusal"),
    writer("refusing-write", (current) => {
      current.configWriteRefusal = "validation";
    }),
    diagnostic("after-refusal"),
    writer("later-repair"),
  ]);
  expect(calls).toEqual(["refusing-write"]);
  expect(ctx.afterRestartContributions?.map(({ id }) => id)).toEqual(["doctor:before-refusal"]);

  await runDoctorAfterRestartContributions(ctx);
  expect(calls).toEqual(["refusing-write", "before-refusal"]);
});

it("reports a placed diagnostic that throws as it would inside the stop", async () => {
  const calls: string[] = [];
  const { diagnostic } = recordingList(calls);
  const ctx = stoppedContext();

  await runDoctorHealthContributionList(ctx, [
    diagnostic("broken", async () => {
      throw new Error("inspection exploded");
    }),
    diagnostic("healthy"),
  ]);
  await runDoctorAfterRestartContributions(ctx);

  expect(calls).toEqual(["healthy"]);
  expect(ctx.healthFindings?.map(({ checkId, message }) => ({ checkId, message }))).toEqual([
    {
      checkId: "doctor:broken",
      message: "Doctor could not complete broken: inspection exploded",
    },
    { checkId: "core/doctor/healthy", message: "healthy finding" },
  ]);
  expect(ctx.updateWarnings).toEqual(["doctor:broken run failed: inspection exploded"]);
});
