import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveShardPlans, runShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { createChangedNodeTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import type { NodeTestVolumeContext } from "../../scripts/lib/ci-node-test-plan.mts";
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

function context(jobs: Job[]): NodeTestVolumeContext {
  return {
    revision: "a".repeat(40),
    runtimePolicy: "bun-all",
    eligibility: {
      changedPaths: [],
      includeReleaseOnlyRuntimeTests: true,
      includePrExemptRuntimeTests: true,
    },
    fullPlan: (config) => {
      const group = jobs
        .flatMap((job) => job.groups ?? [])
        .find((entry) => entry.configs.includes(config));
      return [
        {
          checkName: "full-volume-fixture",
          shardName: "full-volume-fixture",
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
    const jobs = plan(targets, context(original));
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
