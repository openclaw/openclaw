import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  recordUpdateRunPhase,
} from "./update-run-ledger.js";
import { UPDATE_OWED_STEP_HISTORY } from "./update-run-owed-step.js";
import {
  readPluginWarnings,
  reconcileBootPlugins,
  reportPluginsNotLoaded,
} from "./update-run-plugin-warning.js";
import { updateRunWarningMessages } from "./update-run-step.js";
import { recordUpdateRunStepAsync } from "./update-run-write.async.js";

const tempDirs = createTempDirTracker();
const warning = (id: string) =>
  `Plugin ${id} did not load after the update. Run \`openclaw plugins doctor\` to see why.`;
const maintenance = { step: "plugins", status: "completed" } as const;

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-plugin-warning-"));
  openOpenClawStateDatabase({ env: process.env });
});
afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

function record(outcome: Parameters<typeof finishUpdateRun>[1]): string {
  const { runId } = createUpdateRun({ trigger: "cli" });
  finishUpdateRun(runId, outcome);
  return runId;
}

function alreadyCurrent(): void {
  const { runId } = createUpdateRun({ trigger: "cli" });
  recordUpdateRunPhase(runId, "staging");
  finishUpdateRun(runId, { status: "skipped", reason: "already-current" });
}

const succeeded = () => record({ status: "succeeded", after: { version: VERSION } });
const warningsOf = (runId: string) => updateRunWarningMessages(getUpdateRun(runId)!.steps);

it.each([
  {
    name: "already-current update",
    attempt: alreadyCurrent,
    expected: ["alpha"],
  },
  { name: "failed update", attempt: () => record({ status: "failed" }), expected: ["alpha"] },
  {
    name: "standalone repair",
    attempt: async () => {
      const { runId } = createUpdateRun({ trigger: "cli" });
      await recordUpdateRunStepAsync(runId, { step: "repairing", status: "completed" });
      finishUpdateRun(runId, { status: "succeeded", after: { version: VERSION } });
    },
    expected: ["alpha"],
  },
  { name: "successful update", attempt: succeeded, expected: [] },
  {
    name: "dry run",
    attempt: () => record({ status: "skipped", reason: "dry-run" }),
    expected: ["alpha"],
  },
])("carries plugin warnings past a newer $name", async ({ attempt, expected }) => {
  await reportPluginsNotLoaded(["alpha"], succeeded());
  await attempt();

  expect(await readPluginWarnings()).toEqual(expected.map(warning));
});

it("finds the serving update behind more dry runs than the history window", async () => {
  const serving = succeeded();
  await reportPluginsNotLoaded(["alpha", "beta"], serving);
  alreadyCurrent();
  for (let index = 0; index <= UPDATE_OWED_STEP_HISTORY; index++) {
    record({ status: "skipped", reason: "dry-run" });
  }

  expect(await readPluginWarnings()).toEqual(["alpha", "beta"].map(warning));
  await reconcileBootPlugins(["beta"], maintenance);
  expect(warningsOf(serving)).toEqual([warning("beta")]);
});

it("finds the serving update behind a newer update to another build", async () => {
  const serving = succeeded();
  await reportPluginsNotLoaded(["alpha", "beta"], serving);
  const other = record({ status: "succeeded", after: { version: VERSION, buildId: "other" } });
  await reportPluginsNotLoaded(["gamma"], other);

  expect(await readPluginWarnings()).toEqual(["alpha", "beta"].map(warning));
  await reconcileBootPlugins(["beta"], maintenance);
  expect(warningsOf(serving)).toEqual([warning("beta")]);
  expect(warningsOf(other)).toEqual([warning("gamma")]);
});

it("matches warnings to the observed Gateway release", async () => {
  const serving = record({ status: "succeeded", after: { version: "0.0.1", buildId: "gateway" } });
  await reportPluginsNotLoaded(["alpha"], serving);
  alreadyCurrent();

  expect(await readPluginWarnings()).toEqual([]);
  expect(await readPluginWarnings({ version: "0.0.1", buildId: "other" })).toEqual([]);
  expect(await readPluginWarnings({ version: "0.0.1", buildId: "gateway" })).toEqual([
    warning("alpha"),
  ]);
});

it("keeps very long plugin ids distinct, with the command and later clearing intact", async () => {
  const ids = ["a", "b"].map((end) => "x".repeat(2_000) + end);
  const serving = succeeded();
  await reportPluginsNotLoaded(ids, serving);

  const warnings = warningsOf(serving);
  expect(warnings).toHaveLength(2);
  for (const message of warnings) {
    expect(message).toMatch(
      /^Plugin x{200}… \([0-9a-f]{12}\) did not load .*plugins doctor` to see why\.$/u,
    );
  }
  await reconcileBootPlugins([ids[1]!], maintenance);
  expect(warningsOf(serving)).toEqual([warnings[1]]);
  await reconcileBootPlugins([], maintenance);
  expect(warningsOf(serving)).toEqual([]);
});
