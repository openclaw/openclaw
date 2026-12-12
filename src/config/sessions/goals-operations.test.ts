import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { mutateSessionGoal } from "./goals-operations.js";
import { createSessionGoal } from "./goals.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { useTempSessionsFixture } from "./test-helpers.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "./types.js";

describe("Goal operation persistence", () => {
  afterAll(clearRuntimeConfigSnapshot);
  const fixture = useTempSessionsFixture("openclaw-goal-operations-");
  const sessionKey = "agent:main:goal-operations";
  const sessionId = "goal-session-1";
  const now = Date.now();
  const scope = () => ({ agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() });
  const mutate = (
    operation: Parameters<typeof mutateSessionGoal>[0]["operation"],
    assertCurrent?: Parameters<typeof mutateSessionGoal>[0]["assertCurrent"],
  ) => mutateSessionGoal({ ...scope(), expectedSessionId: sessionId, operation, assertCurrent });
  const createGoal = (objective: string) => createSessionGoal({ ...scope(), objective });
  const editOperation = (operationId: string, goalId: string, objective: string) =>
    ({ operationId, action: "edit", goalId, objective }) as const;
  const watchIdentity = () => {
    const listener = vi.fn();
    onTestFinished(onSessionIdentityMutation(listener));
    return listener;
  };

  beforeEach(async () => {
    setRuntimeConfigSnapshot({});
    await upsertSessionEntryCore(scope(), {
      sessionId,
      updatedAt: now,
      status: "done",
      totalTokens: 100,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    });
  });

  it("commits a pause once and answers its retry from the row without a write", async () => {
    const goal = await createGoal("finish");
    const pause = { operationId: "pause-1", action: "pause", goalId: goal.id } as const;
    const first = await mutate(pause);
    expect(first.result).toMatchObject({ status: "updated", goal: { status: "paused" } });
    expect(first.sessionEntry?.goal?.status).toBe("paused");
    const retried = await mutate(pause);
    expect(retried).toEqual({ result: first.result });
    expect(loadSessionEntry(scope())?.goal).toEqual(first.result.goal);
  });

  it("starts the named goal once and leaves the transcript to chat", async () => {
    const start = {
      operationId: "send-1",
      action: "start",
      goalId: "goal-from-send",
      objective: "  clear the backlog \u{1f99e}\n",
    } as const;
    const first = await mutate(start);
    expect(first.result.goal).toMatchObject({ id: "goal-from-send", objective: start.objective });
    expect((await mutate(start)).sessionEntry).toBeUndefined();
    expect(await loadTranscriptEvents(scope())).toEqual([]);
  });

  it("refuses stale controls after the goal is cleared and replaced", async () => {
    const goal = await createGoal("first");
    const identityMutation = watchIdentity();
    const clear = { operationId: "clear-1", action: "clear", goalId: goal.id } as const;
    const cleared = await mutate(clear);
    expect(cleared.sessionEntry).toMatchObject({ sessionId, status: "done" });
    expect(identityMutation).not.toHaveBeenCalled();
    const replacement = await createGoal("second");
    await expect(
      mutate({ operationId: "pause-old", action: "pause", goalId: goal.id }),
    ).rejects.toMatchObject({ code: "goal-rebound" });
    expect(loadSessionEntry(scope())?.goal?.id).toBe(replacement.id);
  });

  it("refuses a write after the session rotates", async () => {
    const goal = await createGoal("finish");
    await replaceSessionEntry(scope(), { sessionId: "rotated", updatedAt: now });
    await expect(
      mutate({ operationId: "pause-1", action: "pause", goalId: goal.id }),
    ).rejects.toMatchObject({ code: "session-rebound" });
  });

  it("edits only the exact case-sensitive session without publishing an identity change", async () => {
    const target = { ...scope(), sessionKey: "agent:main:matrix:group:!Room:example.org" };
    const sibling = { ...scope(), sessionKey: "agent:main:matrix:group:!room:example.org" };
    await replaceSessionEntry(target, { sessionId, updatedAt: now });
    await replaceSessionEntry(sibling, { sessionId: "sibling-session", updatedAt: now });
    const goal = await createSessionGoal({ ...target, objective: "target objective" });
    await createSessionGoal({ ...sibling, objective: "sibling objective" });
    const beforeSibling = loadSessionEntry(sibling);
    const identityMutation = watchIdentity();
    const edited = await mutateSessionGoal({
      ...target,
      expectedSessionId: sessionId,
      operation: editOperation("edit-case-sensitive", goal.id, "updated target"),
    });
    expect(edited.result.goal?.objective).toBe("updated target");
    expect(loadSessionEntry(target)?.goal?.objective).toBe("updated target");
    expect(loadSessionEntry(sibling)).toEqual(beforeSibling);
    expect(identityMutation).not.toHaveBeenCalled();
  });

  it("keeps later Goal edits behind an accepted edit's authority preparation", async () => {
    const goal = await createGoal("original");
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const first = mutate(
      editOperation("fifo-first", goal.id, "first"),
      Object.assign(() => {}, {
        async prepareSessionSource() {
          entered.resolve();
          await release.promise;
          return { assertCurrent() {}, checks: [] };
        },
      }),
    );
    let second: ReturnType<typeof mutateSessionGoal> | undefined;
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        first,
        "Goal edit skipped authority preparation",
      );
      second = mutate(editOperation("fifo-second", goal.id, "second"));
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
    }
    expect((await first).result.goal?.objective).toBe("first");
    expect((await second)?.result.goal?.objective).toBe("second");
    expect(loadSessionEntry(scope())?.goal?.objective).toBe("second");
  });

  it.each(["transaction", "commit"] as const)(
    "rolls back the goal write when authority closes at $0",
    async (stage) => {
      const goal = await createGoal("finish");
      let admitted = false;
      using writer = probe.writerLock(
        resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolveSqliteScope(scope()))),
      );
      const assertCurrent = () => {
        if (admitted) {
          throw new Error("Goal caller closed");
        }
      };
      const spy = probe.admission(workerAdmission, (request, grant, callback) => {
        if (
          request.stage === stage &&
          isRecord(request.facts) &&
          (stage === "transaction"
            ? request.facts.publication === undefined
            : isRecord(request.facts.publication) &&
              request.facts.publication.kind === "session-entry-patch-committed")
        ) {
          writer.observe(request.stage);
          admitted = true;
        }
        callback(request, grant);
      });
      onTestFinished(() => spy.mockRestore());
      await expect(
        mutate(
          { operationId: `pause-${stage}`, action: "pause", goalId: goal.id },
          Object.assign(assertCurrent, {
            async prepareSessionSource() {
              return { assertCurrent, checks: [] };
            },
          }),
        ),
      ).rejects.toThrow("Goal caller closed");
      expect(admitted).toBe(true);
      expect(writer.observed).toEqual([
        stage === "transaction" ? "transaction:free" : "commit:held",
      ]);
      expect(loadSessionEntry(scope())?.goal).toEqual(goal);
    },
  );
});
