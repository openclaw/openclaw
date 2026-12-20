import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { buildChildEnv } from "../../scripts/ci-run-node-test-shard.mts";
import { createChangedNodeTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import { routeBoatNodeTestJobs } from "../../scripts/lib/ci-node-test-capacity.mts";
import { nodeTestVolumeEnvironment } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import * as inventoryOwner from "../../scripts/lib/ci-node-test-inventory.mts";
import {
  createNodeTestShardBundles,
  createNodeTestVolumeBaseline,
  hasCompleteStartupCorpusCoverage,
  resolveStartupCorpusTestFiles,
  createSelectedNodeTestShardBundles,
  storageModuleWorkFloor,
  type CompactNodeTestShard,
  type NodeTestVolumeContext,
  type NodeTestShard,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { isRuntimeTestFileIncluded } from "../../scripts/lib/ci-runtime-test-eligibility.mts";
import {
  createCompactSplitTimingGeneration,
  estimateVitestTestFileSeconds,
  parseCompactSplitTimingKey,
} from "../../scripts/lib/vitest-shard-metadata.mts";
import { withEnv } from "../../src/test-utils/env.js";
import { startupCorpusTestFiles } from "../vitest/vitest.startup-corpus-paths.mjs";
import { createChangedNodeTestShards as changedOwnerTests } from "./ci-changed-node-test-plan.test-support.js";

it("retains the original eligible denominator across selected subsets and runtime copies", () => {
  const config = "test/vitest/vitest.gateway-database-workers.config.ts";
  const files = [
    "src/gateway/session-message-events.history-worker.test.ts",
    "src/gateway/board-http.test.ts",
  ];
  const siblingConfig = "test/vitest/vitest.gateway-server-isolated.config.ts";
  const sibling = "src/gateway/gateway.prompt-cache.test.ts";
  const eligibility = {
    changedPaths: [...files, sibling],
    includeReleaseOnlyRuntimeTests: false,
    includePrExemptRuntimeTests: false,
  };
  const volumeContext: NodeTestVolumeContext = {
    revision: "a".repeat(40),
    runtimePolicy: "dual-all" as const,
    eligibility,
    fullPlan: createNodeTestVolumeBaseline({
      ...eligibility,
      runnerBackend: "hybrid",
      compactMode: "pull-request",
      includeReleaseOnlyPluginShards: false,
      includeReleaseOnlyToolingShards: false,
      includeProofTests: false,
    }),
  };
  const eligible = (name: string) =>
    inventoryOwner
      .listNodeTestConfigFiles(name)!
      .filter((file) => isRuntimeTestFileIncluded(file, volumeContext.eligibility));
  expect(eligible(config)).not.toContain("src/gateway/gateway-auth-recovery.test.ts");
  const volumes = files.map((file) => {
    const jobs = createSelectedNodeTestShardBundles([file, sibling], {
      runnerBackend: "hybrid",
      includeReleaseOnlyRuntimeTests: true,
      includePrExemptRuntimeTests: true,
      volumeContext,
    })!;
    expect(jobs.flatMap(planFiles).toSorted()).toEqual([file, sibling].toSorted());
    const entries = jobs.flatMap((job) =>
      job.groups.flatMap((group) => group.volume?.entries ?? []),
    );
    expect(
      entries.filter((entry) => entry.config === siblingConfig).map((entry) => entry.full?.count),
    ).toEqual([eligible(siblingConfig).length, eligible(siblingConfig).length]);
    return entries.filter((entry) => entry.config === config);
  });
  for (const entries of volumes) {
    expect(entries.map((entry) => entry.runtime).toSorted()).toEqual(["bun", "node"]);
    for (const entry of entries) {
      const expected = eligible(config).filter(
        (file) =>
          entry.runtime === "node" || file !== "src/gateway/session-database-retention.test.ts",
      );
      expect(entry.full).toMatchObject({
        count: expected.length,
        digest: createHash("sha256").update(JSON.stringify(expected.toSorted())).digest("hex"),
      });
      expect(entry.selected?.count).toBe(1);
    }
  }
  for (const runtime of ["node", "bun"]) {
    expect(volumes[0]!.find((entry) => entry.runtime === runtime)!.full!.id).toBe(
      volumes[1]!.find((entry) => entry.runtime === runtime)!.full!.id,
    );
  }
  expect(volumes[0]![0]!.full!.id).not.toBe(volumes[0]![1]!.full!.id);
});

it("separates scenario identity from worker-only split profiles", () => {
  const first = nodeTestVolumeEnvironment({ OPENCLAW_VITEST_MAX_WORKERS: "8", SCENARIO: "a" }, [
    "SCENARIO",
  ]);
  const split = nodeTestVolumeEnvironment({ OPENCLAW_VITEST_MAX_WORKERS: "2", SCENARIO: "a" }, [
    "SCENARIO",
  ]);
  const other = nodeTestVolumeEnvironment({ OPENCLAW_VITEST_MAX_WORKERS: "2", SCENARIO: "b" }, [
    "SCENARIO",
  ]);
  expect(first.semantic).toBe(split.semantic);
  expect(first.admitted).not.toBe(split.admitted);
  expect(split.semantic).not.toBe(other.semantic);
  const scenarioOptions = '--conditions="scenario  --max-old-space-size=1234" --trace-warnings';
  const withHeap =
    '--conditions="scenario  --max-old-space-size=1234" --max-old-space-size=8192 --trace-warnings';
  const original = nodeTestVolumeEnvironment({ NODE_OPTIONS: scenarioOptions });
  const resources = nodeTestVolumeEnvironment({
    NODE_OPTIONS: withHeap,
    OPENCLAW_VITEST_WORKER_CACHE: "1",
  });
  expect(resources.semantic).toBe(original.semantic);
  expect(resources.admitted).not.toBe(original.admitted);
});

const preparedWorkspace = "src/node-host/node-worker-prepared-workspace.test.ts";
const preparedCompanion = "src/cli/update-cli/update-repair-cancellation.test.ts";
const planFiles = (
  job: Pick<NodeTestShard, "includePatterns" | "groups"> & { targets?: string[] },
) => [
  ...(job.includePatterns ?? job.targets ?? []),
  ...(job.groups ?? []).flatMap((group) => group.includePatterns ?? []),
];

it("projects selected owners when unrelated work exceeds full-plan capacity", () => {
  withEnv({ OPENCLAW_CI_TEST_RUNTIME_POLICY: "node" }, () => {
    const target = "src/config/config-startup-corpus.test.ts";
    const options = {
      runnerBackend: "blacksmith",
      compactNodeJobCap: 1,
      includeReleaseOnlyRuntimeTests: true,
      includePrExemptRuntimeTests: true,
    };
    expect(() =>
      createNodeTestShardBundles({
        ...options,
        compactMode: "pull-request",
        changedPaths: [target],
        includeReleaseOnlyPluginShards: false,
        includeProofTests: false,
      }),
    ).toThrow(/exceeds .* jobs/u);
    const selected = expectDefined(
      createSelectedNodeTestShardBundles([target], options),
      "selected startup owner",
    );
    expect(selected).toHaveLength(1);
    expect(selected.flatMap(planFiles)).toEqual([target]);
    expect(selected[0]?.pretestBuildMode).toBe("runtime");
    expect(selected[0]?.groups[0]?.configs).toEqual([
      "test/vitest/vitest.runtime-config.config.ts",
    ]);
  });
});

it.each(["blacksmith", "hybrid", "boat"] as const)(
  "retains measured storage work when selecting one file on %s",
  (runnerBackend) => {
    const target = "src/setup-inference/setup-inference-activate.test.ts";
    const jobs = expectDefined(
      createSelectedNodeTestShardBundles([target], { runnerBackend }),
      "measured storage selection",
    );
    expect(jobs.flatMap(planFiles)).toEqual([target]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.predictedSeconds).toBeGreaterThanOrEqual(90);
    expect(jobs[0]?.predictedTestSeconds).toBeGreaterThanOrEqual(90);
  },
);

it("does not charge an unselected storage file's measured work", () => {
  const target = "src/infra/sqlite-worker-client.test.ts";
  const jobs = expectDefined(
    createSelectedNodeTestShardBundles([target], { runnerBackend: "hybrid" }),
    "narrow storage selection",
  );
  expect(jobs.flatMap(planFiles)).toEqual([target]);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.predictedSeconds).toBeLessThan(90);
});

it("retains measured storage work after bounding a large changed-test plan", async () => {
  const target = "src/setup-inference/setup-inference-activate.test.ts";
  const targets = [
    ...expectDefined(
      inventoryOwner.listNodeTestVolumeConfigFiles("test/vitest/vitest.infra.config.ts"),
      "infrastructure inventory",
    )
      .filter((file) => file !== target)
      .slice(0, 100),
    target,
  ];
  const options = {
    runnerBackend: "hybrid",
    includeReleaseOnlyRuntimeTests: true,
    includePrExemptRuntimeTests: true,
  };
  const group = {
    shard_name: "core-runtime-infra-storage-state",
    configs: ["test/vitest/vitest.infra.config.ts"],
    includePatterns: targets,
    requiresDist: false,
    runner: "blacksmith-32vcpu-ubuntu-2404",
  };
  const predictedSeconds = Math.ceil(
    Math.max(
      targets.reduce((seconds, file) => seconds + estimateVitestTestFileSeconds(file), 0),
      storageModuleWorkFloor(group, options.runnerBackend),
    ),
  );
  const original: CompactNodeTestShard[] = [
    {
      checkName: "checks-node-changed-storage-state",
      shardName: "changed-storage-state",
      requiresDist: false,
      runner: group.runner,
      planConcurrency: 1,
      predictedSeconds,
      predictedTestSeconds: predictedSeconds,
      groups: [group],
    },
  ];
  expect(
    original.find((job) => planFiles(job).includes(target))?.predictedTestSeconds,
  ).toBeGreaterThan(150);
  const selection = vi
    .spyOn(
      await import("../../scripts/lib/ci-node-test-plan.mts"),
      "createSelectedNodeTestShardBundles",
    )
    .mockReturnValue(original);
  try {
    const bounded = expectDefined(
      createChangedNodeTestShards(targets, { ...options, selectedTestTargets: targets }),
      "bounded changed plan",
    );
    expect(selection).toHaveBeenCalled();
    expect(bounded.flatMap(planFiles).toSorted()).toEqual(targets.toSorted());
    const owner = expectDefined(
      bounded.find((job) => planFiles(job).includes(target)),
      "measured file owner",
    );
    expect(owner.predictedSeconds).toBeGreaterThanOrEqual(90);
    expect(owner.predictedTestSeconds).toBeGreaterThanOrEqual(90);
    expect(owner.predictedTestSeconds).toBeLessThanOrEqual(150);
  } finally {
    selection.mockRestore();
  }
});

it.each([
  ["src/commands/doctor-auth-canonical-api-key-alias.test.ts", undefined],
  ["src/config/config-startup-corpus.test.ts", "runtime"],
] as const)("plans the build required by the selected suite %s", (target, mode) => {
  const jobs = expectDefined(
    createSelectedNodeTestShardBundles([target], {
      runnerBackend: "github",
      includeReleaseOnlyRuntimeTests: true,
      includePrExemptRuntimeTests: true,
    }),
    "qualified compact selection",
  );

  expect(jobs).toHaveLength(1);
  expect(jobs.flatMap(planFiles)).toEqual([target]);
  expect(jobs[0]?.pretestBuildMode).toBe(mode);
});

it("retains canonical capacity and exact scope for a compact selection", () => {
  const targets = [
    "src/agents/embedded-agent-runner/effective-tool-policy.test.ts",
    "src/gateway/client-callsites.guard.test.ts",
    "src/gateway/mcp-app-extension-runtime.test.ts",
    "src/agents/cli-runner.helpers.test.ts",
  ];
  const full = createNodeTestShardBundles({
    runnerBackend: "hybrid",
    changedPaths: targets,
    includeReleaseOnlyPluginShards: false,
    includeProofTests: false,
    compactMode: "pull-request",
  });
  const selected = expectDefined(
    createSelectedNodeTestShardBundles(targets, { runnerBackend: "hybrid" }),
    "qualified compact selection",
  );
  expect(
    selected
      .flatMap((job) => job.groups.flatMap((group) => group.includePatterns ?? []))
      .toSorted(),
  ).toEqual(targets.toSorted());
  for (const job of selected) {
    expect(job.requiresDist).toBe(false);
    expect([1, 2]).toContain(job.planConcurrency);
    for (const group of job.groups) {
      const original = expectDefined(
        full.find((owner) => owner.groups.some((entry) => entry.shard_name === group.shard_name)),
        "canonical compact owner",
      );
      expect(job.planConcurrency).toBeLessThanOrEqual(original.planConcurrency ?? 1);
      expect(job.runner).toBe(
        job.planConcurrency === 1
          ? "blacksmith-16vcpu-ubuntu-2404"
          : "blacksmith-32vcpu-ubuntu-2404",
      );
      expect(
        group.env?.OPENCLAW_VITEST_MAX_WORKERS ??
          job.env?.OPENCLAW_VITEST_MAX_WORKERS ??
          String(group.fallbackMaxWorkers ?? (job.planConcurrency === 2 ? 2 : undefined)),
        `${job.checkName}/${group.shard_name}`,
      ).toBe("2");
    }
  }
});

it("maps unaffected Boat plans without changing hybrid groups, packing, or timings", () => {
  const compilerTargets = [
    "test/scripts/run-vitest-bounded.test.ts",
    "test/scripts/run-vitest-state-cleanup.test.ts",
    "test/scripts/vitest-worker-artifacts.test.ts",
    "test/scripts/test-projects-empty-native.test.ts",
  ];
  const targets = [
    "src/gateway/mcp-app-extension-runtime.test.ts",
    "src/agents/cli-runner.helpers.test.ts",
    ...compilerTargets,
  ];
  const expectedCapacity: Record<string, [string, number]> = {
    "blacksmith-4vcpu-ubuntu-2404": ["boat", 2],
    "blacksmith-8vcpu-ubuntu-2404": ["boat", 2],
    "blacksmith-16vcpu-ubuntu-2404": ["boat-large", 4],
    "blacksmith-32vcpu-ubuntu-2404": ["boat-xlarge", 8],
  };
  const expectedJob = <
    T extends Pick<NodeTestShard, "runner" | "checkName" | "groups" | "includePatterns">,
  >(
    job: T,
  ) => {
    const capacity = expectedCapacity[job.runner];
    const compilesWorkers = [
      ...(job.includePatterns ?? []),
      ...(job.groups ?? []).flatMap((group) => group.includePatterns ?? []),
    ].some((file) => compilerTargets.includes(file));
    const promoted =
      job.runner === "blacksmith-8vcpu-ubuntu-2404" &&
      ["checks-node-compact-large-9", "checks-node-compact-large-5"].includes(job.checkName);
    return promoted
      ? { ...job, runner: "boat-large", cpuBudget: 4 }
      : capacity
        ? {
            ...job,
            runner: capacity[0] === "boat" && compilesWorkers ? "boat-large" : capacity[0],
            cpuBudget: capacity[1],
          }
        : job;
  };
  for (const compactMode of [undefined, "pull-request", "push"] as const) {
    const options = {
      compactMode,
      includeProofTests: false,
      includeReleaseOnlyPluginShards: false,
    };
    const hybrid = createNodeTestShardBundles({ ...options, runnerBackend: "hybrid" });
    const boat = createNodeTestShardBundles({ ...options, runnerBackend: "boat" });
    for (const original of hybrid.filter((job) => !planFiles(job).includes(preparedWorkspace))) {
      expect(boat.find((job) => job.checkName === original.checkName)).toEqual(
        expectedJob(original),
      );
    }
  }
  for (const plan of [createSelectedNodeTestShardBundles, createChangedNodeTestShards]) {
    const hybrid = expectDefined(plan(targets, { runnerBackend: "hybrid" }), "hybrid selection");
    const boat = expectDefined(plan(targets, { runnerBackend: "boat" }), "Boat selection");
    expect(boat).toEqual(hybrid.map(expectedJob));
  }
});

it.each(["noncompact", "pull-request", "push", "selected", "changed"] as const)(
  "isolates prepared workspace on hosted runners in the %s plan",
  (mode) => {
    const plan = (runnerBackend: string) =>
      mode === "selected" || mode === "changed"
        ? expectDefined(
            (mode === "selected"
              ? createSelectedNodeTestShardBundles
              : createChangedNodeTestShards)([preparedWorkspace, preparedCompanion], {
              runnerBackend,
            }),
            "prepared selection",
          )
        : createNodeTestShardBundles({
            runnerBackend,
            compactMode: mode === "noncompact" ? undefined : mode,
            includeProofTests: false,
            includeReleaseOnlyPluginShards: false,
          });
    const hybrid = plan("hybrid");
    const original = expectDefined(
      hybrid.find((job) => planFiles(job).includes(preparedWorkspace)),
      "original owner",
    );
    const boat = plan("boat");
    const hosted = expectDefined(
      boat.find((job) => planFiles(job).includes(preparedWorkspace)),
      "hosted owner",
    );
    expect(boat.flatMap(planFiles).toSorted()).toEqual(hybrid.flatMap(planFiles).toSorted());
    expect(planFiles(hosted)).toEqual([preparedWorkspace]);
    expect(hosted.runner).toBe("ubuntu-24.04");
    expect(hosted.cpuBudget).toBe(original.runner === "blacksmith-32vcpu-ubuntu-2404" ? 8 : 2);
    expect(hosted.env?.OPENCLAW_VITEST_MAX_WORKERS).toBe("2");
    expect(hosted.planConcurrency).toBe(1);
    expect(hosted.timeoutMinutes).toBe(original.timeoutMinutes);
    expect(hosted.pretestBuildMode).toBe(original.pretestBuildMode);
    expect(hosted.requiresDist).toBe(original.requiresDist);
    expect(hosted.predictedSeconds).toBeUndefined();
    expect(
      boat.some(
        (job) => job.runner.startsWith("boat") && planFiles(job).includes(preparedCompanion),
      ),
    ).toBe(true);
    if (planFiles(original).length === 1) {
      expect(boat.some((job) => job.checkName === original.checkName)).toBe(false);
      expect(boat).toHaveLength(hybrid.length);
      expect(hosted.groups).toEqual(original.groups);
      expect(hosted.timing_key).toBe(original.timing_key);
      return;
    }
    const retained = expectDefined(
      boat.find((job) => job.checkName === original.checkName),
      "retained mixed owner",
    );
    expect(boat).toHaveLength(hybrid.length + 1);
    expect(retained.predictedSeconds).toBe(original.predictedSeconds);
    expect(retained.runner).toMatch(/^boat/u);
    const sourceGroup = original.groups?.find((group) =>
      group.includePatterns?.includes(preparedWorkspace),
    );
    const source = sourceGroup ?? original;
    const remaining =
      retained.groups?.find((group) => group.shard_name === sourceGroup?.shard_name) ?? retained;
    const extracted = hosted.groups?.[0] ?? hosted;
    if (sourceGroup) {
      expect(hosted.groups?.[0]?.configs).toEqual(sourceGroup.configs);
    }
    if (source.includePatterns?.length === 1) {
      expect(extracted).toEqual(source);
    } else {
      expect(extracted.timing_key).not.toBe(source.timing_key);
      expect(remaining.timing_key).not.toBe(source.timing_key);
    }
    for (const group of original.groups ?? []) {
      if (!group.includePatterns?.includes(preparedWorkspace)) {
        expect(retained.groups).toContainEqual(group);
      }
    }
  },
);

it("keeps singleton replacement and mixed workspace extraction within the existing job cap", () => {
  const owner: NodeTestShard = {
    checkName: "checks-node-workspace",
    shardName: "workspace",
    runner: "blacksmith-8vcpu-ubuntu-2404",
    configs: ["test/vitest/vitest.infra.config.ts"],
    includePatterns: [preparedWorkspace, preparedCompanion],
    requiresDist: false,
  };
  const source = [owner];
  const singleton = { ...owner, includePatterns: [preparedWorkspace], timing_key: "selected" };
  const replacement = routeBoatNodeTestJobs([singleton], 1);
  expect(replacement).toHaveLength(1);
  expect(replacement[0]).toMatchObject({
    includePatterns: [preparedWorkspace],
    timing_key: "selected",
  });
  const snapshot = JSON.stringify(source);
  expect(() => routeBoatNodeTestJobs(source, source.length)).toThrow(/exceeds.*jobs/u);
  const routed = routeBoatNodeTestJobs(source, source.length + 1);
  expect(routed.map((job) => job.includePatterns)).toEqual([
    [preparedCompanion],
    [preparedWorkspace],
  ]);
  const [retainedTiming, hostedTiming] = routed.map((job) =>
    expectDefined(parseCompactSplitTimingKey(job.timing_key!), "mixed timing generation"),
  );
  expect(retainedTiming).toMatchObject({ part: 1, expectedParts: 2, parentShardName: "workspace" });
  expect(hostedTiming).toEqual({ ...retainedTiming, part: 2 });
  expect(JSON.stringify(source)).toBe(snapshot);
  for (const [inherited, expected] of [
    ["1", "1"],
    ["2", "2"],
    ["8", "2"],
  ] as const) {
    const parents = source.map((job) =>
      Object.assign({}, job, { env: { OPENCLAW_VITEST_MAX_WORKERS: inherited } }),
    );
    const rows = routeBoatNodeTestJobs(parents);
    expect(
      rows.find((job) => job.runner === "ubuntu-24.04")?.env?.OPENCLAW_VITEST_MAX_WORKERS,
    ).toBe(expected);
    expect(
      rows.find((job) => job.runner.startsWith("boat"))?.env?.OPENCLAW_VITEST_MAX_WORKERS,
    ).toBe(inherited);
  }
});

it.each(["checks-node-compact-large-9", "checks-node-compact-large-5"])(
  "retains the existing 4-CPU physical promotion for %s",
  (checkName) => {
    const job = {
      checkName,
      shardName: checkName,
      requiresDist: false,
      runner: "blacksmith-8vcpu-ubuntu-2404",
      configs: ["test/vitest/vitest.unit-fast.config.ts"],
    };
    expect(routeBoatNodeTestJobs([job])).toEqual([{ ...job, runner: "boat-large", cpuBudget: 4 }]);
  },
);

it("retains the selected board-store memory floor without widening its CPU budget", () => {
  const targets = ["src/gateway/board-store.test.ts"];
  const hybrid = expectDefined(
    createSelectedNodeTestShardBundles(targets, { runnerBackend: "hybrid" }),
    "hybrid board-store selection",
  );
  const boat = expectDefined(
    createSelectedNodeTestShardBundles(targets, { runnerBackend: "boat" }),
    "Boat board-store selection",
  );
  expect(hybrid).toHaveLength(1);
  expect(hybrid[0]?.runner).toBe("blacksmith-16vcpu-ubuntu-2404");
  expect(boat).toEqual([{ ...hybrid[0], runner: "boat-xlarge", cpuBudget: 4 }]);
  expect(boat[0]?.groups[0]?.minTotalMemoryBytes).toBe(28 * 1024 ** 3);
});

it("shares selected serial setup within the shortest contributing timeout", () => {
  const serialTargets = [
    "src/gateway/server-methods/plugins.decisions.test.ts",
    "src/gateway/server-methods/plugins.retention.test.ts",
    "src/gateway/server-methods/plugins.runtime-owner.test.ts",
    "src/gateway/server-methods/plugins.test.ts",
    "src/gateway/server-methods/templates-add.test.ts",
    "src/gateway/server-methods/templates.test.ts",
    "src/gateway/server-plugin-reload.installed-package.test.ts",
  ];
  const targets = ["src/gateway/client-callsites.guard.test.ts", ...serialTargets];
  const selected = expectDefined(
    createSelectedNodeTestShardBundles(targets, {
      runnerBackend: "hybrid",
    }),
    "qualified serial selection",
  );
  const serial = expectDefined(
    selected.find((job) =>
      serialTargets.every((target) =>
        job.groups.some((group) => group.includePatterns?.includes(target)),
      ),
    ),
    "shared serial selection",
  );
  expect(serial).toMatchObject({
    runner: "blacksmith-32vcpu-ubuntu-2404",
    planConcurrency: 1,
  });
  expect(serial.timeoutMinutes ?? 60).toBe(60);
  for (const job of selected) {
    for (const group of job.groups) {
      const entry = {
        kind: "group" as const,
        name: group.shard_name,
        plan: { ...group, includePatterns: undefined },
      };
      expect(buildChildEnv(entry, job.env ?? {}, ".", 0).OPENCLAW_VITEST_MAX_WORKERS).toBe(
        group.configs.includes("test/vitest/vitest.gateway-methods.config.ts") ? "4" : "2",
      );
      expect(
        buildChildEnv(entry, { ...job.env, OPENCLAW_VITEST_MAX_WORKERS: "2" }, ".", 0)
          .OPENCLAW_VITEST_MAX_WORKERS,
      ).toBe("2");
      const timing = expectDefined(
        parseCompactSplitTimingKey(group.timing_key!),
        "selected group timing generation",
      );
      expect(group.timing_key).toBe(
        createCompactSplitTimingGeneration({
          configs: group.configs,
          env: group.env,
          parentShardName: timing.parentShardName,
          stripes: [group.includePatterns!],
        }).timingKeys[0],
      );
    }
  }
  expect(
    selected
      .flatMap((job) => job.groups.flatMap((group) => group.includePatterns ?? []))
      .toSorted(),
  ).toEqual(targets.toSorted());
});

describe("startup corpus coverage", () => {
  const files = startupCorpusTestFiles;
  const group = {
    shard_name: "core-runtime-config",
    configs: ["test/vitest/vitest.runtime-config.config.ts"],
    requiresDist: false,
    runner: "ubuntu-24.04",
    includePatterns: files,
    env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
  };
  it("certifies only the selected tier and directly edited startup cells", () => {
    const regular = "src/config/config-startup-corpus.test.ts";
    const changed = "src/config/state-startup-corpus.part-2.test.ts";
    const options = { includeReleaseOnlyRuntimeTests: false };
    expect(resolveStartupCorpusTestFiles()).toEqual(files);
    expect(resolveStartupCorpusTestFiles(options)).toEqual([regular]);
    const selected = resolveStartupCorpusTestFiles({
      ...options,
      changedPaths: [changed, "src/config/state-startup-corpus.test-support.ts"],
    });
    expect(selected).toEqual([regular, changed]);
    const shards = [{ requiresDist: false, groups: [{ ...group, includePatterns: selected }] }];
    expect(hasCompleteStartupCorpusCoverage(shards, selected)).toBe(true);
    expect(hasCompleteStartupCorpusCoverage(shards)).toBe(false);
    expect(hasCompleteStartupCorpusCoverage(shards, [])).toBe(false);
    expect(
      hasCompleteStartupCorpusCoverage(
        [{ requiresDist: false, groups: [{ ...group, includePatterns: [regular] }] }],
        selected,
      ),
    ).toBe(false);
  });
  it.each<
    { label: string } & Partial<Parameters<typeof hasCompleteStartupCorpusCoverage>[0][number]>
  >([
    { label: "unknown full config", groups: [{ ...group, includePatterns: undefined }] },
    { label: "different config", groups: [{ ...group, configs: ["vitest.config.ts"] }] },
    {
      label: "native shard",
      groups: [{ ...group, env: { OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: '["--shard=1/2"]' } }],
    },
    { label: "target precedence", groups: [group], targets: files.slice(0, 1) },
    { label: "non-admitted dist row", groups: [group], requiresDist: true },
  ])("does not certify $label", ({ label: _label, ...shard }) => {
    expect(hasCompleteStartupCorpusCoverage([{ requiresDist: false, ...shard }])).toBe(false);
  });
});

it("fails safe for raw Git paths that resemble normalized script paths", () => {
  for (const changedPath of [" scripts/changed-lanes.mts", String.raw`scripts\changed-lanes.mts`]) {
    expect(changedOwnerTests([changedPath]), changedPath).toBeNull();
  }
});
