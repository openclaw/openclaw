import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { globSync } from "tinyglobby";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCLI } from "vitest/node";
import { resolveCanonicalNodeTestConfig } from "../../scripts/lib/ci-node-test-plan.mts";
import {
  listVitestRuntimeConsumerFiles,
  resolveVitestCliEntry,
  resolveVitestPretestBuildMode,
} from "../../scripts/lib/vitest-build-prerequisites.mts";
import { parseVitestExecutionArgs } from "../../scripts/lib/vitest-cli.mts";
import { resolveLocalVitestScheduling } from "../../scripts/lib/vitest-local-scheduling.mts";
import { resolveVitestNodeArgs } from "../../scripts/lib/vitest-node-args.mts";
import { resolveVitestRuntimeCliSelections } from "../../scripts/lib/vitest-runtime-selection.mts";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createGatewayDatabaseWorkersVitestConfig } from "../vitest/vitest.gateway-database-workers.config.ts";
import { createGatewayServerIsolatedVitestConfig } from "../vitest/vitest.gateway-server-isolated.config.ts";
import {
  gatewayDatabaseWorkerTestFiles,
  isGatewayServerTestFile,
} from "../vitest/vitest.gateway-server-paths.mjs";
import { packageContractTestFiles } from "../vitest/vitest.package-contract-paths.mjs";
import { collectVitestExcludePatterns, matchesVitestGlob } from "../vitest/vitest.pattern-file.ts";

const {
  applyParallelVitestCachePaths,
  buildFullSuiteVitestRunPlans,
  buildVitestRunPlans: planRuns,
  createVitestRunSpecs: runSpecs,
  findUnmatchedExplicitTestTargets: unmatchedTargets,
  hasImportGraphImpactOnTargets,
  parseTestProjectsArgs: parseArgs,
  resolveChangedTargetArgs: changedArgs,
  resolveChangedTestTargetPlan: changedPlan,
  resolveParallelFullSuiteConcurrency,
} = await import("../../scripts/test-projects.test-support.mts");

it("tracks compile-cache dependencies through generated SQLite lifecycle fixtures", () => {
  expect(
    hasImportGraphImpactOnTargets(
      ["node-compile-cache.mjs"],
      ["test/non-isolated-runner.sqlite.test.ts"],
      process.cwd(),
      { tooling: true, runtimeOnly: true },
    ),
  ).toBe(true);
});

const VITEST_NODE_PREFIX = [
  "exec",
  "node",
  ...resolveVitestNodeArgs(process.env),
  resolveVitestCliEntry(),
];

function expectedPlan(
  config: string,
  includePatterns: string[] | null,
  forwardedArgs: string[] = [],
) {
  return {
    config: config.endsWith(".ts") ? config : `test/vitest/vitest.${config}.config.ts`,
    forwardedArgs,
    includePatterns,
    watchMode: false,
  };
}

function changedPlans(paths: string[]) {
  return planRuns(["--changed=origin/main"], process.cwd(), () => paths);
}

describe("test-projects args", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.unstubAllEnvs());

  const gatewayWorkerFile = "src/gateway/server-methods/cron.runs.test.ts";
  const catalogFile = "test/plugins/codex-model-catalog.gateway.test.ts";
  it.each<[string, string, string | undefined, boolean]>([
    [gatewayWorkerFile, gatewayWorkerFile, undefined, true],
    [catalogFile, catalogFile, undefined, true],
    [gatewayWorkerFile, gatewayWorkerFile, gatewayWorkerFile, false],
    [gatewayWorkerFile, gatewayWorkerFile, "src/gateway/server-methods/*.test.ts", false],
    [catalogFile, catalogFile, catalogFile, false],
    [catalogFile, catalogFile, "test/plugins/**/*.test.ts", false],
    [catalogFile, catalogFile, "unrelated.test.ts", true],
  ])(
    "discovers Gateway owner selector %s for %s (exclude %s)",
    (selector, expected, exclude, visible) => {
      const previousArgv = process.argv;
      try {
        process.argv = [
          "node",
          "vitest",
          "run",
          "--config",
          "test/vitest/vitest.gateway-database-workers.config.ts",
          selector,
          ...(exclude ? ["--exclude", exclude] : []),
        ];
        const config = createGatewayDatabaseWorkersVitestConfig({});
        const testConfig = expectDefined(config.test, "Gateway owner test config");
        const dir = path.resolve(config.root ?? process.cwd(), testConfig.dir ?? ".");
        const relative = path.relative(dir, path.resolve(expected)).replaceAll("\\", "/");
        const excludes = [
          ...(testConfig.exclude ?? []),
          ...collectVitestExcludePatterns(process.argv.slice(2)),
        ];
        expect(
          testConfig.include?.some((pattern) => matchesVitestGlob(relative, pattern)) &&
            !excludes.some((pattern) => matchesVitestGlob(relative, pattern)),
        ).toBe(visible);
        const files = globSync(testConfig.include ?? [], {
          cwd: dir,
          ignore: excludes,
          expandDirectories: false,
          dot: true,
        }).map((file) => path.resolve(dir, file));
        expect(files).toEqual(visible ? [path.resolve(expected)] : []);
      } finally {
        process.argv = previousArgv;
      }
    },
  );

  it("keeps memory CLI runtime preparation with its infra test owner", () => {
    const file = "src/entry.memory-json.test.ts";
    const infra = "test/vitest/vitest.infra.config.ts";
    const unit = ["test/vitest/vitest.unit.config.ts", "test/vitest/vitest.unit-src.config.ts"];
    expect(listVitestRuntimeConsumerFiles([infra])).toContain(file);
    expect(listVitestRuntimeConsumerFiles(unit)).not.toContain(file);
    expect(listVitestRuntimeConsumerFiles(unit)).toContain(
      "src/node-host/linux-node-plugin.integration.test.ts",
    );
    expect(resolveVitestPretestBuildMode([{ configs: [infra], includePatterns: [file] }])).toBe(
      "runtime",
    );
  });

  it.each([
    "src/cli/update-cli/update-command-post-update-repair.test.ts",
    "src/cli/update-cli/update-command-rollback.test.ts",
    "src/cli/update-cli/update-command-migrated.test.ts",
    "src/cli/update-cli/update-command-migrated-schema.test.ts",
    "src/infra/update-managed-service-handoff-lifecycle.test.ts",
  ])("uses compiled workers for %s while retaining packaged-runtime prerequisites", (repair) => {
    const recovery = "src/cli/update-cli/update-command-post-update-recovery.test.ts";
    const selection = { includePatterns: [repair] };
    expect(resolveVitestPretestBuildMode([selection])).toBeUndefined();
    selection.includePatterns.push(recovery);
    expect(resolveVitestPretestBuildMode([selection])).toBe("runtime");
  });

  it.each([
    "src/cli/update-cli/update-command-rollback.test.ts",
    "src/cli/update-cli/update-command-migrated.test.ts",
    "src/cli/update-cli/update-command-migrated-schema.test.ts",
  ])("retains built workers when watching %s", (file) => {
    const config = "test/vitest/vitest.cli-process.config.ts";
    const selection = (args: string[]) =>
      resolveVitestPretestBuildMode(
        resolveVitestRuntimeCliSelections(
          config,
          args,
          {},
          Boolean(parseVitestExecutionArgs(args, parseCLI)?.options.watch),
        ),
      );
    expect(selection(["run", file])).toBeUndefined();
    expect(selection(["run", file, "--watch"])).toBe("runtime");
    expect(selection(["--config", config, file, "--watch"])).toBe("runtime");
  });

  it.each([
    ["src/gateway/setup-inference.first-signin.integration.test.ts", "runtime"],
    ["test/plugins/deep-research-recovery.gateway.test.ts", undefined],
    ["test/plugins/reef-shutdown.gateway.test.ts", undefined],
    ["src/gateway/control-ui-session-pr-prepared-read.retention.test.ts", undefined],
  ] as const)(
    "runs %s in an isolated Gateway fork and preserves its runtime prerequisite",
    (file, mode) => {
      const config = "test/vitest/vitest.gateway-server-isolated.config.ts";
      const plan = expectDefined(planRuns([file])[0], "isolated Gateway plan");
      expect(resolveCanonicalNodeTestConfig(file, plan.config)).toBe(config);
      const project = createGatewayServerIsolatedVitestConfig(
        {},
        { argv: ["node", "vitest", "run", file] },
      );
      expect(project.test).toMatchObject({
        include: [file],
        isolate: true,
        pool: "forks",
      });
      expect(
        resolveVitestPretestBuildMode([
          { configs: [config], includePatterns: plan.includePatterns },
        ]),
      ).toBe(mode);
    },
  );

  it("drops a pnpm passthrough separator while preserving targeted filters", () => {
    expect(parseArgs(["--", "src/foo.test.ts", "-t", "target"])).toEqual({
      forwardedArgs: ["src/foo.test.ts", "-t", "target"],
      nonTargetArgs: ["-t", "target"],
      targetArgs: ["src/foo.test.ts"],
      watchMode: false,
    });
  });

  it.each([
    { watch: false, maglev: "0" },
    { watch: true, maglev: "0" },
    { watch: false, maglev: "1" },
    { watch: true, maglev: "1" },
  ])(
    "sets native run/watch mode from the invocation environment (watch=$watch, maglev=$maglev)",
    ({ watch, maglev }) => {
      vi.stubEnv("OPENCLAW_VITEST_ENABLE_MAGLEV", maglev === "0" ? "1" : "0");
      const spec = expectDefined(
        runSpecs(watch ? ["--watch", "--", "src/foo.test.ts"] : ["src/foo.test.ts"], {
          baseEnv: { ...process.env, OPENCLAW_VITEST_ENABLE_MAGLEV: maglev },
        })[0],
        "run spec",
      );
      expect(spec.pnpmArgs).toEqual([
        "exec",
        "node",
        ...(maglev === "0" ? ["--no-maglev"] : []),
        "--no-concurrent-sparkplug",
        "--js-base-64",
        "--expose-gc",
        resolveVitestCliEntry(),
        "run",
        "--config",
        "test/vitest/vitest.unit.config.ts",
        ...(watch ? ["--watch"] : []),
        "src/foo.test.ts",
      ]);
    },
  );

  it("retains the focused UI E2E config loader", () => {
    expect(runSpecs(["test/vitest/vitest.ui-e2e.config.ts"])[0]?.pnpmArgs).toEqual([
      ...VITEST_NODE_PREFIX,
      "run",
      "--config",
      "test/vitest/vitest.ui-e2e.config.ts",
      "--configLoader",
      "runner",
    ]);
  });

  it("preserves the native list command", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const [spec] = runSpecs([config, "--", "list", "--filesOnly"]);
    const args = spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length);
    expect(args).toEqual(["--config", config, "list", "--filesOnly"]);
    expect(parseCLI(["vitest", ...args]).filter).not.toContain("list");
  });

  it("keeps forwarded listing paths out of changed-project selection", () => {
    const args = ["--changed", "HEAD", "--", "list", "extensions", "--filesOnly", "--json"];
    expect(parseArgs(args).targetArgs).toEqual([]);
    const listChangedPaths = vi.fn(() => []);
    expect(planRuns(args, process.cwd(), listChangedPaths)).toEqual([]);
    expect(listChangedPaths).toHaveBeenCalledWith("HEAD", process.cwd());
  });

  it("scopes changed listings without widening native filename filters", () => {
    const file = "src/commands/models.set.e2e.test.ts";
    const plans = planRuns(
      ["--changed", "HEAD", "--", "list", "unmatched-filter", "--filesOnly"],
      process.cwd(),
      () => [file],
    );
    expect(plans).toEqual([
      expectedPlan("e2e", [file], ["list", "unmatched-filter", "--filesOnly"]),
    ]);
  });

  it("keeps a native list destination out of project selection", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const output = "test/results.json";
    expect(parseArgs(["--json", output, "list", config])).toMatchObject({
      targetArgs: [config],
      nonTargetArgs: ["list", "--json", output],
    });
    expect(runSpecs(["--json", output, "list", config])[0]?.pnpmArgs).toEqual([
      ...VITEST_NODE_PREFIX,
      "--config",
      config,
      "list",
      "--json",
      output,
    ]);
  });

  it("keeps the short project option with its native command", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const [spec] = runSpecs([config, "--", "-p", "unit-fast-isolated", "list", "--filesOnly"]);
    expect(spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length)).toEqual([
      "--config",
      config,
      "list",
      "-p",
      "unit-fast-isolated",
      "--filesOnly",
    ]);
  });

  it.each([
    ["list", "--json"],
    ["list", "update-command-lease", "--filesOnly"],
  ])("keeps native full-suite list operands unchanged: %j", (...args) => {
    vi.stubEnv("OPENCLAW_TEST_PROJECTS_LEAF_SHARDS", "1");
    const plans = buildFullSuiteVitestRunPlans(args);
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.forwardedArgs).toEqual(args);
    }
  });

  it.each([["--staticParseConcurrency", "2"], ["--staticParseConcurrency=2"]])(
    "preserves list after native option operands: %j",
    (...option) => {
      const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
      const [spec] = runSpecs([config, "--", ...option, "list", "--filesOnly"]);
      const args = spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length);
      expect(args).toEqual(["--config", config, "list", ...option, "--filesOnly"]);
      expect(parseCLI(["vitest", ...args]).options.staticParseConcurrency).toBe(2);
    },
  );

  it("keeps a package-only list in the package-contract project", () => {
    const [spec] = runSpecs([packageContractTestFiles[0]!, "--", "list", "--filesOnly"]);
    expect(spec?.config).toBe("test/vitest/vitest.package-contract.config.ts");
  });

  it.each([
    ["--r", "."],
    ["-ut", "smoke"],
    ["--api", "51204"],
    ["--api=51204"],
    ["--sequence.sequencer", "./sequencer.mjs"],
    ["--sequence.sequencer=./sequencer.mjs"],
  ])("preserves native option operands before list: %j", (...option) => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const [spec] = runSpecs([config, "--", ...option, "list", "--filesOnly"]);
    expect(spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length)).toEqual([
      "--config",
      config,
      "list",
      ...option,
      "--filesOnly",
    ]);
  });

  it("keeps a grouped short-option value after list", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const [spec] = runSpecs([config, "--", "list", "-ut", "smoke", "--filesOnly"]);
    const parsed = parseCLI(["vitest", ...spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length)]);
    expect(parsed.options.testNamePattern).toBe("smoke");
    expect(parsed.filter).not.toContain("smoke");
  });

  it("keeps a Gateway listing in one invocation", () => {
    const specs = runSpecs([
      "test/vitest/vitest.gateway-server.config.ts",
      "--",
      "list",
      "--filesOnly",
    ]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.pnpmArgs).toContain("list");
  });

  it("keeps forwarded E2E filters within an explicitly selected package project", () => {
    const target = "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts";
    const extra = "src/commands/models.set.e2e.test.ts";
    const [plan] = planRuns([target, "--", "list", extra, "--filesOnly"]);
    expect(plan?.config).toBe("test/vitest/vitest.package-contract.config.ts");
    expect(plan?.includePatterns).toEqual([target]);
    expect(plan?.forwardedArgs).toEqual(["list", extra, "--filesOnly"]);
  });

  it("keeps literal changed flags after the native list separator", () => {
    const listChangedPaths = vi.fn(() => []);
    expect(
      changedArgs(["list", "--filesOnly", "--", "--changed=HEAD"], process.cwd(), listChangedPaths),
    ).toBeNull();
    expect(listChangedPaths).not.toHaveBeenCalled();
  });

  it("keeps bare changed at HEAD across the wrapper separator", () => {
    const listChangedPaths = vi.fn(() => ["src/utils.test.ts"]);
    const plans = planRuns(
      ["--changed", "--", "list", "--filesOnly"],
      process.cwd(),
      listChangedPaths,
    );
    expect(listChangedPaths).toHaveBeenCalledWith("HEAD", process.cwd());
    expect(plans).not.toHaveLength(0);
    expect(plans[0]?.forwardedArgs[0]).toBe("list");
  });

  it("keeps pnpm's leading separator separate from the wrapper boundary", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    expect(parseArgs(["--", config, "--", "-t", "smoke"]).nonTargetArgs).toEqual(["-t", "smoke"]);
    const [spec] = runSpecs(["--", config, "--", "list", "--filesOnly"]);
    expect(spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length)).toEqual([
      "--config",
      config,
      "list",
      "--filesOnly",
    ]);
  });

  it.each(["--api.strictPort", "--coverage.enabled", "--coverage.clean"])(
    "keeps boolean switch %s out of positional selection",
    (flag) => {
      const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
      const [spec] = runSpecs([config, "--", flag, "list", "--filesOnly"]);
      const args = spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length);
      expect(args).toContain("list");
      expect(args).not.toContain("run");
      expect(parseCLI(["vitest", ...args]).filter).not.toContain("list");
      const file = "src/commands/models.set.e2e.test.ts";
      expect(parseArgs([flag, file]).targetArgs).toContain(file);
    },
  );

  it("forwards native options after an explicit run target", () => {
    const file = "src/commands/models.set.e2e.test.ts";
    const [spec] = runSpecs(["run", file, "--", "--maxWorkers=1", "-t", "smoke"]);
    const args = spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length);
    const parsed = parseCLI(["vitest", ...args]);
    expect(parsed.options).toMatchObject({ maxWorkers: 1, testNamePattern: "smoke" });
    expect(args).not.toContain("--");
  });

  it("preserves explicit run watch flags and changed defaults", () => {
    const file = "test/scripts/run-vitest.test.ts";
    const [spec] = runSpecs(["run", file, "--watch"]);
    expect(
      parseCLI(["vitest", ...spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length)]).options.watch,
    ).toBe(true);
    const listChangedPaths = vi.fn(() => ["src/utils.test.ts"]);
    changedArgs(
      ["run", "--changed", "--", "update-command-lease"],
      process.cwd(),
      listChangedPaths,
    );
    expect(listChangedPaths).toHaveBeenCalledWith("HEAD", process.cwd());
  });

  it("keeps the recognized run command out of path lookup", () => {
    const cwd = tempDirs.make("vitest-run-path-");
    fs.mkdirSync(path.join(cwd, "run"));
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const parsed = parseArgs(["run", config], cwd);
    expect(parsed.targetArgs).toEqual([config]);
    expect(parsed.nonTargetArgs).toEqual(["run"]);
    expect(parseArgs([config, "run"], cwd).targetArgs).toEqual([config, "run"]);
  });

  it("keeps a literal list after the native separator in execution mode", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const [spec] = runSpecs([config, "--", "--", "list"]);
    const args = spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length);
    expect(args[0]).toBe("run");
    expect(args.slice(-2)).toEqual(["--", "list"]);
  });

  it("keeps a forwarded list out of an earlier optional option", () => {
    const config = "test/vitest/vitest.unit-fast-isolated.config.ts";
    const [spec] = runSpecs([config, "--silent", "--", "list", "--filesOnly"]);
    const args = spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length);
    expect(parseCLI(["vitest", ...args]).options.silent).toBe(true);
    expect(args).toContain("list");
    expect(args.indexOf("list")).toBeLessThan(args.indexOf("--silent"));
  });

  it("binds changed before consuming a separator after a command-shaped filter", () => {
    const listChangedPaths = vi.fn(() => ["src/utils.test.ts"]);
    changedArgs(
      ["bench", "--changed", "--", "update-command-lease"],
      process.cwd(),
      listChangedPaths,
    );
    expect(listChangedPaths).toHaveBeenCalledWith("HEAD", process.cwd());
  });

  it("binds changed before removing watch in a native list", () => {
    const listChangedPaths = vi.fn(() => ["src/utils.test.ts"]);
    changedArgs(
      ["list", "--changed", "--watch", "update-command-lease"],
      process.cwd(),
      listChangedPaths,
    );
    expect(listChangedPaths).toHaveBeenCalledWith("HEAD", process.cwd());
  });

  it("keeps implicit execution after extracting a file target", () => {
    const [spec] = runSpecs(["src/commands/models.set.e2e.test.ts", "list"]);
    expect(spec!.pnpmArgs[VITEST_NODE_PREFIX.length]).toBe("run");
  });

  it("preserves extension process limits with an explicit run", () => {
    const implicit = planRuns(["extensions/telegram"]);
    const explicit = planRuns(["run", "extensions/telegram"]);
    const includes = (plans: typeof implicit) => plans.map((plan) => plan.includePatterns);
    expect(implicit.length).toBeGreaterThan(1);
    expect(includes(explicit)).toEqual(includes(implicit));
    const literalFilter = planRuns(["extensions/telegram", "run"]);
    expect(includes(literalFilter)).toEqual(includes(planRuns(["extensions/telegram", "filter"])));
    expect(literalFilter.every((plan) => plan.forwardedArgs.includes("run"))).toBe(true);
  });

  it("binds bare changed before removing wrapper watch flags", () => {
    const listChangedPaths = vi.fn(() => ["src/utils.test.ts"]);
    changedArgs(["--changed", "--watch", "update-command-lease"], process.cwd(), listChangedPaths);
    expect(listChangedPaths).toHaveBeenCalledWith("HEAD", process.cwd());
  });

  it("keeps explicit list scope out of optional option values", () => {
    const file = "src/commands/models.set.e2e.test.ts";
    const [spec] = runSpecs([file, "--", "list", "--changed", "--json"]);
    const parsed = parseCLI(["vitest", ...spec!.pnpmArgs.slice(VITEST_NODE_PREFIX.length)]);
    expect(parsed.options).toMatchObject({ changed: true, json: true });
    expect(parsed.filter).toEqual([]);
    expect(spec?.includePatterns).toEqual([file]);
  });

  it.each([["--watch", "false"], ["--no-watch"]])(
    "preserves native watch controls after the wrapper separator: %j",
    (...flags) => {
      const file = "test/scripts/run-vitest.test.ts";
      expect(parseArgs([file, "--", ...flags])).toEqual({
        targetArgs: [file],
        forwardedArgs: [file, ...flags],
        nonTargetArgs: flags,
        watchMode: false,
      });
    },
  );

  it("keeps option values out of project targets", () => {
    const file = "test/scripts/run-vitest.test.ts";
    const reporter = "test/scripts/reporter.test.ts";
    expect(parseArgs([file, "--reporter", reporter])).toEqual({
      targetArgs: [file],
      forwardedArgs: [file, "--reporter", reporter],
      nonTargetArgs: ["--reporter", reporter],
      watchMode: false,
    });
  });

  it.each([true, false])(
    "partitions targets by occurrence when an exclusion repeats the target (targetFirst=%s)",
    (targetFirst) => {
      const target = "test/scripts/run-vitest.test.ts";
      const args = targetFirst
        ? [target, "--exclude", target, "--reporter=dot"]
        : ["--exclude", target, target, "--reporter=dot"];
      expect(planRuns(args)).toEqual([
        expectedPlan("tooling", [target], ["--exclude", target, "--reporter=dot"]),
      ]);
    },
  );

  it.each([
    ["src/infra/openclaw-root.test.ts", "boundary"],
    ["src/plugins/loader.test.ts", "bundled"],
    ["test/plugins/codex-model-catalog.gateway.test.ts", "gateway-database-workers"],
    ["test/e2e/qa-lab/runtime/gateway-loopback-lan-access.test.ts", "infra"],
    ["test/e2e/qa-lab/runtime/gateway-tls-pinning.test.ts", "infra"],
    ["test/scripts/mac-elevation-artifact.test.ts", "tooling"],
    ["src/utils.test.ts", "unit-fast-fake-timers"],
    ["extensions/google/embedding-provider.test.ts", "extension-database-workers"],
    ["test/decision-baseten-admission.integration.test.ts", "infra"],
    ["src/acp/translator.stop-reason.test.ts", "infra"],
    ["src/acp/control-plane/manager.test.ts", "infra"],
    ["src/agents/tools/message-tool.scheduled-lifetime.test.ts", "infra"],
    ["test/telegram-lifecycle-notice-send.test.ts", "infra"],
    ["src/acp/control-plane/manager.cancel-session.producer-custody.worker.test.ts", "infra"],
    ["src/process/exec.test.ts", "process"],
    ["src/infra/sqlite-readonly-worker.compile-cache.process.test.ts", "cli-process"],
    ["src/daemon/schtasks-process.windows.test.ts", "cli-process"],
    ["src/snapshot/git-backup.test.ts", "infra"],
    ["src/config/sessions/disk-budget.physical-usage.test.ts", "infra"],
    ["src/entry.memory-json.test.ts", "infra"],
    ["src/plugins/setup-registry.lifecycle.test.ts", "infra"],
    ["src/wizard/setup.inference-recovery.integration.test.ts", "infra"],
    ["src/acp/runtime/session-meta.test.ts", "infra"],
    ["src/acp/runtime/session-meta-store.test.ts", "acp"],
    ["extensions/workboard/browser/catalog.test.ts", "ui"],
    ["extensions/example/browser/page.e2e.test.ts", "ui-e2e"],
    ["extensions/example/index.test.ts", "extensions"],
    ["src/plugins/contracts/memory-embedding-provider.contract.test.ts", "contracts-plugin"],
    ["src/infra/migrations.test.ts", "infra"],
    ["src/plugins/discovery.test.ts", "plugins"],
  ])("routes %s to %s", (target, config) => {
    expect(planRuns([target])).toEqual([expectedPlan(config, [target])]);
  });

  it("routes managed handoff scenarios through one infra project", () => {
    const files = [
      "lifecycle",
      "native-lifecycle",
      "recovery-systemd",
      "recovery-launchd",
      "terminal-result",
      "triage",
      "repair-validating",
      "repair-verifying",
    ].map((scenario) => `src/infra/update-managed-service-handoff-${scenario}.test.ts`);
    expect(planRuns(files)).toEqual([expectedPlan("infra", files)]);
  });

  it("keeps split test entries in their owner configs", () => {
    expect(planRuns(["src/agents/openai-transport-stream.base.test.ts"])).toEqual([
      expectedPlan("agents-core", ["src/agents/openai-transport-stream.base.test.ts"]),
    ]);
    for (const [target, config] of [
      ["src/auto-reply/reply/dispatch-from-config.test.ts", "auto-reply"],
      ["src/auto-reply/reply/dispatch-from-config.tts-stream.test.ts", "infra"],
    ] as const) {
      expect(planRuns([target])).toEqual([expectedPlan(config, [target])]);
    }
  });

  it("expands a test filename prefix into standalone sibling suites", () => {
    expect(planRuns(["src/agents/openai-transport-stream"])).toEqual([
      expectedPlan("agents-core", [
        "src/agents/openai-transport-stream.base.test.ts",
        "src/agents/openai-transport-stream.deepseek-and-shaping.test.ts",
        "src/agents/openai-transport-stream.failed-sse.test.ts",
        "src/agents/openai-transport-stream.replay-and-tools.test.ts",
      ]),
    ]);
  });

  it.each(["OPENCLAW_VITEST_MAX_WORKERS", "OPENCLAW_TEST_WORKERS"])(
    "caps project-level parallelism for conservative %s",
    (key) => expect(resolveParallelFullSuiteConcurrency(58, { [key]: "1" })).toBe(1),
  );

  it.each([
    ["02", 2],
    ["1.5", null],
  ] as const)("keeps worker and project override policy aligned for %j", (value, expected) => {
    const host = {
      cpuCount: 16,
      totalMemoryBytes: 128 * 1024 ** 3,
      freeMemoryBytes: 32 * 1024 ** 3,
    };
    for (const key of ["OPENCLAW_VITEST_MAX_WORKERS", "OPENCLAW_TEST_WORKERS"]) {
      const env = { [key]: value };
      const worker = () => resolveLocalVitestScheduling(env, host).maxWorkers;
      const projects = () => resolveParallelFullSuiteConcurrency(58, env, host);
      if (expected === null) {
        const error = `${key} must be a positive integer; got: ${value}`;
        expect(worker).toThrow(error);
        expect(projects).toThrow(error);
      } else {
        expect(worker()).toBe(expected);
        expect(projects()).toBe(expected);
      }
    }
  });

  it("keeps explicit project-level parallelism authoritative", () => {
    expect(
      resolveParallelFullSuiteConcurrency(58, {
        GITHUB_ACTIONS: "true",
        OPENCLAW_TEST_PROJECTS_PARALLEL: "3",
        OPENCLAW_VITEST_MAX_WORKERS: "1",
      }),
    ).toBe(3);
  });

  it("uses the global host worker budget for full-suite project parallelism", () => {
    expect(
      resolveParallelFullSuiteConcurrency(
        58,
        {
          OPENCLAW_TEST_PROJECTS_LEAF_SHARDS: "1",
        },
        {
          cpuCount: 8,
          loadAverage1m: 0,
          totalMemoryBytes: 16 * 1024 ** 3,
        },
      ),
    ).toBe(2);
  });

  it("gives parallel Vitest shards separate filesystem module caches", () => {
    const specs = applyParallelVitestCachePaths(
      [
        {
          config: "test/vitest/vitest.gateway.config.ts",
          env: { KEEP_ME: "1" },
        },
        {
          config: "test/vitest/vitest.gateway-server.config.ts",
          env: {},
        },
      ],
      {
        cwd: "/repo",
        env: {},
      },
    );

    const firstEnv = specs[0]?.env;
    expect(firstEnv?.KEEP_ME).toBe("1");
    const paths = specs.map((spec) => spec.env.OPENCLAW_VITEST_FS_MODULE_CACHE_PATH);
    expect(new Set(paths).size).toBe(2);
    for (const cachePath of paths) {
      expect(cachePath?.replaceAll("\\", "/")).toMatch(
        /^\/repo\/\.cache\/vitest\/slots\/[a-f\d]+\/0$/u,
      );
    }
  });

  it("routes non-test helper file targets to importing tests inside the routed suites", () => {
    const tempDir = tempDirs.make("openclaw-helper-routing-");
    const helper = "src/gateway/gateway-connection.test-mocks.ts";
    fs.mkdirSync(path.join(tempDir, "src/gateway"), { recursive: true });
    fs.mkdirSync(path.join(tempDir, "src/tui"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, helper), "export const fixture = 1;\n");
    fs.writeFileSync(
      path.join(tempDir, "src/gateway/call.test.ts"),
      'import { fixture } from "./gateway-connection.test-mocks.js";\nvoid fixture;\n',
    );
    fs.writeFileSync(
      path.join(tempDir, "src/tui/gateway-chat.connection.test.ts"),
      'import { fixture } from "../gateway/gateway-connection.test-mocks.js";\nvoid fixture;\n',
    );

    expect(planRuns([helper], tempDir)).toEqual([
      expectedPlan("gateway", ["src/gateway/call.test.ts"]),
      expectedPlan("tui", ["src/tui/gateway-chat.connection.test.ts"]),
    ]);
  });

  it("routes direct and transitive extension helper importers to the owning config", () => {
    const helper = "extensions/memory-core/src/memory/test-runtime-mocks.ts";
    const plans = planRuns([helper]);

    expect(plans).toEqual([
      expectedPlan(
        "extension-database-workers",
        expect.arrayContaining([
          "extensions/memory-core/src/memory/manager.fts-only-reindex.test.ts",
          "extensions/memory-core/src/memory/manager-session-update-race.test.ts",
        ]),
      ),
    ]);
    expect(plans[0]?.includePatterns).not.toContain(helper);
  });

  it("routes top-level test helpers to importing repo tests", () => {
    const plans = planRuns(["test/helpers/temp-dir.ts"]);
    const planFiles = plans.map((plan) => plan.includePatterns ?? plan.forwardedArgs);
    const expandedFiles = planFiles.flat();

    expect(expandedFiles).toContain("test/helpers/temp-dir.test.ts");
    expect(expandedFiles).not.toContain("test/helpers/temp-dir.ts");
    expect(expandedFiles.filter((file) => !file.endsWith(".test.ts"))).toEqual([]);

    const directImporterTests: string[] = JSON.parse(
      execNodeEvalSync(
        String.raw`import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { createNativeTypeScriptParser } from ${JSON.stringify(new URL("../../scripts/lib/native-typescript.mts", import.meta.url).href)};
const scanRoots = ["src", "test", "ui", "extensions", "packages"];
const grep = spawnSync("git", ["grep", "-l", "--fixed-strings", "helpers/temp-dir", "--", ...scanRoots], { encoding: "utf8" });
assert.equal(grep.status, 0);
using parser = createNativeTypeScriptParser();
const candidates = grep.stdout.split("\n").map((line) => line.trim())
  .filter((file) => file.endsWith(".test.ts") && !file.endsWith(".live.test.ts"));
const directImporterTests = parser.parseSourceFiles(
  candidates.map((fileName) => ({ fileName, text: fs.readFileSync(fileName, "utf8") })),
).flatMap((sourceFile) => {
  const file = path.relative(process.cwd(), sourceFile.fileName).replaceAll("\\", "/");
  // Static imports belong to source/module statements, not test bodies.
  const hasHelperImport = (statements) => statements.some((statement) => {
    if (ts.isModuleDeclaration(statement) && statement.body) {
      const body = statement.body;
      return hasHelperImport(ts.isModuleBlock(body) ? body.statements : [body]);
    }
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return false;
    const specifier = statement.moduleSpecifier;
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith(".")) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier.text));
      return resolved.replace(/\.(?:js|ts)$/u, "") === "test/helpers/temp-dir";
    }
    return false;
  });
  return hasHelperImport(sourceFile.statements) ? [file] : [];
});
console.log(JSON.stringify(directImporterTests));`,
        { imports: ["./scripts/tsx.mjs"] },
      ),
    );
    expect(directImporterTests.length).toBeGreaterThan(0);
    expect(directImporterTests.filter((file) => !expandedFiles.includes(file))).toEqual([]);

    expect(plans.length).toBeGreaterThan(1);
    expect(new Set(expandedFiles).size).toBe(expandedFiles.length);
    for (const files of planFiles) {
      expect(files).toEqual([...files].toSorted((left, right) => left.localeCompare(right)));
    }

    for (const plan of plans) {
      expect(plan.watchMode).toBe(false);
      for (const file of plan.includePatterns ?? plan.forwardedArgs) {
        const config =
          plan.config === "test/vitest/vitest.e2e.config.ts" &&
          packageContractTestFiles.includes(file)
            ? "test/vitest/vitest.package-contract.config.ts"
            : plan.config === "test/vitest/vitest.gateway.config.ts" &&
                gatewayDatabaseWorkerTestFiles.includes(file)
              ? "test/vitest/vitest.gateway-database-workers.config.ts"
              : plan.config === "test/vitest/vitest.gateway.config.ts" &&
                  isGatewayServerTestFile(file)
                ? "test/vitest/vitest.gateway-server.config.ts"
                : plan.config;
        expect(planRuns([file])).toEqual([
          expectedPlan(
            config,
            plan.includePatterns ? [file] : null,
            plan.forwardedArgs.includes(file) ? [file] : [],
          ),
        ]);
      }
    }
  });

  it.each([
    ["src/commands/models.set.e2e.test.ts"],
    [
      "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts",
      "src/commands/models.set.e2e.test.ts",
    ],
    [
      "src/commands/models.set.e2e.test.ts",
      "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts",
    ],
  ])("keeps mixed E2E targets in one owner in input order: %j", (...targets) => {
    expect(planRuns(targets)).toEqual([expectedPlan("e2e", null, targets)]);
  });

  it.each([
    "test/e2e/qa-lab/runtime/package-openclaw-for-docker.e2e.test.ts",
    "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts",
  ])("routes %s without private-QA E2E setup", (target) => {
    expect(planRuns([target])).toEqual([expectedPlan("package-contract", null, [target])]);
  });

  it.each([
    ["test/vitest/vitest.package-contract.config.ts", "test/vitest/vitest.e2e.config.ts"],
    ["test/vitest/vitest.e2e.config.ts", "test/vitest/vitest.package-contract.config.ts"],
  ])("coalesces package config into the whole E2E owner: %j", (...configs) => {
    expect(planRuns(configs)).toEqual([expectedPlan("e2e", null)]);
  });

  it("retains selected project identities for native listing", () => {
    const args = ["list", "--project", "package-contract", "--filesOnly"];
    expect(
      planRuns([
        "test/vitest/vitest.e2e.config.ts",
        "test/vitest/vitest.package-contract.config.ts",
        "--",
        ...args,
      ]),
    ).toEqual([expectedPlan("e2e", null, args), expectedPlan("package-contract", null, args)]);
  });

  it("retains the package project when listing mixed file targets", () => {
    const packaged = "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts";
    const ordinary = "src/commands/models.set.e2e.test.ts";
    const args = ["list", "--project", "package-contract", "--filesOnly"];
    expect(planRuns([packaged, ordinary, "--", ...args])).toEqual([
      expectedPlan("package-contract", [packaged], args),
      expectedPlan("e2e", [ordinary], args),
    ]);
  });

  it("keeps native listing out of mixed-suite watch planning", () => {
    const args = ["list", "--watch", "--filesOnly"];
    expect(
      planRuns([
        "test/vitest/vitest.unit-fast.config.ts",
        "test/vitest/vitest.unit-fast-isolated.config.ts",
        "--",
        ...args,
      ]),
    ).toEqual([
      expectedPlan("unit-fast", null, args),
      expectedPlan("unit-fast-isolated", null, args),
    ]);
  });

  it.each([
    "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts",
    "src/commands/models.set.e2e.test.ts",
  ])("keeps whole E2E config scope when also selecting %s", (target) => {
    expect(planRuns(["test/vitest/vitest.e2e.config.ts", target])).toEqual([
      expectedPlan("e2e", null),
    ]);
  });

  it.each([true, false])(
    "expands a package config within mixed E2E files in input order (packageFirst=%s)",
    (packageFirst) => {
      const config = "test/vitest/vitest.package-contract.config.ts";
      const packages = [
        "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts",
        "test/e2e/qa-lab/runtime/package-openclaw-for-docker.e2e.test.ts",
      ];
      const ordinary = "src/commands/models.set.e2e.test.ts";
      expect(planRuns(packageFirst ? [config, ordinary] : [ordinary, config])).toEqual([
        expectedPlan("e2e", null, packageFirst ? [...packages, ordinary] : [ordinary, ...packages]),
      ]);
    },
  );

  it.each([
    { name: "ordinary E2E path", tail: ["src/commands/models.set.e2e.test.ts"], runtime: true },
    {
      name: "Docker package with ordinary E2E path",
      target: "test/e2e/qa-lab/runtime/package-openclaw-for-docker.e2e.test.ts",
      tail: ["src/commands/models.set.e2e.test.ts"],
      runtime: true,
    },
    { name: "substring", tail: ["models.set"], runtime: true },
    { name: "command-shaped substring", tail: ["run"], runtime: true },
    {
      name: "exclude operand",
      tail: ["--exclude", "src/commands/models.set.e2e.test.ts"],
      runtime: false,
    },
    {
      name: "name-pattern operand",
      tail: ["-t", "src/commands/models.set.e2e.test.ts"],
      runtime: false,
    },
  ])(
    "preserves package file selection with native $name",
    ({ tail, runtime, target = "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts" }) => {
      expect(planRuns([target, "--", ...tail])).toEqual([
        expectedPlan(runtime ? "e2e" : "package-contract", null, [...tail, target]),
      ]);
    },
  );

  it.each([
    [],
    ["packages/sdk/src/app-sdk-external-boundary.e2e.test.ts"],
    ["test/e2e/qa-lab/runtime/package-openclaw-for-docker.e2e.test.ts"],
  ])("keeps an explicit package config bounded under a native substring filter: %j", (...files) => {
    const config = "test/vitest/vitest.package-contract.config.ts";
    expect(planRuns([config, ...files, "--", "models.set"])).toEqual([
      expectedPlan("package-contract", null, ["models.set"]),
    ]);
  });

  it("keeps a plugin browser directory scoped within its UI project", () => {
    const target = "extensions/workboard/browser";
    expect(planRuns([target])).toEqual([expectedPlan("ui", [`${target}/**/*.test.ts`])]);
  });

  it("keeps docs-only changed runs empty instead of widening to the full suite", () => {
    const changedPaths = ["docs/help/testing.md", "AGENTS.md"];

    expect(changedPlan(changedPaths)).toEqual({
      mode: "targets",
      targets: [],
    });
    expect(changedArgs(["--changed=origin/main"], process.cwd(), () => changedPaths)).toStrictEqual(
      [],
    );
    expect(changedPlans(changedPaths)).toStrictEqual([]);
  });

  it("routes bundled plugin manifest changes through the docs config audit", () => {
    expect(changedPlan(["extensions/voice-call/openclaw.plugin.json"])).toEqual({
      mode: "targets",
      targets: [
        "extensions/voice-call/openclaw.plugin.json",
        "src/config/docs-config-examples.test.ts",
      ],
    });
  });

  it.each([
    {
      changedPath: "scripts/setup-auth-system.sh",
      targets: ["test/scripts/auth-monitor.test.ts"],
    },
    {
      changedPath: ".github/actions/setup-node-env/dependency-fingerprint.mjs",
      targets: [
        "test/scripts/ci-workflow-guards.test.ts",
        "test/scripts/setup-node-env-dependency-fingerprint.test.ts",
      ],
    },
  ])("routes $changedPath changes to focused tooling tests", ({ changedPath, targets }) => {
    const changedPaths = [changedPath];

    expect(changedPlan(changedPaths)).toEqual({
      mode: "targets",
      targets,
    });
    expect(changedPlans(changedPaths)).toEqual([expectedPlan("tooling", targets)]);
  });

  it.each([false, true])(
    "selects Testbox preparation for gate changes with boundedOwners=%s",
    (boundedOwners) => {
      const plan = changedPlan(["scripts/pr-lib/gates.sh"], { boundedOwners });
      const target = "test/scripts/pr-prepare-testbox.test.ts";

      expect(plan.targets).toContain(target);
      if (boundedOwners) {
        expect(plan.ownerTargets).toContain(target);
      }
    },
  );

  describe.each(["scripts/pr", "scripts/pr-lib/gates.sh"])("%s wrapper coverage", (source) => {
    it.each([false, true])("selects every partition with boundedOwners=%s", (boundedOwners) => {
      const plan = changedPlan([source], { boundedOwners });
      const targets = [
        "test/scripts/pr-wrapper-workflow.test.ts",
        "test/scripts/pr-wrapper-anchor.test.ts",
        "test/scripts/pr-wrapper-dependencies.test.ts",
      ];

      expect(plan.targets).toEqual(expect.arrayContaining(targets));
      if (boundedOwners) {
        expect(plan.ownerTargets).toEqual(expect.arrayContaining(targets));
      }
    });
  });

  it("keeps core test-only changes on their owning test lane", () => {
    const changedPaths = ["src/auto-reply/reply/commands-approve.test.ts"];

    expect(changedPlans(changedPaths)).toEqual([
      expectedPlan("auto-reply", ["src/auto-reply/reply/commands-approve.test.ts"]),
    ]);
  });

  it("routes extension-facing core contract changes and supports broad extension opt-in", () => {
    const changedPaths = ["src/plugin-sdk/core.ts"];
    const plans = changedPlans(changedPaths);
    const targetArgs = changedArgs(["--changed=origin/main"], process.cwd(), () => changedPaths);

    expect(targetArgs).toEqual(["src/plugin-sdk/core.test.ts"]);
    expect(
      changedArgs(["--changed=origin/main"], process.cwd(), () => changedPaths, {
        env: { OPENCLAW_TEST_CHANGED_BROAD: "1" },
      }),
    ).toEqual(["src/plugin-sdk/core.test.ts", "extensions"]);
    expect(plans[0]).toEqual(expectedPlan("plugin-sdk", ["src/plugin-sdk/core.test.ts"]));
    expect(plans).toHaveLength(1);
  });

  it("keeps extension production changes on the owning extension lane", () => {
    const changedPaths = ["extensions/discord/src/monitor/message-handler.ts"];

    expect(changedPlans(changedPaths)).toEqual([
      expectedPlan("extension-discord", [
        "extensions/discord/src/channel-actions.contract.test.ts",
        "extensions/discord/src/channel.message-adapter.test.ts",
        "extensions/discord/src/channel.test.ts",
        "extensions/discord/src/monitor/message-handler.bot-self-filter.test.ts",
        "extensions/discord/src/monitor/message-handler.queue.test.ts",
        "extensions/discord/src/monitor/provider.skill-dedupe.test.ts",
        "extensions/discord/src/monitor/provider.test.ts",
      ]),
      expectedPlan("extension-database-workers", [
        "extensions/discord/src/durable-delivery.test.ts",
      ]),
    ]);
  });

  it("splits mixed core and extension targets into separate vitest runs", () => {
    expect(
      planRuns([
        "src/config/config-misc.test.ts",
        "extensions/discord/src/monitor/message-handler.preflight.test.ts",
        "-t",
        "mention",
      ]),
    ).toEqual([
      expectedPlan("runtime-config", ["src/config/config-misc.test.ts"], ["-t", "mention"]),
      expectedPlan(
        "extension-discord",
        ["extensions/discord/src/monitor/message-handler.preflight.test.ts"],
        ["-t", "mention"],
      ),
    ]);
  });

  it("writes scoped include files for routed extension runs", () => {
    const [spec] = runSpecs(["extensions/discord/src/monitor/message-handler.preflight.test.ts"]);

    expect(spec?.pnpmArgs).toEqual([
      ...VITEST_NODE_PREFIX,
      "run",
      "--config",
      "test/vitest/vitest.extension-discord.config.ts",
    ]);
    expect(spec?.includePatterns).toEqual([
      "extensions/discord/src/monitor/message-handler.preflight.test.ts",
    ]);
    expect(spec?.includeFilePath).toContain("openclaw-vitest-include-");
    expect(spec?.env.OPENCLAW_VITEST_INCLUDE_FILE).toBe(spec?.includeFilePath);
  });

  it.each([
    ["src/not-a-real-openclaw-test.test.ts", "path-does-not-exist"],
    ["src/**/not-a-real-openclaw-test.test.ts", "glob-matched-no-files"],
  ])("rejects unmatched target %s", (target, reason) => {
    expect(unmatchedTargets([target])).toEqual([{ target, reason }]);
  });

  it("rejects explicit non-test file targets with no sibling tests", () => {
    const tempDir = tempDirs.make("openclaw-test-targets-");
    fs.mkdirSync(path.join(tempDir, "src", "lonely"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "src", "lonely", "runtime.ts"), "export {};\n");

    expect(unmatchedTargets(["src/lonely/runtime.ts"], tempDir)).toEqual([
      {
        target: "src/lonely/runtime.ts",
        reason: "target-matched-no-test-files",
        includePattern: "src/lonely/**/*.test.ts",
      },
    ]);
  });

  it("accepts explicit untracked test files that exist on disk", () => {
    const tempDir = tempDirs.make("openclaw-test-targets-");
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "src", "new.test.ts"), "test('new', () => {});\n");

    expect(unmatchedTargets(["src/new.test.ts"], tempDir)).toEqual([]);
  });

  it("accepts explicit Vitest config targets routed as whole config runs", () => {
    expect(unmatchedTargets(["test/vitest/vitest.contracts-channel-surface.config.ts"])).toEqual(
      [],
    );
  });

  it("accepts sentinel targets routed as whole config runs", () => {
    expect(unmatchedTargets(["ui/src/test-helpers/control-ui-e2e.ts"])).toEqual([]);
  });

  it("skips channel contract configs with no matching external include patterns", () => {
    const tempDir = tempDirs.make("openclaw-contract-include-");
    const includeFile = path.join(tempDir, "include.json");
    fs.writeFileSync(
      includeFile,
      JSON.stringify([
        "src/channels/plugins/contracts/surfaces-only.registry-backed-shard-b.contract.test.ts",
      ]),
      "utf8",
    );

    const specs = runSpecs(
      [
        "test/vitest/vitest.contracts-channel-surface.config.ts",
        "test/vitest/vitest.contracts-channel-config.config.ts",
        "test/vitest/vitest.contracts-channel-registry.config.ts",
        "test/vitest/vitest.contracts-channel-session.config.ts",
      ],
      {
        baseEnv: { OPENCLAW_VITEST_INCLUDE_FILE: includeFile },
      },
    );

    expect(specs.map((spec) => spec.config)).toEqual([
      "test/vitest/vitest.contracts-channel-config.config.ts",
    ]);
  });

  it("rejects watch mode when a command spans multiple suites", () => {
    expect(() =>
      planRuns([
        "--watch",
        "src/config/config-misc.test.ts",
        "extensions/discord/src/monitor/message-handler.preflight.test.ts",
      ]),
    ).toThrow("watch mode with mixed test suites is not supported");
  });
});
