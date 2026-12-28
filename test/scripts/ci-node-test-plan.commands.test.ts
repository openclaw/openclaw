import { afterEach, expect, it, vi } from "vitest";
import { estimateCommandWorkerSeconds as estimateWorkers } from "../../scripts/lib/ci-command-test-plan.mts";
import {
  createNodeTestShardBundles,
  createNodeTestShards,
  type CompactNodeTestShard,
} from "../../scripts/lib/ci-node-test-plan.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import {
  createCompactSplitTimingGeneration as splitGeneration,
  parseCompactSplitTimingKey as parseSplitKey,
} from "../../scripts/lib/vitest-shard-metadata.mts";
import { createCommandsVitestConfig } from "../vitest/vitest.commands.config.ts";
import { fullSuiteVitestShards } from "../vitest/vitest.test-shards.mjs";
import { listMatchedTestFiles } from "./ci-node-test-plan.test-support.js";

const commandsConfig = "test/vitest/vitest.commands.config.ts";
const defaultRunner = "blacksmith-8vcpu-ubuntu-2404";
type FileInventory = typeof import("../../scripts/lib/list-test-files.mts");
type ShardInventory = typeof import("../vitest/vitest.test-shards.mjs");
type FastInventory = typeof import("../vitest/vitest.unit-fast-paths.mjs");
type BuildPrerequisites = typeof import("../../scripts/lib/vitest-build-prerequisites.mts");
const planOptions = { compactMode: "pull-request" as const, includeReleaseOnlyPluginShards: false };
const commandFile = (name: string) => `src/commands/${name}.test.ts`;
const fixtureShard = (name = "agentic", config = commandsConfig) => ({
  name,
  config: "fixture.config.ts",
  projects: [config],
});
const hosted = (owner: string) => (group: CompactNodeTestShard["groups"][number]) =>
  group.shard_name.startsWith(`${owner}-hosted-`);
const jobFor = (jobs: CompactNodeTestShard[], owner: string) =>
  jobs.find((job) => job.groups.some((group) => group.shard_name === owner))!;
const includedFiles = (groups: CompactNodeTestShard["groups"]) =>
  groups.flatMap((group) => group.includePatterns!).toSorted();
const sole = <T>(items: T[]): T => {
  expect(items).toHaveLength(1);
  return items[0]!;
};
afterEach(() => vi.restoreAllMocks());

it("uses an intermediate capacity scale before stretching hosted jobs to the maximum", async () => {
  const owners = ["agentic-commands-agent-channel", "agentic-commands-doctor-auth"];
  const files = ["agent", "doctor-auth"].flatMap((prefix) =>
    Array.from({ length: 12 }, (_, index) => commandFile(`${prefix}-fixture-${index}`)),
  );
  await withCommandInventory(
    files,
    [fixtureShard()],
    () => Object.fromEntries(owners.map((owner) => [owner, 2000])),
    async ({ createNodeTestShardBundles: create }) => {
      const prerequisites = await import("../../scripts/lib/vitest-build-prerequisites.mts");
      const mergeBuildModes = vi.spyOn(prerequisites, "mergeVitestPretestBuildModes");
      const jobs = create({ ...planOptions, runnerBackend: "github", compactNodeJobCap: 5 });
      expect(mergeBuildModes.mock.calls.length).toBeLessThan(400);
      expect(jobs.length).toBeLessThanOrEqual(5);
      expect(includedFiles(jobs.flatMap((job) => job.groups))).toEqual(files.toSorted());
      expect(jobs.reduce((total, job) => total + job.predictedSeconds!, 0)).toBeGreaterThanOrEqual(
        2000,
      );
      expect(Math.max(...jobs.map((job) => job.predictedSeconds!))).toBeLessThanOrEqual(600);
    },
  );
});

it("bounds stripe scans per plan and refreshes in-place observations", async () => {
  const owner = "agentic-commands-agent-channel";
  const files = ["agent-one", "agent-two", "agent-three", "agent-four"].map(commandFile);
  let scans = 0;
  const observations: Record<string, number> = { [owner]: 2000 };
  const timings = new Proxy(observations, {
    ownKeys(target) {
      scans++;
      return Reflect.ownKeys(target);
    },
  });
  await withCommandInventory(
    files,
    [fixtureShard()],
    () => timings,
    async ({ createNodeTestShardBundles: create }) => {
      const plan = () => create({ ...planOptions, runnerBackend: "github" });
      const first = plan();
      expect(first).toHaveLength(4);
      expect(scans).toBeLessThanOrEqual(10);
      const coldScans = scans;
      scans = 0;
      expect(plan()).toEqual(first);
      expect(scans).toBe(coldScans);

      const groups = first.flatMap((job) => job.groups);
      for (const [index, seconds] of [500, 700].entries()) {
        const key = groups[index]!.timing_key!;
        observations[key.replace(/#generation-[a-f0-9]{12}/u, "#generation-000000000000")] =
          seconds;
      }
      const prices = (jobs: ReturnType<typeof plan>) =>
        groups
          .slice(0, 2)
          .map(
            (group) =>
              jobs.find((job) =>
                job.groups.some((entry) =>
                  entry.includePatterns?.includes(group.includePatterns![0]!),
                ),
              )!.predictedTestSeconds,
          );
      expect(prices(plan())).toEqual([500, 700]);
      observations[groups[0]!.timing_key!] = 300;
      expect(prices(plan())).toEqual([300, 700]);
    },
  );
});

const commandGroups = (job: CompactNodeTestShard) =>
  job.groups.filter((group) => group.configs.includes(commandsConfig));
const ownerName = (name: string) => name.replace(/-hosted-\d+$/u, "");
async function withCommandInventory(
  files: string[],
  shards: typeof fullSuiteVitestShards,
  timings: typeof testTimings.readCompactGroupTimings,
  run: (planner: typeof import("../../scripts/lib/ci-node-test-plan.mts")) => Promise<void>,
) {
  vi.resetModules();
  const mocks: string[] = [];
  function mock<T extends object>(path: string, overrides: Partial<T>) {
    mocks.push(path);
    vi.doMock(path, async (original) => ({ ...(await original<T>()), ...overrides }));
  }
  mock<FileInventory>("../../scripts/lib/list-test-files.mts", {
    listTrackedTestFiles: (root) => (root === "src/commands" ? files : []),
  });
  mock<ShardInventory>("../vitest/vitest.test-shards.mjs", {
    fullSuiteVitestShards: shards,
  });
  const empty = () => [];
  mock<FastInventory>("../vitest/vitest.unit-fast-paths.mjs", {
    getUnitFastTestFiles: empty,
    getUnitFastIsolatedTestFiles: empty,
    getUnitFastTimerTestFiles: empty,
    getUnitFastTestFilesForIncludePatterns: empty,
  });
  mock<typeof testTimings>("../../scripts/lib/ci-test-timings.mts", {
    readCompactGroupTimings: timings,
    readRuntimePlacementTimings: empty,
  });
  mock<BuildPrerequisites>("../../scripts/lib/vitest-build-prerequisites.mts", {
    resolveVitestPretestBuildMode: () => undefined,
  });
  try {
    await run(await import("../../scripts/lib/ci-node-test-plan.mts"));
  } finally {
    for (const path of mocks) {
      vi.doUnmock(path);
    }
    vi.resetModules();
  }
}

it("keeps hosted timing changes out of native command partitions", async () => {
  const owner = "agentic-commands-agent-channel";
  const files = ["agent-one", "agent-two", "agent-three", "agent-four"].map(commandFile);
  let nativeSeconds = 120;
  let hostedSeconds = 120;
  await withCommandInventory(
    files,
    [fixtureShard()],
    (profile) => ({ [owner]: profile === "github" ? hostedSeconds : nativeSeconds }),
    async ({ createNodeTestShardBundles: create }) => {
      const native = () => create({ ...planOptions, runnerBackend: "blacksmith" });
      const hybrid = () => create({ ...planOptions, runnerBackend: "hybrid" });
      const groups = (jobs: ReturnType<typeof native>) => jobs.flatMap((job) => job.groups);
      const original = native();
      const hybridOriginal = hybrid();
      hostedSeconds = 900;
      expect(native()).toEqual(original);
      expect(create(planOptions)).toEqual(original);
      expect(groups(hybrid()).length).toBeGreaterThan(groups(hybridOriginal).length);
      nativeSeconds = 900;
      expect(groups(native()).length).toBeGreaterThan(groups(original).length);
    },
  );
});

it.each(["hybrid", "blacksmith", "github"])(
  "plans measured and fallback command allocations on %s",
  async (runnerBackend) => {
    const owner = "agentic-commands-agent-channel";
    const memoryOwner = "agentic-commands-doctor-sessions-cron-memory";
    const files = ["agent-one", "agent-two", "doctor-session-sqlite.memory"].map(commandFile);
    await withCommandInventory(
      files,
      [fixtureShard(), fixtureShard("ordinary", "test/vitest/vitest.gateway-core.config.ts")],
      () => ({ [owner]: 120, [memoryOwner]: 1000, ordinary: 50 }),
      async ({ createNodeTestShardBundles: create }) => {
        const commands = create({ ...planOptions, runnerBackend }).flatMap(commandGroups);
        expect(commands.length).toBeGreaterThan(0);
        expect(includedFiles(commands)).toEqual(files.toSorted());
        const measured = commands.filter((group) => group.timing_key?.includes("#file-parallel-8"));
        expect(measured.length > 0).toBe(runnerBackend !== "github");
        expect(commands.some((group) => group.timing_key?.includes("#file-parallel-2"))).toBe(true);
      },
    );
  },
);

it.each(["blacksmith", "hybrid"])(
  "scales %s work with file and direct-sample floors",
  (runnerBackend) => {
    const group = {
      configs: [commandsConfig],
      includePatterns: Array.from({ length: 12 }, (_, i) => commandFile(`fixture-${i}`)),
      timing_key: "fixture#file-parallel-2",
    };
    const observations = vi.spyOn(testTimings, "readCompactGroupTimings").mockReturnValue({});
    const estimate = (files = group.includePatterns, seconds = 120) =>
      estimateWorkers({ ...group, includePatterns: files }, seconds, 8, runnerBackend);
    expect(estimate()).toEqual({ timingKey: "fixture#file-parallel-8", seconds: 30 });
    expect(estimate(group.includePatterns.slice(0, 3)).seconds).toBe(80);
    expect(estimate([commandFile("doctor-config-preflight.refusal.process")], 194.3).seconds).toBe(
      194.3,
    );
    observations.mockReturnValue({ "fixture#file-parallel-8": 45 });
    expect(estimate().seconds).toBe(45);
  },
);

it("keeps precise selection prices separate by worker policy", async () => {
  const owner = "agentic-commands-doctor-auth";
  const files = ["deprecated-cli-profiles", "profile-health", "shared-health"].map((part) =>
    commandFile(`doctor-auth.${part}`),
  );
  const targets = files.slice(0, 2);
  const companion = fixtureShard("ordinary", "test/vitest/vitest.hooks.config.ts");
  const timings: Record<string, number> = { [owner]: 120, ordinary: 50 };
  await withCommandInventory(
    files,
    [fixtureShard(), companion],
    () => timings,
    async ({ createSelectedNodeTestShardBundles: select }) => {
      const keys: string[] = [];
      for (const [config, workers, seconds] of [
        ["test/vitest/vitest.hooks.config.ts", 2, 240],
        ["test/vitest/vitest.gateway-core.config.ts", 8, 180],
      ] as const) {
        companion.projects = [config];
        const create = () => sole(select(targets, { runnerBackend: "blacksmith" })!);
        const job = create();
        const group = sole(job.groups);
        expect(group).toMatchObject({ includePatterns: targets, configs: [commandsConfig] });
        expect(group.env?.OPENCLAW_VITEST_MAX_WORKERS).toBeUndefined();
        expect(job.planConcurrency).toBe(1);
        expect(job.env?.OPENCLAW_VITEST_MAX_WORKERS).toBe(workers === 2 ? "2" : undefined);
        const key = group.timing_key!;
        expect(key).toContain(`#file-parallel-${workers}#selector-`);
        keys.push(key);
        timings[key] = 1;
        expect(create().predictedTestSeconds).toBe(job.predictedTestSeconds);
        timings[key] = seconds;
        expect(create()).toMatchObject({
          predictedTestSeconds: seconds,
          predictedSeconds: seconds,
          planConcurrency: job.planConcurrency,
          groups: job.groups,
        });
      }
      expect(keys[0]).not.toBe(keys[1]);
    },
  );
});

it("projects serial timings once, retaining complete history and indivisible files", async () => {
  const owner = "agentic-commands-agent-channel";
  const memoryOwner = "agentic-commands-doctor-sessions-cron-memory";
  const timingKey = `${owner}#file-parallel-2`;
  const files = ["agent-one", "agent-two"].map(commandFile);
  const memoryFile = commandFile("doctor-session-sqlite.memory");
  const legacy = { [owner]: 200, [memoryOwner]: 1000 };
  let observations: ReturnType<typeof testTimings.readCompactGroupTimings> = legacy;
  const fixtureShards = [fixtureShard()];
  await withCommandInventory(
    [...files, memoryFile],
    fixtureShards,
    () => observations,
    async ({ createNodeTestShardBundles: createPlan }) => {
      const create = () => createPlan({ ...planOptions, runnerBackend: "blacksmith" });
      const totalSeconds = (jobs: ReturnType<typeof create>) =>
        jobs.reduce((sum, job) => sum + job.predictedSeconds!, 0);
      const projected = create();
      const projectedGroup = jobFor(projected, owner).groups.find((g) => g.shard_name === owner)!;
      expect(projectedGroup).toMatchObject({ timing_key: timingKey, fallbackMaxWorkers: 2 });
      expect(projectedGroup.env?.OPENCLAW_VITEST_MAX_WORKERS).toBeUndefined();
      expect(jobFor(projected, memoryOwner)).toMatchObject({
        predictedSeconds: 1000,
        groups: [{ includePatterns: [memoryFile] }],
      });
      expect(totalSeconds(projected)).toBe(1100);

      observations = { ...legacy, [timingKey]: 200 };
      expect(totalSeconds(create())).toBe(1200);
      const generation = splitGeneration({
        configs: [commandsConfig],
        parentShardName: owner,
        stripes: files.map((file) => [file]),
      });
      observations = { ...legacy, [generation.timingKeys[0]!]: 500 };
      expect(totalSeconds(create())).toBe(1100);
      observations = { ...observations, [generation.timingKeys[1]!]: 500 };
      const retained = create();
      expect(totalSeconds(retained)).toBe(2000);
      const groupsFor = (jobs: CompactNodeTestShard[]) =>
        jobs.flatMap((job) => job.groups.filter(hosted(owner)));
      const retainedGroups = groupsFor(retained);
      expect(includedFiles(retainedGroups)).toEqual(files);
      expect(
        retainedGroups.every((g) => parseSplitKey(g.timing_key!)?.parentShardName === timingKey),
      ).toBe(true);

      const gatewayOwner = "agentic-gateway-server-isolated";
      fixtureShards.push({
        ...fixtureShard(gatewayOwner, "test/vitest/vitest.gateway-server-isolated.config.ts"),
        config: "fixture-gateway.config.ts",
      });
      observations = {
        [owner]: 200,
        [timingKey]: 100,
        [memoryOwner]: 1000,
        [gatewayOwner]: 80,
      };
      expect(jobFor(create(), owner).groups.some((g) => g.shard_name === gatewayOwner)).toBe(true);
      const priorObservations = observations;
      const parallelGeneration = splitGeneration({
        configs: [commandsConfig],
        env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
        parentShardName: timingKey,
        stripes: [files],
      });
      observations = { ...observations, [parallelGeneration.timingKeys[0]!]: 200 };
      const measured = create();
      const measuredJobs = measured.filter((job) => job.groups.some(hosted(owner)));
      const measuredGroups = groupsFor(measuredJobs);
      expect(includedFiles(measuredGroups)).toEqual(files);
      expect(measuredGroups).toHaveLength(2);
      expect(
        measuredJobs.some(
          (job) => job.runner === "blacksmith-32vcpu-ubuntu-2404" && job.planConcurrency === 1,
        ),
      ).toBe(true);
      expect(totalSeconds(measured)).toBe(1280);
      for (const group of measuredGroups) {
        expect(group.env?.OPENCLAW_VITEST_MAX_WORKERS).toBe("2");
        expect(group.timing_key).toContain("#file-parallel-2#selector-");
      }
      observations = { ...priorObservations, [`${owner}#file-parallel-8`]: 250 };
      const commandJob = jobFor(create(), owner);
      expect(commandJob.groups).toHaveLength(1);
      expect(commandJob.groups[0]?.includePatterns?.toSorted()).toEqual(files.toSorted());
      expect(commandJob.predictedTestSeconds).toBeLessThanOrEqual(300);
    },
  );
});
it("keeps Doctor session SQLite owners complete and isolated", () => {
  const placementsFor = (plan: CompactNodeTestShard[], owners: string[]) =>
    plan.flatMap((job, jobIndex) =>
      job.groups
        .filter((group) => owners.includes(ownerName(group.shard_name)))
        .map((group) => Object.assign({}, group, { jobIndex })),
    );
  const ownerPrefix = "agentic-commands-doctor-sessions-cron";
  const ownerNames = ["", "-memory", "-sqlite", "-sqlite-recovery"].map((s) => ownerPrefix + s);
  const base = createNodeTestShards({ includeReleaseOnlyPluginShards: false });
  const commandShards = base.filter((shard) => shard.configs.includes(commandsConfig));
  const commandFiles = commandShards.flatMap((shard) => shard.includePatterns ?? []).toSorted();
  expect(commandFiles).toEqual(listMatchedTestFiles(createCommandsVitestConfig({})));
  expect(new Set(commandFiles).size).toBe(commandFiles.length);

  for (const compactMode of ["push", "pull-request"] as const) {
    const plan = createNodeTestShardBundles({
      ...planOptions,
      compactMode,
      runnerBackend: "blacksmith",
    });
    const placements = placementsFor(plan, ownerNames);
    expect(new Set(placements.map((group) => ownerName(group.shard_name)))).toEqual(
      new Set(ownerNames),
    );
    expect(new Set(placements.map(({ jobIndex }) => jobIndex)).size).toBe(placements.length);
    expect(placements.every((group) => group.runner === defaultRunner)).toBe(true);
  }

  const families = [ownerNames, [1, 2, 3].map((part) => `agentic-gateway-core-${part}`)];
  const fixtureConfigs = new Set(
    base
      .filter((shard) => families.some((family) => family.includes(shard.shardName)))
      .flatMap((shard) => shard.configs),
  );
  const originalShards = fullSuiteVitestShards.slice();
  const fixtureShards = originalShards
    .map((shard) => ({ ...shard, projects: shard.projects.filter((c) => fixtureConfigs.has(c)) }))
    .filter((shard) => shard.projects.length > 0);
  fullSuiteVitestShards.splice(0, fullSuiteVitestShards.length, ...fixtureShards);
  try {
    const fixtureTimings = Object.fromEntries(
      base
        .filter((shard) => shard.configs.some((config) => fixtureConfigs.has(config)))
        .map((shard) => [shard.shardName, 1]),
    );
    vi.spyOn(testTimings, "readCompactGroupTimings").mockImplementation((profile) => ({
      ...fixtureTimings,
      ...Object.fromEntries(
        families.flatMap((family) =>
          family.map((name, i) => [name, i ? 10 : profile === "github" ? 400 : 100]),
        ),
      ),
    }));
    const nestedPlan = createNodeTestShardBundles({ ...planOptions, runnerBackend: "hybrid" });
    for (const family of families) {
      const placements = placementsFor(nestedPlan, family);
      expect(placements.filter(hosted(family[0]!))).toHaveLength(
        family[0]!.startsWith("agentic-commands-") ? 2 : 3,
      );
      expect(new Set(placements.map(({ jobIndex }) => jobIndex)).size, family[0]).toBe(
        placements.length,
      );
      for (const name of family) {
        const actual = placements
          .filter((group) => ownerName(group.shard_name) === name)
          .flatMap((group) => group.includePatterns ?? []);
        expect(actual.toSorted(), name).toEqual(
          base.find((shard) => shard.shardName === name)?.includePatterns?.toSorted(),
        );
      }
    }
  } finally {
    fullSuiteVitestShards.splice(0, fullSuiteVitestShards.length, ...originalShards);
  }
});
