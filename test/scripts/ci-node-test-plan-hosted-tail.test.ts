import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNodeWorkerE2eTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import { rebalanceMeasuredSerialJobs } from "../../scripts/lib/ci-measured-compact-packing.mts";
import { listWholeConfigSplitFiles } from "../../scripts/lib/ci-node-test-inventory.mts";
import {
  type CompactNodeTestShard,
  createNodeTestShardBundles,
  createNodeTestShards,
  createSelectedNodeTestShardBundles,
  packCompactNodeTestJobsToCapacity,
  packNodeTestGroups,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { isRuntimeTestFileIncluded } from "../../scripts/lib/ci-runtime-test-eligibility.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import { createCompactSplitTimingGeneration } from "../../scripts/lib/vitest-shard-metadata.mts";

const options = {
  compact: true,
  compactMode: "push",
  mainValidation: false,
  runnerBackend: "github",
  includeProofTests: true,
  includeReleaseOnlyPluginShards: false,
  includeReleaseOnlyToolingShards: false,
  includeReleaseOnlyRuntimeTests: false,
  includePrExemptRuntimeTests: true,
} as const;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function expectBoundedHostedGroups(mode: "push" | "main" | "full") {
  const mainValidation = mode === "main";
  const full = mode === "full";
  vi.stubEnv("CI", "true");
  vi.stubEnv("OPENCLAW_CI_TEST_TIMINGS", "1");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", full ? "dual-all" : "bun-all");
  const selectedOptions = full
    ? {
        ...options,
        compactMode: "pull-request" as const,
        includeReleaseOnlyToolingShards: true,
        includeReleaseOnlyRuntimeTests: true,
      }
    : mainValidation
      ? {
          ...options,
          compactMode: "pull-request" as const,
          includeProofTests: true,
          includeReleaseOnlyToolingShards: true,
          includePrExemptRuntimeTests: true,
          mainValidation: true,
        }
      : options;
  const workerRows = createNodeWorkerE2eTestShards();
  expect(workerRows).toHaveLength(2);
  expect(workerRows.every((row) => !row.requiresDist && row.planConcurrency === 1)).toBe(true);
  const totalJobCap = full ? 114 : mainValidation ? 77 : 70;
  const jobCap = full ? undefined : totalJobCap - workerRows.length;
  const owners = createNodeTestShards(selectedOptions);
  const jobs = createNodeTestShardBundles({ ...selectedOptions, compactNodeJobCap: jobCap });
  expect(jobs.filter((job) => !job.requiresDist).length + workerRows.length).toBeLessThanOrEqual(
    totalJobCap,
  );
  expect(jobs.length).toBeLessThanOrEqual(full ? 112 : mainValidation ? 90 : 69);
  if (full) {
    const dedicated = jobs.filter((job) =>
      job.groups.some((group) => group.shard_name === "core-runtime-infra-system-runtime"),
    );
    expect(dedicated).toHaveLength(1);
    expect(dedicated[0]!.groups).toHaveLength(1);
    expect(dedicated[0]!.timeoutMinutes ?? 60).toBe(60);
  }

  const toolingOwners = owners.filter(
    (owner) =>
      /^core-tooling-\d+$/u.test(owner.shardName) || owner.shardName === "agentic-cli-process",
  );
  const expectedFiles = toolingOwners.flatMap((owner) =>
    (owner.includePatterns ?? listWholeConfigSplitFiles(owner.shardName)!).map((file) =>
      JSON.stringify([owner.configs, file]),
    ),
  );
  const actualFiles: string[] = [];
  for (const job of jobs) {
    for (const group of job.groups) {
      if (
        !/^core-tooling-\d+(?:-hosted-\d+)?$/u.test(group.shard_name) &&
        !/^agentic-cli-process(?:-hosted-\d+)?$/u.test(group.shard_name)
      ) {
        continue;
      }
      const files = group.includePatterns ?? listWholeConfigSplitFiles(group.shard_name)!;
      expect(files.length).toBeGreaterThan(0);
      actualFiles.push(...files.map((file) => JSON.stringify([group.configs, file])));
      if (!mainValidation && !full) {
        expect(group.includePatterns?.length).toBeGreaterThan(0);
        expect(job.planConcurrency).toBe(1);
        expect(group.env?.OPENCLAW_VITEST_MAX_WORKERS).toBe("2");
        expect([undefined, "2"]).toContain(job.env?.OPENCLAW_VITEST_MAX_WORKERS);
        if (!group.requiresDist && group.pretestBuildMode === undefined) {
          expect(group.fallbackMaxWorkers).toBeUndefined();
          expect(group.minTotalMemoryBytes).toBeUndefined();
        }
      }
    }
  }
  // Compare multisets: a duplicate must not hide a missing retained file.
  expect(actualFiles.toSorted()).toEqual(expectedFiles.toSorted());

  for (const [ownerName, maxFiles] of [
    ["agentic-control-plane-agent-chat", 30],
    ["agentic-gateway-methods", 96],
    ["agentic-agents-support", 64],
    ["core-runtime-config", 64],
    ["agentic-commands-status-tools", 64],
    ["agentic-commands-doctor", 64],
    ["core-runtime-infra-storage-state", 64],
    ...(full
      ? ([
          ["agentic-commands-doctor-sessions-cron"],
          ["agentic-control-plane-runtime-server", 64],
          ["agentic-control-plane-runtime-state", 32],
          ["agentic-control-plane-http-plugin-ws", 32],
        ] as const)
      : []),
  ] as const) {
    const owner = owners.find((entry) => entry.shardName === ownerName)!;
    const actual: string[] = [];
    for (const job of jobs) {
      const family = job.groups.filter(
        (entry) => entry.shard_name.replace(/-hosted-\d+$/u, "") === ownerName,
      );
      expect(family.length).toBeLessThanOrEqual(1);
      for (const group of family) {
        const files = group.includePatterns!;
        expect(files, group.shard_name).toBeDefined();
        expect(files.length).toBeGreaterThan(0);
        if (maxFiles !== undefined) {
          expect(files.length).toBeLessThanOrEqual(maxFiles);
        }
        expect(group.configs).toEqual(owner.configs);
        expect(group.requiresDist).toBe(owner.requiresDist);
        expect(job.planConcurrency).toBe(1);
        if (
          ownerName !== "core-runtime-infra-storage-state" &&
          ownerName !== "agentic-agents-support" &&
          !ownerName.startsWith("agentic-commands-")
        ) {
          expect(group.env?.OPENCLAW_VITEST_MAX_WORKERS).toBe("2");
        }
        if (ownerName === "agentic-agents-support") {
          expect(group.env?.OPENCLAW_VITEST_MAX_WORKERS).toBeUndefined();
        }
        if (ownerName.startsWith("agentic-commands-")) {
          expect(Number(group.env?.OPENCLAW_VITEST_MAX_WORKERS ?? group.fallbackMaxWorkers)).toBe(
            2,
          );
        }
        if (
          (!mainValidation && ownerName === "agentic-control-plane-agent-chat") ||
          (!mainValidation &&
            !full &&
            ownerName === "agentic-gateway-methods" &&
            files.length > 32) ||
          ownerName === "agentic-commands-doctor-sessions-cron" ||
          ownerName === "agentic-control-plane-runtime-server" ||
          ownerName === "agentic-control-plane-runtime-state" ||
          ownerName === "agentic-control-plane-http-plugin-ws"
        ) {
          expect(job.groups).toHaveLength(1);
          if (full) {
            expect(job.timeoutMinutes ?? 60).toBe(60);
          }
        }
        actual.push(...files);
      }
    }
    const expected = (owner.includePatterns ?? listWholeConfigSplitFiles(ownerName)!).filter(
      (file) => isRuntimeTestFileIncluded(file, selectedOptions),
    );
    expect(actual.length, ownerName).toBeGreaterThan(0);
    expect(actual.toSorted()).toEqual(expected.toSorted());
    expect(new Set(actual).size).toBe(actual.length);
  }

  const updateJobs = jobs.filter((job) =>
    job.groups.some((group) => group.includePatterns?.includes("src/cli/update-cli.test.ts")),
  );
  expect(updateJobs).toHaveLength(1);
  const updateGroups = updateJobs[0]!.groups.filter((group) =>
    group.includePatterns?.includes("src/cli/update-cli.test.ts"),
  );
  expect(updateGroups).toHaveLength(1);
  if (full) {
    // Ordinary updater tests do not inherit packaged-runtime consumers' build.
    expect(updateGroups[0]!.pretestBuildMode).toBeUndefined();
    expect(updateGroups[0]!.includePatterns!.length).toBeGreaterThan(1);
  } else {
    expect(updateGroups[0]!.includePatterns).toEqual(["src/cli/update-cli.test.ts"]);
  }
  if (!mainValidation && !full) {
    expect(updateJobs[0]!.groups).toHaveLength(1);
  }
  return jobs;
}

it.each(["push", "main", "full"] as const)("bounds hosted groups (%s)", (mode) => {
  expectBoundedHostedGroups(mode);
});

it.each(["push", "main"] as const)("admits measured hosted workloads (%s)", (mode) => {
  // Complete parent measurements from the November 30 scheduled-main cohort.
  const measured = {
    "changed-core-runtime-infra-storage-state": 14_827,
    "changed-agentic-gateway-server-isolated": 10_285,
    "changed-agentic-gateway-methods": 5_359,
  };
  const readTimings = testTimings.readCompactGroupTimings;
  vi.spyOn(testTimings, "readCompactGroupTimings").mockImplementation((profile) => ({
    ...readTimings(profile),
    ...(profile === "github" ? measured : {}),
  }));

  const jobs = expectBoundedHostedGroups(mode);
  expect(
    jobs.reduce((seconds, job) => seconds + (job.predictedSeconds ?? 0), 0),
  ).toBeGreaterThanOrEqual(Object.values(measured).reduce((sum, seconds) => sum + seconds, 0));
  expect(jobs.every((job) => (job.predictedSeconds ?? 0) <= (job.timeoutMinutes ?? 60) * 60)).toBe(
    true,
  );
});

it("skips exchanges for incoming groups that cannot join another bin", () => {
  const canShare = vi.fn(() => false);
  expect(packNodeTestGroups(["a", "b", "anchor"], canShare, () => false)).toEqual([
    ["a"],
    ["b"],
    ["anchor"],
  ]);
  expect(canShare).toHaveBeenCalledTimes(3);
});

it("does not exchange singleton bins after direct placement rejects them", () => {
  const canShare = vi.fn(() => false);
  expect(packNodeTestGroups(["a", "b", "c"], canShare, true)).toEqual([["a"], ["b"], ["c"]]);
  expect(canShare).toHaveBeenCalledTimes(3);
});

it("exchanges eligible incoming groups in admission order", () => {
  const groups = [4, 4, 6, 6].map((seconds, index) => ({
    name: String.fromCharCode(97 + index),
    seconds,
  }));
  const bins = packNodeTestGroups(
    groups,
    (bin, group) => {
      const members = [...bin, group];
      return (
        members.reduce((sum, entry) => sum + entry.seconds, 0) <= 10 &&
        !(
          members.some((entry) => entry.name === "b") && members.some((entry) => entry.name === "c")
        )
      );
    },
    () => true,
  );
  expect(bins.map((bin) => bin.map((group) => group.name))).toEqual([
    ["a", "c"],
    ["b", "d"],
  ]);
});

it("retains a complete-generation cost when an owner is reunited", () => {
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", "bun-all");
  const owner = createNodeTestShards({
    ...options,
    compactMode: "pull-request",
    includeReleaseOnlyToolingShards: true,
  }).find((group) => group.shardName === "core-runtime-infra-network-platform");
  expect(owner).toBeDefined();
  if (!owner) {
    throw new Error("missing network-platform owner");
  }
  const files = owner.includePatterns ?? listWholeConfigSplitFiles(owner.shardName);
  expect(files?.length).toBeGreaterThan(1);
  if (!files) {
    throw new Error("missing network-platform files");
  }
  const parent = owner.timing_key ?? owner.shardName;
  const generation = createCompactSplitTimingGeneration({
    configs: owner.configs,
    env: owner.env,
    parentShardName: parent,
    stripes: [files],
  });
  const readTimings = testTimings.readCompactGroupTimings;
  vi.spyOn(testTimings, "readCompactGroupTimings").mockImplementation((profile) => ({
    ...readTimings(profile),
    ...(profile === "github"
      ? { [parent]: 20, [owner.shardName]: 20, [generation.timingKeys[0]!]: 100 }
      : {}),
  }));
  const jobs = createSelectedNodeTestShardBundles(files, {
    runnerBackend: "github",
    includePrExemptRuntimeTests: true,
  });
  expect(jobs).not.toBeNull();
  expect(
    jobs?.flatMap((job) => job.groups.flatMap((group) => group.includePatterns ?? [])).toSorted(),
  ).toEqual(files.toSorted());
  expect(
    jobs?.reduce((seconds, job) => seconds + (job.predictedSeconds ?? 0), 0),
  ).toBeGreaterThanOrEqual(100);
});

it("rejects an overdue hosted retry after native worker pricing", () => {
  vi.stubEnv("CI", "true");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", "bun-all");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME", "");
  const readTimings = testTimings.readCompactGroupTimings;
  vi.spyOn(testTimings, "readCompactGroupTimings").mockImplementation((profile) => ({
    ...readTimings(profile),
    ...(profile === "github" ? { "changed-agentic-commands-runtime#file-parallel-2": 3_601 } : {}),
  }));

  expect(() =>
    createNodeTestShardBundles({
      ...options,
      runnerBackend: "hybrid",
      compactMode: "pull-request",
      mainValidation: true,
      includeReleaseOnlyToolingShards: true,
      compactNodeJobCap: 75,
    }),
  ).toThrow(/compact hybrid node test plan exceeds the existing .* deadline/);
});

it("keeps individually admissible hosted retries in separate hourly jobs", () => {
  vi.stubEnv("CI", "true");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", "bun-all");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME", "");
  const names = new Set(["agentic-agents-tools", "agentic-command-support"]);
  // Either retry fits an hour; together they leave no room for a whole config in a two-hour job.
  const hostedSeconds = 60 * 60;
  const readTimings = testTimings.readCompactGroupTimings;
  vi.spyOn(testTimings, "readCompactGroupTimings").mockImplementation((profile) => ({
    ...readTimings(profile),
    "changed-agentic-agents-tools": profile === "github" ? hostedSeconds : 20,
    "changed-agentic-command-support": profile === "github" ? hostedSeconds : 20,
  }));
  const selectedOptions = {
    ...options,
    runnerBackend: "hybrid",
    compactMode: "pull-request" as const,
    mainValidation: true,
    includePrExemptRuntimeTests: false,
    includeReleaseOnlyToolingShards: true,
    compactNodeJobCap: 75,
  };
  const owners = createNodeTestShards(selectedOptions).filter((owner) =>
    names.has(owner.shardName),
  );
  expect(owners).toHaveLength(2);
  const jobs = createNodeTestShardBundles(selectedOptions);
  const retained = jobs.filter((job) => job.groups.some((group) => names.has(group.shard_name)));
  expect(retained).toHaveLength(2);
  expect(
    retained
      .flatMap((job) =>
        job.groups
          .filter((group) => names.has(group.shard_name))
          .flatMap((group) => group.includePatterns ?? []),
      )
      .toSorted(),
  ).toEqual(owners.flatMap((owner) => owner.includePatterns ?? []).toSorted());
  expect(jobs.filter((job) => !job.requiresDist).length).toBeLessThanOrEqual(75);
});

describe("scripts/lib/ci-node-test-plan.mts", () => {
  type TestGroup = CompactNodeTestShard["groups"][number];

  const workers = (group: Pick<TestGroup, "env"> | undefined) =>
    group?.env?.OPENCLAW_VITEST_MAX_WORKERS;

  function sortedGroups(jobs: readonly CompactNodeTestShard[]) {
    return jobs
      .flatMap((job) => job.groups)
      .toSorted((a, b) => a.shard_name.localeCompare(b.shard_name));
  }

  function expectEvery<T>(items: readonly T[], predicate: (item: T) => unknown, message?: string) {
    expect(items.every(predicate), message).toBe(true);
  }

  const DEFAULT_NODE_TEST_RUNNER = "blacksmith-8vcpu-ubuntu-2404";

  it.each<{
    label: string;
    mainValidation?: boolean;
    seconds: number;
    admitted: boolean;
    retrySeconds?: number;
    firstTimeout?: number;
    secondTimeout?: number;
  }>([
    { label: "hourly", mainValidation: true, seconds: 180, admitted: true },
    { label: "ordinary", mainValidation: undefined, seconds: 180, admitted: false },
    { label: "over-budget hourly", mainValidation: true, seconds: 211, admitted: false },
    { label: "planner-proof", mainValidation: true, seconds: 80, admitted: false },
    {
      label: "retry at deadline",
      mainValidation: true,
      seconds: 180,
      retrySeconds: 600,
      admitted: true,
    },
    {
      label: "retry over deadline",
      mainValidation: true,
      seconds: 180,
      retrySeconds: 601,
      admitted: false,
    },
    {
      label: "shorter retry deadline",
      mainValidation: true,
      seconds: 180,
      retrySeconds: 601,
      secondTimeout: 60,
      admitted: false,
    },
    {
      label: "shorter second retry deadline",
      mainValidation: true,
      seconds: 180,
      retrySeconds: 601,
      firstTimeout: 60,
      admitted: false,
    },
  ])("keeps $label tooling within its budget during final packing", (scenario) => {
    const jobs = [1, 2].map((index): CompactNodeTestShard => ({
      checkName: `checks-node-tooling-${index}`,
      shardName: `tooling-${index}`,
      runner: DEFAULT_NODE_TEST_RUNNER,
      requiresDist: false,
      planConcurrency: 1,
      predictedSeconds: scenario.seconds,
      timeoutMinutes: index === 2 ? (scenario.secondTimeout ?? 20) : (scenario.firstTimeout ?? 20),
      env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
      groups: [
        {
          shard_name: `core-tooling-${index}-hosted-1`,
          configs: ["test/vitest/vitest.tooling.config.ts"],
          runner: DEFAULT_NODE_TEST_RUNNER,
          requiresDist: false,
          includePatterns: [
            scenario.label === "planner-proof" && index === 1
              ? "test/scripts/ci-changed-node-test-plan.test.ts"
              : `test/scripts/ordinary-${index}.test.ts`,
          ],
        },
      ],
    }));
    const retrySeconds = scenario.retrySeconds;
    const packingOptions = {
      compactJobCap: 1,
      runnerBackend: "hybrid",
      mainValidation: scenario.mainValidation,
      estimateGroupSeconds: () => scenario.seconds,
      ...(retrySeconds === undefined
        ? {}
        : {
            canShare: (groups: TestGroup[], timeoutMinutes: number) =>
              groups.length * retrySeconds <= timeoutMinutes * 60,
          }),
    };
    if (!scenario.admitted) {
      expect(() => packCompactNodeTestJobsToCapacity(jobs, packingOptions)).toThrow(
        /no compatible bundles fit the existing limits/,
      );
      return;
    }
    const packed = packCompactNodeTestJobsToCapacity(jobs, packingOptions);
    expect(packed).toHaveLength(1);
    expect(packed[0]).toMatchObject({
      predictedSeconds: 360,
      planConcurrency: 1,
      timeoutMinutes: 20,
      env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
    });
    expect(packed[0]!.groups).toEqual(jobs.flatMap((job) => job.groups));
  });

  const measuredCompactFixture = JSON.parse(
    readFileSync(new URL("./fixtures/ci-measured-compact-jobs.json", import.meta.url), "utf8"),
  ) as {
    toolingJobs: CompactNodeTestShard[];
    cliTailJob: CompactNodeTestShard;
    cliChildJobWallSeconds: number[];
    toolingTailJobs: CompactNodeTestShard[];
  };

  function measuredToolingFixture(): CompactNodeTestShard[] {
    return structuredClone(measuredCompactFixture.toolingJobs);
  }

  const measuredPackingOptions = {
    runner: DEFAULT_NODE_TEST_RUNNER,
    estimateGroup: () => ({ seconds: 0, complete: false }),
    canShare: (groups: CompactNodeTestShard["groups"]) => {
      const families = groups.map((group) => group.shard_name.replace(/-hosted-\d+$/u, ""));
      return groups.length <= 10 && new Set(families).size === families.length;
    },
  };

  it("packs within 300 test seconds while retaining indivisible native-wall outliers", () => {
    const before = measuredToolingFixture();
    const after = rebalanceMeasuredSerialJobs(before, measuredPackingOptions);
    expect(after).toHaveLength(10);
    expect(sortedGroups(after)).toEqual(sortedGroups(before));
    expect(Math.max(...after.map((job) => job.predictedSeconds!))).toBe(351);
    expectEvery(
      after.filter((job) => job.groups.length > 1),
      (job) => job.predictedSeconds! <= 300,
    );
    expectEvery(
      after.filter((job) => job.predictedSeconds! > 300),
      (job) => job.groups.length === 1,
    );
    expectEvery(
      after,
      (job) =>
        job.planConcurrency === 1 &&
        job.timeoutMinutes === 20 &&
        (workers(job) === "2" || job.groups.every((group) => workers(group) === "2")),
    );
  });
});
