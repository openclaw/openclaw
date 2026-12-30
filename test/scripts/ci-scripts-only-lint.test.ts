import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { detectChangedLanes } from "../../scripts/changed-lanes.mts";
import { createChangedCheckPlan, createChangedCiLintPlan } from "../../scripts/check-changed.mts";
import { createCiCheckPlan } from "../../scripts/ci-check-plan.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());
const rootTest = "test/scripts/website-installer-sync-workflow.test.ts";
const workflow = ".github/workflows/website-installer-sync.yml";
const profiles = ["github", "hybrid", "blacksmith"] as const;

function fixture() {
  const cwd = tempDirs.make("ci-scripts-only-lint-");
  const { write } = fixtureFiles(cwd);
  write("package.json", '{"private":true,"type":"module"}');
  write("pnpm-workspace.yaml", "packages: [., ui, packages/*, extensions/*]\n");
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { paths: { "@fixture/contract": [`./${rootTest}`] } },
    }),
  );
  write("test/tsconfig/tsconfig.test.root.json", '{"include":["../scripts/**/*.ts"]}');
  write(workflow, "name: Installer fixture\n");
  write(rootTest, "export type Contract = () => Promise<void>;\n");
  mkdirSync(path.join(cwd, "extensions"), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  return { write };
}

const qualification = "scripts/lib/ci-test-native-bun-qualification.json";
function qualificationFixture(file = qualification) {
  const { write } = fixture();
  const cwd = process.cwd();
  const data = { setup: { setup: "a".repeat(64) }, tests: { test: "b".repeat(64) }, helpers: {} };
  const writeData = (value: unknown) => write(file, `${JSON.stringify(value, null, 2)}\n`);
  writeData(data);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: createNestedGitEnv(),
      encoding: "utf8",
    }).trim();
  git("init", "--quiet");
  git("add", ".");
  const tree = git("write-tree");
  const base = git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-m",
    "fixture",
  );
  return { write, writeData, data, base };
}

it.each(profiles)(
  "skips unchanged lint types for qualification hash refreshes: %s",
  async (runnerProfile) => {
    const { writeData, data, base } = qualificationFixture();
    writeData({ ...data, tests: { test: "c".repeat(64) } });
    const result = detectChangedLanes([qualification]);
    const plan = await createChangedCiLintPlan(result, { runnerProfile, baseRef: base });
    expect(plan?.central).toMatchObject({ files: [], rootTestFiles: [], fullGroups: [] });
    const commands = createChangedCheckPlan(result, {
      lintOnly: true,
      lintSelection: plan!.central,
    }).commands;
    expect(commands.map(({ args }) => args[0])).toEqual(
      expect.arrayContaining(["format:check", "lint:docker-e2e", "lint:tmp:no-raw-http2-imports"]),
    );
    expect(
      commands.filter(({ args }) => args.includes("--only=scripts:resource-safety")),
    ).toHaveLength(1);
    expect(commands.some(({ args }) => args.includes("--only=scripts"))).toBe(false);
    const input = {
      typeGraphBoundaryOwner: "" as const,
      changedBaseRef: base,
      changedPaths: [qualification],
      changedCoreTestPaths: null,
      runnerProfile,
      preserveFullChecks: true,
      extensionLintMode: "affected" as const,
      checkMatrix: {
        include: ["lint", "guards", "prod-types", "test-types"].map((task) => ({
          task,
          check_name: `check-${task}`,
          runner: "unchanged",
        })),
      },
      coreTypeMatrix: { include: [{ stripe: 1 }] },
      lintCoreMatrix: { include: [1, 2, 3, 4, 5].map((stripe) => ({ stripe })) },
      lintExtensionMatrix: { include: [1, 2, 3, 4, 5, 6].map((stripe) => ({ stripe })) },
    };
    const ciPlan = await createCiCheckPlan(input);
    expect(JSON.parse(ciPlan.central_lint_selection_json).fullGroups).toEqual([]);
    expect(ciPlan.check_matrix.include.filter(({ task }) => task !== "lint")).toEqual(
      input.checkMatrix.include.filter(({ task }) => task !== "lint"),
    );
    const full = await createCiCheckPlan({ ...input, extensionLintMode: undefined });
    expect(full.central_lint_selection_json).toBe("");
    expect(full.lint_core_matrix).toEqual(input.lintCoreMatrix);
  },
);

it.each([
  "keys",
  "type",
  "value",
  "array",
  "noncanonical",
  "invalid",
  "duplicate",
  "missing-base",
  "unchanged",
])("retains full lint for qualification changes to %s", async (kind) => {
  const { write, writeData, data, base } = qualificationFixture();
  if (kind === "keys") {
    writeData({ ...data, tests: { renamed: "c".repeat(64) } });
  } else if (kind === "type") {
    writeData({ ...data, tests: { test: {} } });
  } else if (kind === "value") {
    writeData({ ...data, tests: { test: "not-a-hash" } });
  } else if (kind === "array") {
    writeData({ ...data, tests: ["c".repeat(64)] });
  } else if (kind === "noncanonical") {
    write(qualification, JSON.stringify(data));
  } else if (kind === "invalid") {
    write(qualification, "{");
  } else if (kind === "duplicate") {
    write(qualification, `{"tests":{"test":"${"b".repeat(64)}","test":"${"c".repeat(64)}"}}\n`);
  } else if (kind === "missing-base") {
    writeData({ ...data, tests: { test: "c".repeat(64) } });
  }
  const plan = await createChangedCiLintPlan(detectChangedLanes([qualification]), {
    runnerProfile: "github",
    baseRef: kind === "missing-base" ? "0".repeat(40) : base,
  });
  expect(plan?.central.fullGroups).toEqual(["scripts"]);
});

it("retains full lint for unowned JSON and missing comparison refs", async () => {
  const file = "scripts/lib/unowned.json";
  const { writeData, data, base } = qualificationFixture(file);
  writeData({ ...data, tests: { test: "c".repeat(64) } });
  expect(
    (
      await createChangedCiLintPlan(detectChangedLanes([file]), {
        runnerProfile: "github",
        baseRef: base,
      })
    )?.central.fullGroups,
  ).toEqual(["scripts"]);
  expect(
    (
      await createChangedCiLintPlan(detectChangedLanes([qualification]), {
        runnerProfile: "github",
      })
    )?.central.fullGroups,
  ).toEqual(["scripts"]);
});

it.each(["symlink", "directory", "invalid-utf8"])(
  "retains full lint for %s qualification input",
  async (kind) => {
    const { write, writeData, data, base } = qualificationFixture();
    writeData({ ...data, tests: { test: "c".repeat(64) } });
    const file = path.join(process.cwd(), qualification);
    if (kind === "invalid-utf8") {
      writeFileSync(file, Buffer.from([0xff]));
    } else {
      unlinkSync(file);
      if (kind === "directory") {
        mkdirSync(file);
      } else {
        const target = write("other.json", `${JSON.stringify(data, null, 2)}\n`);
        symlinkSync(target, file, "file");
      }
    }
    expect(
      (
        await createChangedCiLintPlan(detectChangedLanes([qualification]), {
          runnerProfile: "github",
          baseRef: base,
        })
      )?.central.fullGroups,
    ).toEqual(["scripts"]);
  },
);

it("retains source lint when a hash refresh accompanies code", async () => {
  const { write, writeData, data, base } = qualificationFixture();
  const source = "scripts/consumer.ts";
  write(source, "export const value = 1;\n");
  writeData({ ...data, tests: { test: "c".repeat(64) } });
  const plan = await createChangedCiLintPlan(detectChangedLanes([qualification, source]), {
    runnerProfile: "github",
    baseRef: base,
  });
  expect(plan?.central.files).toEqual([source]);
  expect(plan?.central.groups).toEqual(["scripts"]);
});

it("keeps native JSON hash types unchanged and detects a structural change", () => {
  const repo = process.cwd();
  const { write, writeData, data } = qualificationFixture();
  const cwd = process.cwd();
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "es2022",
        module: "nodenext",
        resolveJsonModule: true,
        types: [],
      },
      files: ["scripts/consumer.ts"],
    }),
  );
  write(
    "scripts/consumer.ts",
    'import data from "./lib/ci-test-native-bun-qualification.json" with { type: "json" }; export const other: typeof data.tests.test = "not a hash"; export const text: string = data.tests.test;\n',
  );
  const check = () =>
    spawnSync(
      process.execPath,
      [path.join(repo, "scripts/run-tsgo.mjs"), "-p", path.join(cwd, "tsconfig.json")],
      { cwd: repo, encoding: "utf8" },
    );
  const before = check();
  expect(before.status, before.stderr + before.stdout).toBe(0);
  writeData({ ...data, tests: { test: "c".repeat(64) } });
  const after = check();
  expect(after.status, after.stderr + after.stdout).toBe(0);
  writeData({ ...data, tests: { test: {} } });
  const changed = check();
  expect(changed.status).not.toBe(0);
  expect(changed.stderr + changed.stdout).toContain("not assignable");
});

it.each(profiles)("keeps installer fallback on scripts: %s", async (runnerProfile) => {
  fixture();
  const paths = [workflow, rootTest];
  const input = {
    typeGraphBoundaryOwner: "" as const,
    changedPaths: paths,
    changedCoreTestPaths: null,
    runnerProfile,
    preserveFullChecks: true,
    extensionLintMode: "affected" as const,
    checkMatrix: {
      include: ["lint", "guards", "prod-types", "test-types"].map((task) => ({
        task,
        check_name: `check-${task}`,
        runner: "unchanged",
      })),
    },
    coreTypeMatrix: { include: [{ stripe: 1 }] },
    lintCoreMatrix: { include: [1, 2, 3, 4, 5].map((stripe) => ({ stripe })) },
    lintExtensionMatrix: { include: [1, 2, 3, 4, 5, 6].map((stripe) => ({ stripe })) },
  };
  const plan = await createCiCheckPlan(input);
  expect(plan.check_matrix.include.filter(({ task }) => task !== "lint")).toEqual(
    input.checkMatrix.include.filter(({ task }) => task !== "lint"),
  );
  expect(plan.check_matrix.include.find(({ task }) => task === "lint")).toMatchObject(
    input.checkMatrix.include[0]!,
  );
  expect(plan.core_type_matrix).toEqual(
    runnerProfile === "blacksmith" ? { include: [] } : input.coreTypeMatrix,
  );
  expect(plan.lint_core_matrix.include).toEqual([]);
  expect(plan.lint_extension_matrix.include).toEqual([]);
  const selection = JSON.parse(plan.central_lint_selection_json);
  expect(selection).toMatchObject({
    files: [],
    rootTestFiles: [rootTest],
    groups: [],
    fullGroups: ["scripts"],
  });
  const commands = createChangedCheckPlan(detectChangedLanes(paths), {
    lintOnly: true,
    lintSelection: selection,
    lintThreads: 1,
  }).commands;
  expect(
    commands.filter(({ args }) => args.includes("--only=scripts")).map(({ args }) => args),
  ).toEqual([
    [
      "--import",
      "./scripts/tsx.mjs",
      "scripts/run-oxlint-shards.mts",
      "--only=scripts",
      "--threads=1",
    ],
  ]);
  expect(
    commands.filter(({ args }) => args[0] === "scripts/run-oxlint.mjs").map(({ args }) => args),
  ).toEqual([
    [
      "scripts/run-oxlint.mjs",
      "--tsconfig",
      "test/tsconfig/tsconfig.test.root.json",
      rootTest,
      "--threads=1",
    ],
  ]);
  expect(commands.map(({ args }) => args[0])).toEqual(
    expect.arrayContaining(["format:check", "lint:docker-e2e", "lint:tmp:no-raw-http2-imports"]),
  );
  expect(commands.filter(({ args }) => args.includes("--only=scripts:resource-safety"))).toEqual(
    [],
  );
});

it.each(profiles)("selects script importers and real type consumers: %s", async (runnerProfile) => {
  const { write } = fixture();
  write(
    "scripts/consumer.ts",
    'import type { Contract } from "@fixture/contract"; export type Task = Contract;\n',
  );
  write(
    "src/consumer.ts",
    'import type { Task } from "../scripts/consumer.js"; export type CoreTask = Task;\n',
  );
  write(
    "ui/consumer.ts",
    'import type { CoreTask } from "../src/consumer.js"; export type UiTask = CoreTask;\n',
  );
  write(
    "extensions/example/consumer.ts",
    'import type { Contract } from "@fixture/contract"; export type PluginTask = Contract;\n',
  );
  write("src/unrelated.ts", "export const unrelated = true;\n");
  const result = detectChangedLanes([rootTest]);
  const plan = await createChangedCiLintPlan(result, { runnerProfile });
  expect(plan).not.toBeNull();
  if (!plan) {
    throw new Error("Expected selected scripts lint with independent consumer selection");
  }
  expect(
    await createChangedCiLintPlan(detectChangedLanes([rootTest, "README.md"]), { runnerProfile }),
  ).toEqual(plan);
  const selections = [
    plan.central,
    ...[...plan.core, ...plan.extensions].map(
      ({ lint_selection_json }) => JSON.parse(lint_selection_json) as typeof plan.central,
    ),
  ];
  expect(selections.flatMap(({ files }) => files).toSorted()).toEqual([
    "extensions/example/consumer.ts",
    "scripts/consumer.ts",
    "src/consumer.ts",
    "ui/consumer.ts",
  ]);
  expect(plan.central.rootTestFiles).toEqual([rootTest]);
  expect(plan.central.fullGroups).toEqual([]);
  expect(plan.central.groups).toContain("scripts");
  const commands = selections.flatMap(
    (lintSelection) =>
      createChangedCheckPlan(result, {
        lintOnly: true,
        lintSelection,
        lintThreads: 1,
      }).commands,
  );
  expect(commands.filter(({ args }) => args.includes("--only=scripts"))).toHaveLength(1);
  expect(commands.find(({ args }) => args.includes("--only=scripts"))!.args).toContain(
    "--files-json",
  );
  const resource = commands.filter(({ args }) => args.includes("--only=scripts:resource-safety"));
  expect(resource).toHaveLength(1);
  expect(resource[0]!.args).not.toContain("--files-json");
  for (const row of [...plan.core, ...plan.extensions]) {
    expect(
      createChangedCheckPlan(result, {
        lintOnly: true,
        lintSelection: JSON.parse(row.lint_selection_json),
      }).commands.some(({ args }) => args.includes("--only=scripts:resource-safety")),
    ).toBe(false);
  }
  expect(commands.map(({ args }) => args[0])).toEqual(
    expect.arrayContaining(["lint:docker-e2e", "lint:tmp:no-raw-http2-imports"]),
  );
});

it("keeps root JavaScript and its consumers on selected lint without widening types", async () => {
  const { write } = fixture();
  const helper = "test/vitest/vitest.unit-fast-paths.mjs";
  const consumer = "test/scripts/ci-scripts-only-lint.test.ts";
  write(helper, "export const value = 1;\n");
  write(
    "src/utils.ts",
    'import { value } from "../test/vitest/vitest.unit-fast-paths.mjs"; void value;\n',
  );
  write(consumer, 'import { value } from "../vitest/vitest.unit-fast-paths.mjs"; void value;\n');
  const changed = detectChangedLanes([helper, "src/utils.ts"]);
  expect(detectChangedLanes([helper]).lanes.testRoot).toBe(false);
  const plan = await createChangedCiLintPlan(changed, { runnerProfile: "github" });
  expect(plan).not.toBeNull();
  if (!plan) {
    throw new Error("Expected selected root JavaScript lint");
  }
  expect(plan.core).toHaveLength(1);
  expect(plan.central.rootTestFiles).toEqual([consumer, helper]);
  const commands = createChangedCheckPlan(changed, {
    lintOnly: true,
    lintSelection: plan.central,
  }).commands;
  const rootLint = commands.find(({ args }) => args[0] === "scripts/run-oxlint.mjs");
  expect(rootLint?.args).toEqual(expect.arrayContaining([helper, consumer]));
});

it("retains full scripts for a non-source fixture", async () => {
  const file = "test/fixtures/options.json";
  const { write } = fixture();
  write(file, "{}\n");
  const result = detectChangedLanes([rootTest, file]);
  const plan = await createChangedCiLintPlan(result, { runnerProfile: "github" });
  expect(plan?.central.fullGroups).toEqual(["scripts"]);
  const commands = createChangedCheckPlan(result, {
    lintOnly: true,
    lintSelection: plan!.central,
  }).commands;
  expect(commands.filter(({ args }) => args.includes("--only=scripts:resource-safety"))).toEqual(
    [],
  );
});

it.each([
  "package.json",
  "pnpm-lock.yaml",
  ".oxlintrc.json",
  "config/tsconfig/oxlint.core.json",
  "unknown/input.ts",
  "src/deleted.ts",
  "extensions/example/deleted.ts",
  "test/deleted.ts",
  "test/deleted.mjs",
  "test/contracts.d.ts",
])("retains full rejection for scripts mixed with %s", async (file) => {
  fixture();
  expect(
    await createChangedCiLintPlan(detectChangedLanes([rootTest, file]), {
      runnerProfile: "github",
    }),
  ).toBeNull();
});

it.each(["direct", "transitive"])("rejects %s ambient declarations", async (kind) => {
  const { write } = fixture();
  const ambient = "declare global { interface Window { task: Contract; } }\n";
  if (kind === "direct") {
    write(rootTest, `export type Contract = () => void;\n${ambient}`);
  } else {
    write("src/ambient.ts", `import type { Contract } from "@fixture/contract";\n${ambient}`);
  }
  expect(
    await createChangedCiLintPlan(detectChangedLanes([rootTest]), {
      runnerProfile: "github",
    }),
  ).toBeNull();
});
