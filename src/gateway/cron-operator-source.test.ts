import { describe, expect, it, vi } from "vitest";
import { participationAllowsTool } from "../agents/participation-ceiling.js";
import { createParticipationTestAuthority } from "../agents/participation-ceiling.test-support.js";
import { createTestCronOperatorSource } from "../cron/execution-context.test-support.js";
import { CronOperatorSourceError } from "../cron/operator-source-error.js";
import type { CronStoredJob } from "../cron/types.js";
import { retainCronControlSource, restoreCronOperatorSource } from "./cron-operator-source.js";
import { normalizeGatewayOperatorRecoverySnapshot } from "./operator-run-recovery-source.codec.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createHistoryJob, createReadService } from "./server-methods/cron-read.test-support.js";

function restore(signal?: AbortSignal) {
  return restoreCronOperatorSource({
    job: {
      id: "continuation",
      operatorSource: { source: { invalid: true }, executionRevision: "rev" },
    } as unknown as CronStoredJob,
    target: { agentId: "main", sessionKey: "agent:main:dashboard:continuation" },
    signal,
    deliveryAttemptFence: null,
  });
}

describe("restoreCronOperatorSource", () => {
  it("classifies an unusable stored source as an operator source failure", async () => {
    await expect(restore()).rejects.toBeInstanceOf(CronOperatorSourceError);
  });

  it("keeps an aborted attempt retryable instead of retiring the source", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await restore(controller.signal).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CronOperatorSourceError);
  });
});

it.each([false, true])(
  "retains participant limits through control-only edits (parentBound=%s)",
  (parentBound) => {
    const key = "agent:main:invited";
    const base = createTestCronOperatorSource(key).source;
    const ceiling = createParticipationTestAuthority({
      kind: "send",
      profileId: base.snapshot.profileId,
      sessionKey: key,
      tools: ["read"],
      permission: "read-only",
    }).participationCeiling!;
    const snapshot = normalizeGatewayOperatorRecoverySnapshot({
      ...base.snapshot,
      version: 2,
      participationCeiling: ceiling,
    })!;
    const source = parentBound
      ? { ...base, snapshot }
      : {
          version: 1 as const,
          kind: "gateway" as const,
          agentId: "main",
          sourceRunId: "run",
          snapshot,
        };
    const job: CronStoredJob = {
      ...createHistoryJob("main", key),
      id: "participant-control",
      createdAtMs: 1,
      updatedAtMs: 1,
      state: {},
      operatorSource: { source, executionRevision: "original" },
    };
    const context = createDirectChatContext({
      cron: createReadService({
        storePath: "/synthetic/participant-control",
        cronEnabled: false,
        enqueueSystemEvent() {},
        runIsolatedAgentJob: vi.fn(),
      }),
    });
    const read = vi.spyOn(context.cron, "getJob").mockReturnValue(job);
    try {
      for (const [fresh, allowsRead] of [
        [undefined, true],
        [base.snapshot, true],
        [
          normalizeGatewayOperatorRecoverySnapshot({
            ...snapshot,
            participationCeiling: { ...ceiling, tools: ["*"], permission: "workspace" },
          })!,
          true,
        ],
        [
          normalizeGatewayOperatorRecoverySnapshot({
            ...snapshot,
            participationCeiling: { ...ceiling, tools: [] },
          })!,
          false,
        ],
      ] as const) {
        const control = retainCronControlSource({
          job,
          nextJob: { ...job, enabled: true },
          context,
          capture: { operatorSource: fresh ? { ...source, snapshot: fresh } : undefined },
        });
        const retained = control.operatorSource?.snapshot.participationCeiling;
        expect.soft(retained).toMatchObject({
          kind: ceiling.kind,
          profileId: ceiling.profileId,
          sessionKey: ceiling.sessionKey,
          permission: "read-only",
          source: ceiling.source,
        });
        expect.soft(retained && participationAllowsTool(retained, "read")).toBe(allowsRead);
        expect.soft(retained && participationAllowsTool(retained, "exec")).toBe(false);
      }
      const unrelated = normalizeGatewayOperatorRecoverySnapshot({
        ...snapshot,
        participationCeiling: { ...ceiling, source: { ...ceiling.source, root: "/other" } },
      })!;
      expect(() =>
        retainCronControlSource({
          job,
          nextJob: { ...job, enabled: true },
          context,
          capture: { operatorSource: { ...source, snapshot: unrelated } },
        }),
      ).toThrow("one original invitation");
    } finally {
      read.mockRestore();
    }
  },
);
