import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createCiCheckPlan, type CiCheckPlanInput } from "../../scripts/ci-check-plan.mts";
import { resolveCiExtensionLintSelection } from "../../scripts/lib/ci-extension-lint-plan.mts";
import { resolveCiTsgoGraphs } from "../../scripts/lib/tsgo-core-test-shards.mts";
import {
  createExtensionOxlintShards,
  selectExtensionOxlintStripe,
} from "../../scripts/run-oxlint-shards.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflowExpression,
  readCiWorkflow,
  readWorkflowOutputs,
  runWorkflowShellScript,
  type WorkflowStep,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const typeSelection = vi.hoisted(() => ({
  graphs: null as { name: string; config: string }[] | null,
}));
afterEach(() => {
  typeSelection.graphs = null;
});

// mock-isolation: Select type graphs deterministically without inspecting checkout changes.
vi.mock("../../scripts/run-tsgo-core-test-shards.mts", () => ({
  createChangedCiTypeCheckPlan: vi.fn(async () => ({
    mode: "changed",
    graphs: typeSelection.graphs ?? resolveCiTsgoGraphs(["core-test-agents-root", "scripts"]),
  })),
}));
vi.mock("../../scripts/lib/ci-extension-lint-plan.mts", () => ({
  resolveCiExtensionLintSelection: vi.fn(),
}));

const stripeMatrix = (count: number) => ({
  include: Array.from({ length: count }, (_, i) => ({ stripe: i + 1 })),
});
const coreGraphNames = [
  "agents-root",
  "agents-other",
  "agents-tools",
  "gateway-root",
  "gateway-server",
];
const checks = (...tasks: string[]) => ({
  include: tasks.map((task) => ({ check_name: `check-${task}`, task, runner: "unused" })),
});
function selectLint(
  mode: "affected" | "none" | "full" = "none",
  roots = mode === "affected" ? ["extensions/discord"] : [],
) {
  vi.mocked(resolveCiExtensionLintSelection).mockResolvedValue({
    mode: mode === "full" ? "full" : "selected",
    extensionRoots: roots,
    reasons: Object.fromEntries(roots.map((root) => [root, ["changed owner"]])),
    fullReasons: mode === "full" ? ["OPENCLAW_CI_EXTENSION_LINT_FULL"] : [],
  });
  return roots;
}
function planInput(overrides: Partial<CiCheckPlanInput>): CiCheckPlanInput {
  return {
    typeGraphBoundaryOwner: "check-plan",
    changedPaths: ["src/shared.ts"],
    changedCoreTestPaths: null,
    runnerProfile: "hybrid",
    checkMatrix: checks("test-types"),
    coreTypeMatrix: stripeMatrix(5),
    lintCoreMatrix: stripeMatrix(0),
    lintExtensionMatrix: stripeMatrix(0),
    ...overrides,
  };
}
const createPlan = (overrides: Partial<CiCheckPlanInput>) =>
  createCiCheckPlan(planInput(overrides));
type WorkflowContext = Parameters<typeof evaluateWorkflowExpression>[1];
const prContext = (overrides: Partial<WorkflowContext>): WorkflowContext => ({
  eventName: "pull_request",
  repository: "openclaw/openclaw",
  runAttempt: 1,
  ...overrides,
});
function runStep(
  step: WorkflowStep,
  context: WorkflowContext,
  cwd = process.cwd(),
  env = step.env,
) {
  return runWorkflowShellScript(step.run!, {
    cwd,
    env: {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(env ?? {}).map(([name, value]) => [
          name,
          typeof value === "string" && value.includes("${{")
            ? String(evaluateWorkflowExpression(value, context))
            : String(value),
        ]),
      ),
    },
  });
}

function materializePlan(runnerProfile: string, rows: number, changedBaseRef?: string) {
  const input = planInput({
    ...(changedBaseRef !== undefined ? { changedBaseRef } : {}),
    typeGraphBoundaryOwner: "",
    changedPaths: ["docs/ci.md"],
    runnerProfile,
    checkMatrix: { include: Array.from({ length: rows }, () => checks("guards").include[0]!) },
    coreTypeMatrix: stripeMatrix(0),
    lintCoreMatrix: stripeMatrix(rows ? 2 : 0),
    lintExtensionMatrix: stripeMatrix(rows ? 3 : 0),
  });
  const output = join(tempDirs.make("ci-check-plan-"), "output");
  const workflow = readCiWorkflow();
  const planner = workflow.jobs["check-plan"];
  const step = planner.steps.find((candidate: WorkflowStep) => candidate.id === "plan");
  const context = prContext({ preflightOutputs: { check_plan_input_json: JSON.stringify(input) } });
  const run = runStep(step, context, process.cwd(), {
    GITHUB_OUTPUT: output,
    OPENCLAW_CI_CHECK_PLAN_INPUT_JSON: step.env.OPENCLAW_CI_CHECK_PLAN_INPUT_JSON,
  });
  return { run, outputs: existsSync(output) ? readWorkflowOutputs(output) : {} };
}

it.each([
  ["hybrid", "affected"],
  ["hybrid", "none"],
  ["hybrid", "full"],
  ["github", "full"],
  ["github", "affected"],
  ["github", "none"],
  ["blacksmith", "affected"],
] as const)("preserves extension scope: %s / %s", async (runnerProfile, mode) => {
  const roots = selectLint(mode);
  const plan = await createPlan({
    changedBaseRef: "a".repeat(40),
    extensionLintMode: mode === "full" ? "full" : "affected",
    preserveFullChecks: true,
    typeGraphBoundaryOwner: "additional-checks",
    changedPaths: ["package.json"],
    runnerProfile,
    checkMatrix: checks("lint", "prod-types", "test-types", "guards"),
    lintCoreMatrix: stripeMatrix(runnerProfile === "hybrid" ? 2 : 5),
    lintExtensionMatrix: stripeMatrix(6),
  });
  const payloads = [
    plan.central_lint_selection_json,
    ...plan.lint_core_matrix.include.map((row) => row.lint_selection_json),
    ...plan.lint_extension_matrix.include.map((row) => row.lint_selection_json),
  ].flatMap((value) => (value ? [JSON.parse(value)] : []));
  for (const row of plan.lint_core_matrix.include) {
    const payload = row.lint_selection_json ? JSON.parse(row.lint_selection_json) : {};
    const hasExtensions = Boolean(
      payload.extensionStripes?.length || payload.fullExtensionStripes?.length,
    );
    if (runnerProfile === "github") {
      expect(row.requires_sdk_declarations).toBe(hasExtensions);
      const restores = readCiWorkflow().jobs["check-lint-hosted-core-shard"].steps.filter(
        (step: WorkflowStep) =>
          step.uses === "./.ci-harness/.github/actions/sdk-declarations" &&
          String(step.with?.mode).startsWith("restore"),
      );
      for (const sharing of ["true", "false"]) {
        const selected = restores.filter((step: WorkflowStep) =>
          evaluateWorkflowExpression(
            `\${{ ${step.if} }}`,
            prContext({
              matrix: row,
              preflightOutputs: {
                shared_sdk_declarations: sharing,
                runner_profile: runnerProfile,
                cache_mode: "read",
              },
            }),
          ),
        );
        expect(selected.map((step: WorkflowStep) => step.with?.mode)).toEqual(
          hasExtensions ? [sharing === "true" ? "restore-run" : "restore-main"] : [],
        );
      }
    } else {
      expect(row.requires_sdk_declarations === true).toBe(hasExtensions);
    }
  }
  const central = JSON.parse(plan.central_lint_selection_json);
  const centralRow = plan.check_matrix.include.find((row) => row.task === "lint");
  if (centralRow) {
    expect(centralRow.requires_sdk_declarations).toBe(runnerProfile === "blacksmith");
  }
  if (runnerProfile === "github" && mode === "full") {
    expect(plan.lint_core_matrix.include).toHaveLength(5);
    const lastCore = plan.lint_core_matrix.include.find((row) => row.stripe === 5)!;
    expect(JSON.parse(lastCore.lint_selection_json!).fullExtensionStripes).toEqual([5]);
    expect(central.fullExtensionStripes).toBeUndefined();
    expect(
      payloads.flatMap((payload) => payload.fullExtensionStripes ?? []).toSorted((a, b) => a - b),
    ).toEqual([1, 2, 3, 4, 5, 6]);
  }
  expect(central.fullGroups).toEqual(
    runnerProfile === "blacksmith" ? ["core", "scripts"] : ["scripts"],
  );
  const extensionPayloads = payloads.filter(
    (payload) => payload.extensionRoots || payload.fullExtensionStripes,
  );
  if (mode === "none") {
    expect(extensionPayloads).toEqual([]);
    expect(plan.lint_extension_matrix.include).toEqual([]);
  } else {
    expect(extensionPayloads.length).toBeGreaterThan(0);
    for (const payload of extensionPayloads) {
      expect(payload.extensionStripeCount).toBe(
        runnerProfile === "hybrid" ? 3 : runnerProfile === "github" ? 6 : 1,
      );
      expect(payload.extensionRoots).toEqual(mode === "affected" ? roots : undefined);
      expect(
        (mode === "affected" ? payload.extensionStripes : payload.fullExtensionStripes).length,
      ).toBeGreaterThan(0);
      if (mode === "affected") {
        expect(payload.fullExtensionStripes).toBeUndefined();
      }
    }
  }
});
it("retains central extension lint when no other SDK consumer is selected", async () => {
  selectLint("affected", ["extensions/cohere"]);
  const plan = await createPlan({
    runnerProfile: "github",
    extensionLintMode: "affected",
    preserveFullChecks: true,
    checkMatrix: checks("lint"),
    lintCoreMatrix: stripeMatrix(5),
    lintExtensionMatrix: stripeMatrix(6),
  });
  expect(JSON.parse(plan.central_lint_selection_json).extensionStripes).toEqual([6]);
  expect(plan.check_matrix.include.find((row) => row.task === "lint")).toMatchObject({
    requires_sdk_declarations: true,
  });
  expect(plan.lint_core_matrix.include.some((row) => row.requires_sdk_declarations)).toBe(false);
});
it.each([
  [undefined, "false", "false", true],
  [true, "false", "false", true],
  [false, "false", "false", false],
  [false, "true", "false", true],
  [false, "false", "true", true],
] as const)(
  "preserves central SDK restore admission for requirement=%s frozen=%s compatibility=%s",
  (required, frozen, compatibility, enabled) => {
    const step = readCiWorkflow().jobs["check-shard"].steps.find(
      (candidate: WorkflowStep) => candidate.id === "extension-boundary-inputs",
    );
    expect(
      evaluateWorkflowExpression(
        `\${{ ${step.if} }}`,
        prContext({
          matrix: { task: "lint", requires_sdk_declarations: required },
          preflightOutputs: {
            runner_profile: "github",
            frozen_target: frozen,
            compatibility_target: compatibility,
          },
        }),
      ),
    ).toBe(enabled);
  },
);
it.each([
  ["src/config/sessions/session-input-actor.ts", true, false],
  ["ui/src/styles/base.css", false, false],
  ["package.json", false, true],
] as const)(
  "shares only formatting/scripts, retaining the last row: %s",
  async (path, share, last) => {
    selectLint();
    const tasks = last ? ["lint"] : ["lint", "guards"];
    const plan = await createPlan({
      preserveFullChecks: true,
      extensionLintMode: "affected",
      changedPaths: [path],
      checkMatrix: checks(...tasks),
      lintCoreMatrix: stripeMatrix(2),
    });
    expect(plan.check_matrix.include.map(({ task }) => task)).toEqual(share ? ["guards"] : tasks);
    expect(plan.lint_core_matrix.include[0]?.shared_central_lint_selection_json).toBe(
      share ? plan.central_lint_selection_json : undefined,
    );
    if (last) {
      expect(plan.lint_core_matrix.include).toEqual([{ stripe: 1 }, { stripe: 2 }]);
    }
  },
);

it.each([0, 7])("propagates shared central lint exit %s", (exitCode) => {
  const cwd = tempDirs.make("ci-shared-lint-");
  mkdirSync(join(cwd, "scripts"));
  const files = {
    "tsx.mjs": "",
    "changed-lanes.mts": "export const detectChangedLanes = paths => ({ paths });\n",
    "check-changed.mts": `
      import assert from 'node:assert/strict';
      export async function runChangedCheck(result, options) {
        assert.deepEqual(result.paths, ['src/example.ts']);
        assert.deepEqual(options, { lintOnly: true, lintSelection: { central: true, fullGroups: ['scripts'] }, lintThreads: 1 });
        return ${exitCode};
      }
    `,
  };
  for (const [file, contents] of Object.entries(files)) {
    writeFileSync(join(cwd, "scripts", file), contents);
  }
  const workflow = readCiWorkflow();
  const step = workflow.jobs["check-lint-hosted-core-shard"].steps.find(
    (candidate: WorkflowStep) => candidate.name === "Run shared central lint",
  );
  const context = prContext({
    failed: true,
    steps: { bun_setup: { outcome: "success", outputs: {} } },
    matrix: { shared_central_lint_selection_json: '{"central":true,"fullGroups":["scripts"]}' },
    preflightOutputs: { narrow_check_paths_json: '["src/example.ts"]', runner_profile: "hybrid" },
  });
  expect(Boolean(evaluateWorkflowExpression(step.if, context))).toBe(true);
  const run = runStep(step, context, cwd);
  expect(run.status, run.stderr).toBe(exitCode);
});
it.each(["hybrid", "github"])(
  "shares setup for two selected compiler graphs on %s",
  async (runnerProfile) => {
    const names = ["core-test-agents-root", "core-test-agents-other"];
    typeSelection.graphs = resolveCiTsgoGraphs([...names, "scripts", "test-root-tooling"]);
    const plan = await createPlan({ runnerProfile });
    expect(plan.core_type_matrix.include).toHaveLength(1);
    expect(JSON.parse(plan.core_type_matrix.include[0]!.type_graph_names_json!)).toEqual(names);
    expect(JSON.parse(plan.check_matrix.include[0]!.type_graph_names_json!)).toEqual([
      "scripts",
      "test-root-tooling",
    ]);
  },
);

it.each(["hybrid", "github"])(
  "packs singleton pairs beside larger rows on %s",
  async (runnerProfile) => {
    typeSelection.graphs = resolveCiTsgoGraphs([
      "core-test-agents-root",
      "core-test-agents-other",
      "core-test-agents-tools",
      "core-test-gateway-root",
      "core-test-gateway-other",
    ]);
    const plan = await createPlan({ runnerProfile });
    expect(
      plan.core_type_matrix.include.map((row) => JSON.parse(row.type_graph_names_json!)),
    ).toEqual([
      ["core-test-agents-root", "core-test-gateway-other"],
      ["core-test-agents-other", "core-test-agents-tools"],
      ["core-test-gateway-root"],
    ]);
  },
);

it.each([
  ["hybrid", false],
  ["github", false],
  ["hybrid", true],
  ["github", true],
] as const)(
  "sizes serial extension and script type checks on %s with full checks %s",
  async (runnerProfile, preserveFullChecks) => {
    typeSelection.graphs = resolveCiTsgoGraphs(["extensions-test", "scripts"]);
    const plan = await createPlan({
      runnerProfile,
      preserveFullChecks,
      extensionLintMode: "affected",
      checkMatrix: {
        include: [
          { ...checks("test-types").include[0]!, runner_label: "blacksmith-4vcpu-ubuntu-2404" },
        ],
      },
    });
    expect(plan.check_matrix.include[0]).toMatchObject({
      runner: "unused",
      runner_label: "blacksmith-2vcpu-ubuntu-2404",
      ...(preserveFullChecks
        ? {}
        : {
            core_type_graph_names_json: "[]",
            core_type_concurrency: 1,
            type_graph_names_json: JSON.stringify(["extensions-test", "scripts"]),
          }),
    });
    if (preserveFullChecks) {
      expect(plan.core_type_matrix).toEqual(stripeMatrix(5));
      expect(plan.check_matrix.include[0]).not.toHaveProperty("type_graph_names_json");
    }
  },
);

it.each([
  { extensionLintMode: undefined },
  { preserveFullChecks: true, extensionLintMode: undefined },
  { preserveFullChecks: true, coreTypeMatrix: stripeMatrix(4) },
  { runnerProfile: "blacksmith" },
  { runnerProfile: "boat" },
  { graphs: ["scripts", "test-root-tooling"] },
  { runnerLabel: "blacksmith-8vcpu-ubuntu-2404" },
])(
  "retains unqualified central type capacity: %j",
  async ({ graphs, runnerLabel, ...overrides }) => {
    typeSelection.graphs = resolveCiTsgoGraphs(graphs ?? ["extensions-test", "scripts"]);
    const label = runnerLabel ?? "blacksmith-4vcpu-ubuntu-2404";
    const plan = await createPlan({
      extensionLintMode: "affected",
      checkMatrix: { include: [{ ...checks("test-types").include[0]!, runner_label: label }] },
      ...overrides,
    });
    expect(plan.check_matrix.include[0]!.runner_label).toBe(label);
  },
);

it.each([
  [undefined, "scripts/ci-sdk-declarations.mts"],
  ["affected", "scripts/ci-sdk-declarations.mts"],
  ["full", "scripts/ci-sdk-declarations.mts"],
  ["affected", "test/scripts/check-dependency-pins.test.ts"],
] as const)(
  "keeps broad guards and types while selecting tooling lint in %s mode for %s",
  async (extensionLintMode, changedPath) => {
    selectLint();
    const input = planInput({
      preserveFullChecks: true,
      extensionLintMode,
      changedPaths: [changedPath],
      checkMatrix: checks("lint", "prod-types", "test-types", "guards"),
      lintCoreMatrix: stripeMatrix(2),
    });
    const plan = await createCiCheckPlan(input);
    expect(plan.core_type_matrix).toEqual(input.coreTypeMatrix);
    expect(plan.check_matrix.include.filter(({ task }) => task !== "lint")).toEqual(
      input.checkMatrix.include.filter(({ task }) => task !== "lint"),
    );
    if (extensionLintMode === "affected") {
      expect(plan.check_matrix.include.find(({ task }) => task === "lint")).toMatchObject({
        requires_sdk_declarations: false,
      });
      if (changedPath.startsWith("scripts/")) {
        expect(plan.lint_core_matrix.include).toEqual([]);
        expect(JSON.parse(plan.central_lint_selection_json)).toMatchObject({
          files: [changedPath],
          rootTestFiles: [],
        });
      } else {
        expect(plan.lint_core_matrix.include).toEqual([]);
        expect(JSON.parse(plan.central_lint_selection_json)).toMatchObject({
          rootTestFiles: [changedPath],
          fullGroups: [],
        });
      }
    } else {
      expect(plan.lint_core_matrix.include.map(({ stripe }) => stripe)).toEqual([1, 2]);
    }
  },
);

it.each([
  [
    "hybrid",
    [1, 2, 4, 5],
    ["test-root-tooling", "test-root-other"],
    [
      [1, "1/4"],
      [5, "4/4"],
    ],
  ],
  ["hybrid", [1, 2, 5], ["test-root-e2e"], []],
  [
    "hybrid",
    [1, 2, 4, 5],
    ["test-root"],
    [
      [1, "1/4"],
      [2, "2/4"],
      [4, "3/4"],
      [5, "4/4"],
    ],
  ],
  ["blacksmith", [1, 2, 3, 4, 5], ["test-root"], []],
] as const)(
  "preserves selected root partition identity on %s (%j, %j)",
  async (runnerProfile, stripes, roots, rootOwners) => {
    typeSelection.graphs = resolveCiTsgoGraphs([
      ...stripes.map((stripe) => `core-test-${coreGraphNames[stripe - 1]}`),
      "scripts",
      ...roots,
    ]);
    const plan = await createPlan({ runnerProfile });
    const moved = runnerProfile === "hybrid" && stripes.length >= 4;
    expect(
      plan.core_type_matrix.include
        .flatMap((row) => JSON.parse(row.type_graph_names_json!))
        .toSorted((a: string, b: string) => a.localeCompare(b)),
    ).toEqual(
      runnerProfile === "hybrid"
        ? stripes.map((stripe) => `core-test-${coreGraphNames[stripe - 1]}`).toSorted()
        : [],
    );
    expect(
      plan.core_type_matrix.include.flatMap((row) =>
        row.root_type_stripe ? [[row.stripe, row.root_type_stripe]] : [],
      ),
    ).toEqual(rootOwners);
    expect(JSON.parse(plan.check_matrix.include[0]!.type_graph_names_json!)).toEqual(
      moved
        ? ["scripts"]
        : runnerProfile === "hybrid"
          ? ["scripts", ...roots]
          : [...roots, "scripts"],
    );
  },
);

it.each(["hybrid", "github", "blacksmith"])(
  "retains fallback chunks while packing hybrid rows: %s",
  async (runnerProfile) => {
    const cwd = tempDirs.make("ci-full-extension-lint-");
    for (let index = 0; index < 49; index++) {
      mkdirSync(join(cwd, "extensions", `plugin-${String(index).padStart(2, "0")}`), {
        recursive: true,
      });
    }
    writeFileSync(join(cwd, "extensions/root.ts"), "export {};\n");
    const shards = createExtensionOxlintShards({ cwd, platform: "linux", chunkSize: 8 });
    const plan = await createPlan({
      typeGraphBoundaryOwner: "",
      changedPaths: ["package.json"],
      runnerProfile,
      checkMatrix: checks("lint"),
      coreTypeMatrix: stripeMatrix(0),
      lintExtensionMatrix: stripeMatrix(6),
    });
    const rows = plan.lint_extension_matrix.include;
    expect(rows).toHaveLength(runnerProfile === "hybrid" ? 3 : 6);
    const selected = rows.flatMap((row) =>
      selectExtensionOxlintStripe(shards, {
        index: row.stripe,
        total: row.stripe_count ?? 6,
      }),
    );
    expect(selected.map(({ name, args }) => JSON.stringify({ name, args })).toSorted()).toEqual(
      shards.map(({ name, args }) => JSON.stringify({ name, args })).toSorted(),
    );
    expect(plan.central_lint_selection_json).toBe("");
    expect(
      plan.check_matrix.include.find(({ task }) => task === "lint")?.requires_sdk_declarations,
    ).toBeUndefined();
  },
);

it.each([
  { runner: "blacksmith", rows: 401, base: undefined, error: "400-job" },
  { runner: "hybrid", rows: 0, base: "main", error: "40-hex changed base commit" },
])("rejects an inadmissible workflow plan: $error", ({ runner, rows, base, error }) => {
  const { run, outputs } = materializePlan(runner, rows, base);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(error);
  expect(outputs).toEqual({});
});
