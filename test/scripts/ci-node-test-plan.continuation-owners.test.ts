import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import * as measuredPacking from "../../scripts/lib/ci-measured-compact-packing.mts";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { refitTestTimings } from "../../scripts/lib/ci-test-timings-refit.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import {
  createChangedNodeTestShards,
  fullOwnerPlan,
} from "./ci-changed-node-test-plan.test-support.ts";

const embedded = "agentic-agents-embedded-continuation";
const infra = "core-runtime-infra-storage-state-continuation";
const unitFast = "core-unit-fast-continuation";
const continuationOwners = new Map([
  [
    "src/agents/embedded-agent-runner/cli-backend-dispatch-transcript.persistence.test.ts",
    embedded,
  ],
  ["src/agents/embedded-agent-runner/compact.hooks.continuation.test.ts", embedded],
  ["src/agents/embedded-agent-runner/compact.traceparent.test.ts", embedded],
  ["src/agents/embedded-agent-runner/continuation-route-runner-entry.test.ts", embedded],
  ["src/agents/embedded-agent-runner/run.continuation-integration.test.ts", infra],
  ["src/agents/embedded-agent-runner/run.continuation-opts-forward.test.ts", infra],
  ["src/agents/embedded-agent-runner/run/attempt.continuation-tools.test.ts", infra],
  ["src/agents/embedded-agent-runner/run/payloads.continuation.test.ts", unitFast],
  ["src/agents/embedded-agent-runner/run/shared-run-context.continuation.test.ts", unitFast],
]);

function ownerPlan(runnerBackend: string) {
  const placement = vi.spyOn(testTimings, "readRuntimePlacementTimings").mockReturnValue([]);
  const serialPacking = vi
    .spyOn(measuredPacking, "rebalanceMeasuredSerialJobs")
    .mockImplementation((jobs) => jobs);
  try {
    return fullOwnerPlan(runnerBackend);
  } finally {
    serialPacking.mockRestore();
    placement.mockRestore();
  }
}

it.each(["blacksmith", "github", "hybrid"])(
  "owns each fork embedded-runner test in one continuation group (%s)",
  (runnerBackend) => {
    const groups = ownerPlan(runnerBackend).flatMap((job) => job.groups);
    for (const [file, owner] of continuationOwners) {
      expect(
        groups
          .filter((group) => group.includePatterns?.includes(file))
          .map((group) => group.shard_name),
        file,
      ).toEqual([owner]);
    }
  },
);

it.each(["blacksmith", "github", "hybrid"])(
  "plans a changed fork embedded-runner test under its owner's environment and its own timing key (%s)",
  (runnerBackend) => {
    const ownerGroups = ownerPlan(runnerBackend).flatMap((job) => job.groups);
    for (const [file, ownerName] of continuationOwners) {
      const selected = createChangedNodeTestShards([file], { runnerBackend }) ?? [];
      if (ownerName !== embedded) {
        expect(
          selected.some((job) => job.targets?.includes(file)),
          `selected target for ${file}`,
        ).toBe(true);
        continue;
      }
      const group = expectDefined(
        selected
          .flatMap((job) => job.groups ?? [])
          .find((candidate) => candidate.includePatterns?.includes(file)),
        `selected group for ${file}`,
      );
      const owner = expectDefined(
        ownerGroups.find((candidate) => candidate.shard_name === group.shard_name),
        `full-plan owner for ${file}`,
      );
      expect(group.shard_name, file).toBe(ownerName);
      expect(group.env, file).toEqual(owner.env);
      expect(group.configs, file).toEqual(owner.configs);
      expect(group.runner, file).toBe(owner.runner);
      expect(group.timing_key, file).toContain("#selector-");
      expect(group.timing_key, file).not.toBe(group.shard_name);
      const { timings } = refitTestTimings(
        [1, 2].map((id) => ({
          id,
          createdAt: "2026-12-19T00:00:00Z",
          completeInventory: false,
          selectedInventory: true,
          logs: [
            {
              kind: "compact" as const,
              labels: ["blacksmith-8vcpu-ubuntu-2404"],
              text: [
                "2026-12-19T00:00:00Z OPENCLAW_VITEST_MAX_WORKERS: 2",
                `2026-12-19T00:00:00Z OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: ${encodeNodeTestGroups([group])}`,
                `2026-12-19T00:00:00Z [shard:${group.timing_key}] begin`,
                `2026-12-19T00:00:01Z [shard:${group.timing_key}] end (exit 0)`,
              ].join("\n"),
            },
          ],
        })),
      );
      expect(timings.compactGroupSeconds.blacksmith[group.timing_key!], file).toBe(1);
      expect(timings.compactGroupSeconds.blacksmith[group.shard_name], file).toBeUndefined();
    }
  },
);
