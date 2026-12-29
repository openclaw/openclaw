import "./update-repair.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { note } from "../../../packages/terminal-core/src/note.js";
import { writeJsonFile } from "../../../test/helpers/temp-repo.js";
import { noteStaleUpdateRuns } from "../../commands/doctor-update-run.js";
import * as temporaryState from "../../infra/tmp-openclaw-dir.js";
import { PLUGIN_COHORT_RECOVERY_KEY_PREFIX } from "../../infra/update-plugin-cohort-schema.js";
import { readUpdateRunDriver } from "../../infra/update-run-driver.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  listUpdateRuns,
  recordUpdateRunPhase,
  recordUpdateRunStep,
} from "../../infra/update-run-ledger.js";
import { withUpdateRunRead } from "../../infra/update-run-read-admission.js";
import { isAcknowledgedAbandonedUpdateRun } from "../../infra/update-run-record.js";
import { readUpdateRecoveryAdmissionFactsAsync } from "../../infra/update-run-recovery-admission.js";
import { readPluginCohortRecoveryPairRows } from "../../infra/update-run-recovery-store.js";
import { ABANDONED_UPDATE_RUN_MS } from "../../infra/update-run-timeouts.js";
import { beginUpdatePluginCohort } from "../../plugins/update-cohort-recovery.js";
import { defaultRuntime } from "../../runtime.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withUpdateCommandExecutor } from "./update-command-executor.js";
import { assertUpdateCommandPackageFinalization } from "./update-command-recovery.js";
import { updateRepairCommand } from "./update-repair-command.js";

const { createRepairState, mocks, pluginResult } = await import("./update-repair.test-support.js");

vi.mock("../../../packages/terminal-core/src/note.js", () => ({ note: vi.fn() }));
vi.mock("../daemon-cli/restart-health-probe.js", () => ({
  resolveGatewayRestartProbeContext: async () => ({ config: {} }),
  confirmGatewayReachable: async () => ({ reachable: false }),
  waitForGatewayHttpReadiness: async () => ({ healthz: 503, readyz: 503 }),
}));
let state: OpenClawTestState;

beforeEach(async () => {
  state = await createRepairState("repair-history");
  writeJsonFile(state.path("package.json"), { version: "1.0.0" });
  const control = state.path("control");
  await fs.mkdir(control, { mode: 0o700 });
  vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(control);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await state.cleanup();
});

function seedHistory(ageMs: number, reason = "abandoned") {
  using _ = vi.spyOn(Date, "now").mockReturnValue(Date.now() - ageMs);
  const run = createUpdateRun({ trigger: "cli", before: { version: "2026.9.2" } });
  recordUpdateRunStep(run.runId, {
    step: "preflight",
    status: "failed",
    detail: "Original failure",
  });
  return finishUpdateRun(run.runId, { status: "failed", reason });
}
const seedPair = () => [seedHistory(4 * ABANDONED_UPDATE_RUN_MS), seedHistory(60_000)] as const;
async function seedForeignCohort() {
  using _ = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 2 * ABANDONED_UPDATE_RUN_MS);
  const { runId } = createUpdateRun({ trigger: "cli" });
  const run = recordUpdateRunPhase(runId, "verifying");
  const runtime = { root: state.root, nodePath: process.execPath, buildId: null };
  const pair = await withUpdateCommandExecutor(runId, async (executor) => {
    const fence = await executor.enter(state.root);
    return await beginUpdatePluginCohort({
      runId,
      installKey: state.root,
      from: { ...runtime, version: "1.0.0" },
      to: { ...runtime, version: "2.0.0" },
      env: state.env,
      fence,
    });
  });
  const readRows = () =>
    withUpdateRunRead(({ db }) => readPluginCohortRecoveryPairRows(db, pair.cohort), {
      env: state.env,
    });
  return { run, rows: readRows(), readRows };
}
function finalizeNextUpdate() {
  return assertUpdateCommandPackageFinalization({
    opts: { run: { runId: "next-update", env: state.env } },
    result: { status: "ok", mode: "npm", root: state.root, steps: [], durationMs: 0 },
  });
}
function jsonResult() {
  return vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0];
}
async function repair() {
  await updateRepairCommand({ json: true, yes: true, timeout: "15", deferCompletionCache: true });
}
async function abandonedWarnings() {
  const notes = vi.mocked(note);
  notes.mockClear();
  await noteStaleUpdateRuns({ migrateState: false });
  return notes.mock.calls.flatMap(([message]) =>
    typeof message === "string" && message.includes("remains abandoned") ? [message] : [],
  );
}

it("acknowledges captured history behind 99 newer successful updates", async () => {
  const outside = seedHistory(10 * ABANDONED_UPDATE_RUN_MS);
  const previous = seedHistory(9 * ABANDONED_UPDATE_RUN_MS);
  for (let index = 0; index < 99; index++) {
    finishUpdateRun(createUpdateRun({ trigger: "cli" }).runId, { status: "succeeded" });
  }
  expect(listUpdateRuns({ limit: 100 }).at(-1)?.runId).toBe(previous.runId);
  expect(await abandonedWarnings()).toEqual([expect.stringContaining(previous.runId)]);
  await repair();
  expect(mocks.doctor).toHaveBeenCalledOnce();
  expect(mocks.plugins).toHaveBeenCalledOnce();
  const repaired = getUpdateRun(previous.runId)!;
  expect(isAcknowledgedAbandonedUpdateRun(repaired)).toBe(true);
  expect(repaired).toMatchObject({
    ...previous,
    updatedAtMs: expect.any(Number),
    steps: expect.arrayContaining(previous.steps),
  });
  expect(jsonResult()).toMatchObject({ status: "ok", reconciledRuns: [previous.runId] });
  expect(getUpdateRun(outside.runId)).toEqual(outside);
  expect(await abandonedWarnings()).toEqual([]);
  await repair();
  expect(getUpdateRun(previous.runId)).toEqual(repaired);
  expect(mocks.doctor).toHaveBeenCalledTimes(2);
});

it.each(["ok", "warning"] as const)(
  "acknowledges foreign reserved history only after %s convergence, excluding a newly admitted row",
  async (status) => {
    const [old, recent] = seedPair();
    const unrelated = seedHistory(30_000, "doctor-failed");
    const foreign = await seedForeignCohort();
    await expect(finalizeNextUpdate()).rejects.toThrow(
      "has unfinished recovery. Run openclaw update repair",
    );
    let admitted: ReturnType<typeof seedHistory> | undefined;
    mocks.plugins.mockImplementationOnce(async () => {
      expect(getUpdateRun(old.runId)).toEqual(old);
      expect(getUpdateRun(recent.runId)).toEqual(recent);
      expect(getUpdateRun(foreign.run.runId)).toEqual(foreign.run);
      admitted = seedHistory(0);
      return { ...pluginResult, status };
    });
    await repair();
    for (const run of [old, recent]) {
      expect(isAcknowledgedAbandonedUpdateRun(getUpdateRun(run.runId)!)).toBe(true);
    }
    expect(getUpdateRun(foreign.run.runId)).toMatchObject({
      status: "failed",
      reason: "abandoned",
    });
    expect(isAcknowledgedAbandonedUpdateRun(getUpdateRun(foreign.run.runId)!)).toBe(true);
    expect(foreign.readRows()).toEqual(foreign.rows);
    await expect(finalizeNextUpdate()).resolves.toBeUndefined();
    const facts = await readUpdateRecoveryAdmissionFactsAsync({ env: state.env });
    expect(facts?.recoveries.map(({ record }) => record.runId)).toEqual([foreign.run.runId]);
    expect(mocks.doctor).toHaveBeenCalledOnce();
    expect(mocks.plugins).toHaveBeenCalledOnce();
    expect(getUpdateRun(unrelated.runId)).toEqual(unrelated);
    expect(getUpdateRun(admitted!.runId)).toEqual(admitted);
    expect(jsonResult()).toMatchObject({
      status,
      coreUpdate: "completed",
      reconciledRuns: [foreign.run.runId, recent.runId, old.runId],
    });
    expect(await abandonedWarnings()).toEqual([expect.stringContaining(admitted!.runId)]);
  },
);

it.each([
  { status: "running", plugins: true, blocks: true },
  { status: "failed", plugins: true, blocks: false },
  { status: "failed", plugins: false, blocks: true },
])(
  "blocks the next update for a $status run (plugin recovery: $plugins): $blocks, even if its record is damaged",
  async ({ status, plugins, blocks }) => {
    const { run } = await seedForeignCohort();
    if (status === "failed") {
      finishUpdateRun(run.runId, { status, reason: "interrupted" });
    }
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        db.prepare("UPDATE update_runs SET origin_json = '{' WHERE run_id = ?").run(run.runId);
        if (!plugins) {
          db.prepare("DELETE FROM config_machine_state WHERE state_key = ?").run(
            PLUGIN_COHORT_RECOVERY_KEY_PREFIX + run.runId,
          );
        }
      },
      { env: state.env },
    );
    expect(() => getUpdateRun(run.runId)).toThrow();
    const next = expect(finalizeNextUpdate());
    await (blocks
      ? next.rejects.toThrow("has unfinished recovery")
      : next.resolves.toBeUndefined());
  },
);

it.each(["doctor", "convergence", "error", "retained recovery"] as const)(
  "preserves history when repair fails in %s",
  async (phase) => {
    const [old, recent] = seedPair();
    const foreign = await seedForeignCohort();
    if (phase === "retained recovery") {
      await fs.mkdir(
        path.join(path.dirname(resolveOpenClawStateSqlitePath()), ".openclaw-restore-retained"),
      );
    } else if (phase === "error") {
      mocks.plugins.mockResolvedValueOnce({ ...pluginResult, status: "error" });
    } else {
      mocks[phase].mockRejectedValueOnce(new Error("failed"));
    }
    await expect(repair()).rejects.toThrow(
      phase === "retained recovery" ? "Interrupted shared-database publication left" : undefined,
    );
    if (phase === "retained recovery") {
      expect(mocks.doctor).not.toHaveBeenCalled();
    }
    expect(getUpdateRun(old.runId)).toEqual(old);
    expect(getUpdateRun(recent.runId)).toEqual(recent);
    expect(getUpdateRun(foreign.run.runId)).toEqual(foreign.run);
    expect(foreign.readRows()).toEqual(foreign.rows);
    if (phase !== "retained recovery") {
      expect(await abandonedWarnings()).toHaveLength(2);
    }
  },
);

it("acknowledges historical rows while continuing its live owning update", async () => {
  const old = seedHistory(4 * ABANDONED_UPDATE_RUN_MS);
  const driver = readUpdateRunDriver();
  expect(driver).toBeDefined();
  const owner = createUpdateRun({ trigger: "cli", origin: { driver } });
  vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", owner.runId);

  await repair();

  expect(isAcknowledgedAbandonedUpdateRun(getUpdateRun(old.runId)!)).toBe(true);
  expect(getUpdateRun(owner.runId)?.status).toBe("running");
  expect(jsonResult()).toMatchObject({ status: "ok", reconciledRuns: [old.runId] });
  expect(await abandonedWarnings()).toEqual([]);
});

it("does not acknowledge terminal history if a captured active run remains unresolved", async () => {
  const old = seedHistory(4 * ABANDONED_UPDATE_RUN_MS);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 2 * ABANDONED_UPDATE_RUN_MS);
  const active = createUpdateRun({ trigger: "cli" });
  recordUpdateRunPhase(active.runId, "verifying");
  clock.mockRestore();
  mocks.plugins.mockImplementationOnce(async () => {
    recordUpdateRunStep(active.runId, {
      step: "build",
      status: "in_progress",
      startedAtMs: Date.now(),
    });
    return pluginResult;
  });
  await expect(repair()).rejects.toThrow("did not assume the update resumed");
  expect(getUpdateRun(old.runId)).toEqual(old);
  expect(getUpdateRun(active.runId)?.status).toBe("running");
  expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
});
