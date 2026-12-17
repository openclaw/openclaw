import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveShardPlans, runShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { createChangedNodeTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import {
  prepareNodeTestVolumes,
  type NodeTestShard,
  type NodeTestVolumeContext,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const directTarget = "src/config/io.load-async.test.ts";
const privateTarget = "src/agents/bash-tools.exec-gateway-approval.e2e.test.ts";
const groupTarget = "test/e2e/qa-lab/runtime/gateway-codex-delivery-cache.test.ts";
const runtimeConfig = "test/vitest/vitest.runtime-config.config.ts";
const infraConfig = "test/vitest/vitest.infra.config.ts";
type Job = NonNullable<ReturnType<typeof createChangedNodeTestShards>>[number];

beforeEach(() => {
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME_POLICY", "bun-all");
  vi.stubEnv("OPENCLAW_CI_TEST_RUNTIME", undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function plan(targets: string[], volumeContext?: NodeTestVolumeContext) {
  return expectDefined(
    createChangedNodeTestShards(targets, { selectedTestTargets: targets, volumeContext }),
    "selected jobs",
  );
}

function context(
  jobs: Job[],
  pretestBuildMode?: Job["pretestBuildMode"],
): Omit<NodeTestVolumeContext, "fullPlan"> & { fullPlan: (config: string) => NodeTestShard[] } {
  return {
    revision: "a".repeat(40),
    runtimePolicy: "bun-all",
    eligibility: {
      changedPaths: [],
      includeReleaseOnlyRuntimeTests: true,
      includePrExemptRuntimeTests: true,
    },
    fullPlan: (config) => {
      if (config !== runtimeConfig && config !== infraConfig) {
        return [];
      }
      const group = jobs
        .flatMap((job) => job.groups ?? [])
        .find((entry) => entry.configs.includes(config));
      return [
        {
          checkName: "full-volume-fixture",
          shardName: "full-volume-fixture",
          pretestBuildMode,
          configs: [config],
          groups: [
            {
              ...group,
              configs: [config],
              shard_name: "full-volume-fixture",
              requiresDist: false,
              runner: "ubuntu-24.04",
              includePatterns:
                config === runtimeConfig
                  ? [directTarget, "src/config/io.meta.test.ts"]
                  : config === infraConfig
                    ? [
                        groupTarget,
                        "test/e2e/qa-lab/runtime/heartbeat-active-hours-runtime.test.ts",
                      ]
                    : [],
            },
          ],
          requiresDist: false,
          runner: "ubuntu-24.04",
        },
      ];
    },
  };
}

function stripVolumes(jobs: Job[]) {
  const result = structuredClone(jobs);
  for (const job of result) {
    delete job.targetVolumes;
    for (const group of job.groups ?? []) {
      delete group.volume;
    }
  }
  return result;
}

async function report(job: Job, target: string, prebuilt: string) {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const groups = job.groups?.filter((group) => group.includePatterns?.includes(target));
  const env = {
    OPENCLAW_CI_TEST_RUNTIME_POLICY: "bun-all",
    OPENCLAW_E2E_USE_PREBUILT_DIST: prebuilt,
    OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(job.env ?? {}),
    ...(groups?.length
      ? {
          OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encodeNodeTestGroups(groups),
        }
      : {
          OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify([target]),
          OPENCLAW_NODE_TEST_TARGET_VOLUMES_GZIP_BASE64: encodeNodeTestGroups(
            job.targetVolumes ?? [],
          ),
        }),
  };
  const runChild = vi.fn(async () => 0);
  expect(
    await runShardPlans(resolveShardPlans(env), {
      env,
      scratchDir: tempDirs.make("ci-volume-profile-"),
      runChild,
    }),
  ).toBe(0);
  expect(runChild).toHaveBeenCalledOnce();
  return lines
    .filter((line) => line.startsWith("[shard:volume] "))
    .map((line) => JSON.parse(line.slice("[shard:volume] ".length)));
}

it.each([
  { kind: "direct", target: directTarget, targets: [directTarget, privateTarget] },
  { kind: "group", target: groupTarget, targets: [groupTarget] },
])(
  "retains $kind volumes after private QA setup and rejects a missing prerequisite",
  async ({ kind, target, targets }) => {
    const original = plan(targets);
    const jobs = plan(targets, context(original, "private-qa"));
    expect(stripVolumes(jobs)).toEqual(original);
    const job = expectDefined(
      jobs.find(
        (entry) =>
          entry.targets?.includes(target) ||
          entry.groups?.some((group) => group.includePatterns?.includes(target)),
      ),
      "target job",
    );
    expect(job.pretestBuildMode).toBe("private-qa");
    if (kind === "direct") {
      expect(job.groups).toBeUndefined();
      expect(job.targets).toContain(privateTarget);
      expect(
        job.targetVolumes?.find((entry) => entry.target === privateTarget)?.volume.entries,
      ).toEqual([]);
    } else {
      expect(job.targets).toBeUndefined();
      expect(job.groups?.some((group) => group.includePatterns?.includes(target))).toBe(true);
    }
    expect(await report(job, target, "1")).toEqual([
      expect.objectContaining({
        unit: "test-file",
        full: expect.objectContaining({ count: 2 }),
        selected: expect.objectContaining({ count: 1 }),
      }),
    ]);
    expect(await report(job, target, "")).toEqual([
      expect.objectContaining({ full: null, selected: null, profile: null }),
    ]);
  },
);

it("keeps ordinary runtime volumes separate from private QA profiles", async () => {
  const original = plan([directTarget]);
  const jobs = plan([directTarget], context(original));
  expect(stripVolumes(jobs)).toEqual(original);
  const job = expectDefined(
    jobs.find((entry) => entry.targets?.includes(directTarget)),
    "runtime job",
  );
  expect(job.pretestBuildMode).not.toBe("private-qa");
  expect(await report(job, directTarget, "")).toEqual([
    expect.objectContaining({
      full: expect.objectContaining({ count: 2 }),
      selected: expect.objectContaining({ count: 1 }),
    }),
  ]);
  expect(await report(job, directTarget, "1")).toEqual([
    expect.objectContaining({ full: null, selected: null, profile: null }),
  ]);
});

it("excludes ordinary full-plan jobs from private QA denominators", async () => {
  const targets = [directTarget, privateTarget];
  const original = plan(targets);
  const ordinary = context(original);
  const unmatched = plan(targets, ordinary);
  const directJob = (jobs: Job[]) =>
    expectDefined(
      jobs.find((job) => job.targets?.includes(directTarget)),
      "private QA direct job",
    );
  expect(await report(directJob(unmatched), directTarget, "1")).toEqual([
    expect.objectContaining({ full: null, selected: expect.objectContaining({ count: 1 }) }),
  ]);
  const prepared = context(original, "private-qa");
  const mixed = plan(targets, {
    ...prepared,
    fullPlan: (config) => [
      ...ordinary.fullPlan(config),
      ...prepared.fullPlan(config).map((job) =>
        Object.assign({}, job, {
          groups: job.groups?.map((group) =>
            Object.assign({}, group, { includePatterns: [directTarget] }),
          ),
        }),
      ),
    ],
  });
  expect(await report(directJob(mixed), directTarget, "1")).toEqual([
    expect.objectContaining({
      full: expect.objectContaining({ count: 1 }),
      selected: expect.objectContaining({ count: 1 }),
    }),
  ]);
  expect(stripVolumes(mixed)).toEqual(original);
});

it("preserves explicit job and group prerequisite overrides in full profiles", () => {
  const ordinary = context([]);
  const selected = {
    configs: [runtimeConfig],
    shard_name: "selected",
    includePatterns: [directTarget],
    requiresDist: false,
    runner: "ubuntu-24.04",
  };
  for (const clearGroup of [false, true]) {
    const describe = prepareNodeTestVolumes({
      ...ordinary,
      environment: { OPENCLAW_E2E_USE_PREBUILT_DIST: "1" },
      fullPlan: (config) =>
        ordinary.fullPlan(config).map((job) =>
          Object.assign({}, job, {
            pretestBuildMode: clearGroup ? ("private-qa" as const) : undefined,
            env: { OPENCLAW_E2E_USE_PREBUILT_DIST: "1" },
            groups: job.groups?.map((group) =>
              Object.assign({}, group, {
                env: clearGroup ? { OPENCLAW_E2E_USE_PREBUILT_DIST: "" } : undefined,
              }),
            ),
          }),
        ),
    });
    const entry = expectDefined(describe(selected).entries[0], "selected profile");
    expect(entry.selected?.count).toBe(1);
    expect(entry.full?.count ?? null).toBe(clearGroup ? null : 2);
  }
});
