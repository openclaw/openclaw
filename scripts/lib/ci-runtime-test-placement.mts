import type { CompactNodeTestShard, NodeTestShardGroup } from "./ci-node-test-plan.mts";

export function rebalanceRuntimeTestJobs(
  jobs: CompactNodeTestShard[],
  {
    cost,
    admits,
    runnerRank,
    prepareRecipient,
  }: {
    cost: (groups: NodeTestShardGroup[]) => number;
    admits: (
      groups: NodeTestShardGroup[],
      seconds?: (groups: NodeTestShardGroup[]) => number,
    ) => boolean;
    runnerRank: (job: Pick<CompactNodeTestShard, "runner">) => number;
    prepareRecipient: (job: CompactNodeTestShard) => NodeTestShardGroup[] | undefined;
  },
) {
  const donors = jobs.filter((job) => job.pretestBuildMode === "runtime");
  for (const donor of donors.toSorted((a, b) => cost(b.groups) - cost(a.groups))) {
    if (admits(donor.groups)) {
      continue;
    }
    let best:
      | {
          recipient: CompactNodeTestShard;
          group: NodeTestShardGroup;
          groups: NodeTestShardGroup[];
          maximum: number;
          recipientSeconds: number;
        }
      | undefined;
    for (const group of donor.groups) {
      if (
        group.pretestBuildMode !== "runtime" ||
        group.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined
      ) {
        continue;
      }
      const remaining = donor.groups.filter((entry) => entry !== group);
      if (!admits(remaining)) {
        continue;
      }
      for (const recipient of jobs) {
        if (recipient === donor || runnerRank(recipient) < runnerRank(donor)) {
          continue;
        }
        const prepared = prepareRecipient(recipient);
        if (!prepared) {
          continue;
        }
        const combined = [...prepared, group];
        const recipientSeconds = cost(combined);
        const maximum = Math.max(cost(remaining), recipientSeconds);
        if (
          admits(combined, () => recipientSeconds) &&
          (!best ||
            maximum < best.maximum ||
            (maximum === best.maximum &&
              (recipientSeconds < best.recipientSeconds ||
                (recipientSeconds === best.recipientSeconds &&
                  recipient.checkName.localeCompare(best.recipient.checkName) < 0))))
        ) {
          best = { recipient, group, groups: combined, maximum, recipientSeconds };
        }
      }
    }
    if (best) {
      const { recipient, group, groups } = best;
      donor.groups = donor.groups.filter((entry) => entry !== group);
      recipient.groups = groups;
      recipient.pretestBuildMode = "runtime";
      recipient.planConcurrency = 1;
    }
  }
  for (const job of jobs) {
    if (job.pretestBuildMode === "runtime") {
      job.predictedSeconds = Math.ceil(cost(job.groups));
    }
  }
}
