import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as ledger from "../../infra/update-run-ledger.js";
import { formatUpdateOwedWarning } from "../../infra/update-run-owed-step.js";
import { updateRunStepsFromResultStep } from "../../infra/update-run-step.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import * as state from "../../state/openclaw-state-db.js";
import { withEnv } from "../../test-utils/env.js";
import {
  recordOwedUpdateStep,
  settleOwedStepsAfterFinalization,
  warnOwedUpdateStep,
} from "./update-command-owed.js";
import {
  createOwedPluginStepWarning,
  createPostCorePluginUpdateResult,
} from "./update-command-plugins-internals.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.useRealTimers();
  await state.closeOpenClawStateDatabaseAsync();
  state.closeOpenClawStateDatabaseForTest();
});

it("keeps the live repair profile out of history when the owed write fails", () => {
  const options = {
    env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-update-owed-") },
    redactPaths: ["/a", "/b"],
  };
  const { runId } = ledger.createUpdateRun({ trigger: "cli" }, options);
  using writer = new DatabaseSync(state.openOpenClawStateDatabase(options).path);
  writer.exec("BEGIN IMMEDIATE");
  const step = { id: "shell-completion" as const, reason: "read-only /a /b ".padEnd(915, "x") };
  const recorded = recordOwedUpdateStep({ runId, ...options, busyTimeoutMs: 1 }, step);
  writer.exec("ROLLBACK");
  expect(recorded).toBe(false);
  const steps: UpdateStepResult[] = [];
  withEnv({ OPENCLAW_PROFILE: "work" }, () => warnOwedUpdateStep({ steps }, step, recorded));
  expect(steps[0]?.advisory?.message).toContain(step.reason);
  expect(steps[0]?.advisory?.message).toContain("openclaw --profile work update repair");
  for (const row of steps.flatMap(updateRunStepsFromResultStep)) {
    ledger.recordUpdateRunStep(runId, row, options);
  }
  ledger.finishUpdateRun(runId, { status: "succeeded" }, options);
  const saved = ledger.getUpdateRun(runId, options);
  expect(saved?.status).toBe("succeeded");
  const warning = saved?.steps.find((row) => row.step === "warning:shell-completion");
  expect(warning?.detail).toContain("read-only [path] [path]");
  expect(warning?.detail).toContain("`openclaw update`; run `openclaw update repair`");
  expect(warning?.detail).not.toContain("--profile");
  for (const profile of ["other", "default"]) {
    const rendered = formatUpdateOwedWarning(warning?.detail ?? "", { OPENCLAW_PROFILE: profile });
    const cli = `openclaw --profile ${profile}`;
    expect(rendered).toContain(`\`${cli} update\`; run \`${cli} update repair\` to retry it now.`);
  }
});

it("leaves a step owed by the earlier update when the update that took it over fails", () => {
  const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-update-owed-") } };
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  const earlier = ledger.createUpdateRun({ trigger: "cli" }, options).runId;
  ledger.finishUpdateRun(earlier, { status: "succeeded" }, options);
  ledger.recordUpdateRunOwedStep(earlier, "service-definition", "install failed", options);
  vi.advanceTimersByTime(1_000);
  const later = ledger.createUpdateRun({ trigger: "cli" }, options).runId;
  const again = { id: "service-definition" as const, reason: "install failed again" };

  expect(recordOwedUpdateStep({ runId: later, ...options }, again)).toBe(true);
  expect(ledger.readOwedUpdateSteps(options)).toEqual([{ ...again, runId: later }]);

  ledger.finishUpdateRun(later, { status: "failed" }, options);

  expect(ledger.readOwedUpdateSteps(options)).toEqual([
    { id: "service-definition", runId: earlier, reason: "install failed" },
  ]);
});

it.each([
  { phase: "kept its result", status: "warning", owes: true },
  { phase: "failed", status: "error", owes: false },
] as const)(
  "repair owes a plugin step only when its plugin phase $phase",
  async ({ status, owes }) => {
    const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-update-owed-") } };
    const run = { runId: ledger.createUpdateRun({ trigger: "cli" }, options).runId, ...options };
    const step = { id: "post-plugin-doctor" as const, reason: "state database is locked" };
    const plugins = createPostCorePluginUpdateResult({
      status,
      warnings: [createOwedPluginStepWarning(step.id, new Error(step.reason))],
    });

    const reported = await settleOwedStepsAfterFinalization(run, {
      root: "/unused",
      plugins,
      timeoutMs: 1_000,
    });

    expect(reported).toEqual(owes ? [step] : []);
    expect(ledger.readOwedUpdateSteps(options)).toEqual(
      owes ? [{ ...step, runId: run.runId }] : [],
    );
  },
);

it.each([
  { phase: "converged", warnings: [], owed: false },
  {
    phase: "was deferred by a config conflict",
    warnings: [{ reason: "plugin-config-conflict", message: "config changed", guidance: [] }],
    owed: true,
  },
])(
  "an earlier update's plugin convergence stays owed=$owed when repair's plugin phase $phase",
  async ({ warnings, owed }) => {
    const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-update-owed-") } };
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const earlier = ledger.createUpdateRun({ trigger: "cli" }, options).runId;
    ledger.finishUpdateRun(earlier, { status: "succeeded" }, options);
    const step = { id: "plugin-convergence" as const, reason: "plugin registry exploded" };
    ledger.recordUpdateRunOwedStep(earlier, step.id, step.reason, options);
    vi.advanceTimersByTime(1_000);
    const run = { runId: ledger.createUpdateRun({ trigger: "cli" }, options).runId, ...options };

    const reported = await settleOwedStepsAfterFinalization(run, {
      root: "/unused",
      plugins: createPostCorePluginUpdateResult({
        status: warnings.length ? "warning" : "ok",
        warnings,
      }),
      timeoutMs: 1_000,
    });

    expect(reported).toEqual(owed ? [step] : []);
    expect(ledger.readOwedUpdateSteps(options)).toEqual(
      owed ? [{ ...step, runId: run.runId }] : [],
    );
  },
);
