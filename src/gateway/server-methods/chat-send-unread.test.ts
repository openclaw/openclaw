import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  readLatestSessionTranscriptReport,
} from "../../config/sessions/session-accessor.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.transcript.js";
import { claimAgentRunContext } from "../../infra/agent-run-registry.js";
import { isGoalContinuationInputProvenance } from "../../sessions/input-provenance.js";
import { captureSessionControllerSettlement } from "../../sessions/session-controller.lifecycle.js";
import { recordGatewaySessionRunFailure } from "../../sessions/session-run-error.js";
import { deriveSessionUnread } from "../../shared/session-unread.js";
import { createSessionGoalFixture } from "../session-goal.test-support.js";
import * as sessionLifecycleState from "../session-lifecycle-state.js";
import { persistGatewaySessionLifecycleEvent } from "../session-lifecycle-state.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { handleSessionGoalContinuationChat } from "./chat-send-handler.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

async function seedReadSession(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  extra: Record<string, unknown> = {},
) {
  const readAt = Date.now() - 5_000;
  const lastActivityAt = readAt - 500;
  await patchSessionEntryCore(fixture.scope, () => ({
    createdAt: readAt - 1_000,
    lastActivityAt,
    lastReadAt: readAt,
    status: "done",
    ...extra,
  }));
  return { lastActivityAt, readAt };
}

async function settleFailedSend(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  signal: AbortSignal,
) {
  await withinTest(
    captureSessionControllerSettlement({
      scope: fixture.scope.storePath,
      identities: [fixture.scope.sessionKey, fixture.scope.sessionId],
    }),
    signal,
  );
}

it("marks a browser-visible chat turn unread when it fails before agent takeover", async ({
  signal,
}) => {
  const fixture = await createFixture({ active: false });
  const seeded = await seedReadSession(fixture);
  dispatchInboundMessageMock.mockReset();
  dispatchInboundMessageMock.mockRejectedValue(new Error("worker unavailable before takeover"));
  fixture.params.idempotencyKey = "visible-failed-before-takeover";
  try {
    await fixture.send();
    await settleFailedSend(fixture, signal);
    const entry = loadSessionEntry(fixture.scope);
    expect(entry).toMatchObject({ status: "failed" });
    expect(entry?.lastActivityAt).toBeGreaterThan(seeded.readAt);
    expect(deriveSessionUnread(entry)).toBe(true);
  } finally {
    await fixture.cleanup();
  }
});

it("keeps hidden Goal settlement read when it fails before agent takeover", async ({ signal }) => {
  const fixture = await createFixture({ active: false });
  const seeded = await seedReadSession(fixture, {
    goal: createSessionGoalFixture("goal-1", "Finish the requested work"),
  });
  dispatchInboundMessageMock.mockReset();
  dispatchInboundMessageMock.mockRejectedValue(
    new Error("goal worker unavailable before takeover"),
  );
  fixture.params.idempotencyKey = "goal-failed-before-takeover";
  fixture.params.message = "Continue pursuing the current goal.";
  try {
    await fixture.send(vi.fn(), undefined, fixture.params, handleSessionGoalContinuationChat);
    await settleFailedSend(fixture, signal);
    const entry = loadSessionEntry(fixture.scope);
    expect(entry).toMatchObject({ status: "failed" });
    expect(entry?.lastActivityAt).toBe(seeded.lastActivityAt);
    expect(deriveSessionUnread(entry)).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

it.for(["followup", "steer"] as const)(
  "marks a retained %s dispatch fallback unread when lifecycle settlement skipped the notice",
  async (queueMode, { signal }) => {
    const fixture = await createFixture({ active: false });
    fixture.params.queueMode = queueMode;
    const seeded = await seedReadSession(fixture);
    dispatchInboundMessageMock.mockReset();
    dispatchInboundMessageMock.mockRejectedValue(new Error("retained admission fallback"));
    fixture.params.idempotencyKey = "retained-admission-fallback";
    const persistSpy = vi
      .spyOn(sessionLifecycleState, "persistGatewaySessionLifecycleEvent")
      .mockResolvedValue(undefined);
    try {
      await fixture.send();
      await settleFailedSend(fixture, signal);
      expect(persistSpy).toHaveBeenCalled();
      const notice = await readLatestSessionTranscriptReport(fixture.scope, [
        "run-failed-before-reply",
      ]);
      const entry = loadSessionEntry(fixture.scope);
      expect(notice).toMatchObject({ ok: true, value: { customType: "run-failed-before-reply" } });
      expect(entry?.lastActivityAt).toBeGreaterThan(seeded.readAt);
      expect(deriveSessionUnread(entry)).toBe(true);
    } finally {
      persistSpy.mockRestore();
      await fixture.cleanup();
    }
  },
);

it("keeps lastActivityAt at the committed notice timestamp across a concurrent read acknowledgement", async () => {
  const fixture = await createFixture({ active: false });
  const seeded = await seedReadSession(fixture);
  try {
    const pending = recordGatewaySessionRunFailure({
      target: fixture.scope,
      runId: "atomic-notice-run",
      error: "atomic notice commit",
    });
    const readAt = Date.now();
    await patchSessionEntryCore(fixture.scope, () => ({ lastReadAt: readAt }));
    await pending;
    const events = await loadTranscriptEvents(fixture.scope);
    const notice = [...events]
      .toReversed()
      .find(
        (event) =>
          event &&
          typeof event === "object" &&
          "customType" in event &&
          event.customType === "run-failed-before-reply",
      );
    const noticeAt =
      notice && typeof notice === "object" && "timestamp" in notice
        ? Date.parse(String(notice.timestamp))
        : Number.NaN;
    const entry = loadSessionEntry(fixture.scope);
    expect(noticeAt).toBeGreaterThanOrEqual(readAt);
    expect(entry?.lastActivityAt).toBe(noticeAt);
    expect(entry?.lastActivityAt).toBeGreaterThan(seeded.readAt);
    expect(deriveSessionUnread(entry)).toBe(true);
  } finally {
    await fixture.cleanup();
  }
});

it("keeps a visible failure unread when a Goal resume arrives during settlement", async ({
  signal,
}) => {
  const fixture = await createFixture({ active: false });
  const seeded = await seedReadSession(fixture, {
    goal: createSessionGoalFixture("goal-overlap", "Finish the requested work"),
  });
  dispatchInboundMessageMock.mockReset();
  dispatchInboundMessageMock.mockRejectedValue(new Error("visible failure during goal resume"));
  fixture.params.idempotencyKey = "visible-failure-during-goal-resume";
  try {
    await fixture.send();
    fixture.params.idempotencyKey = "goal-resume-during-visible-settlement";
    fixture.params.message = "Continue pursuing the current goal.";
    await fixture.send(vi.fn(), undefined, fixture.params, handleSessionGoalContinuationChat);
    await settleFailedSend(fixture, signal);
    const entry = loadSessionEntry(fixture.scope);
    expect(entry?.lastActivityAt).toBeGreaterThan(seeded.readAt);
    expect(deriveSessionUnread(entry)).toBe(true);
  } finally {
    await fixture.cleanup();
  }
});

it("keeps an automatic session_goal_continue failure read", async () => {
  const fixture = await createFixture({ active: false });
  const seeded = await seedReadSession(fixture, {
    goal: createSessionGoalFixture("goal-auto", "Finish the requested work"),
  });
  const provenance = { kind: "internal_system" as const, sourceTool: "session_goal_continue" };
  expect(isGoalContinuationInputProvenance(provenance)).toBe(true);
  claimAgentRunContext("automatic-goal-continue", {
    sessionKey: fixture.scope.sessionKey,
    sessionId: fixture.scope.sessionId,
    unreadVisible: isGoalContinuationInputProvenance(provenance) ? false : undefined,
  });
  try {
    await persistGatewaySessionLifecycleEvent({
      sessionKey: fixture.scope.sessionKey,
      agentId: fixture.scope.agentId,
      event: {
        runId: "automatic-goal-continue",
        sessionId: fixture.scope.sessionId,
        ts: Date.now(),
        data: {
          phase: "error",
          startedAt: seeded.readAt,
          endedAt: Date.now(),
          error: "automatic goal continuation failed",
        },
      },
    });
    const entry = loadSessionEntry(fixture.scope);
    expect(entry?.lastActivityAt).toBe(seeded.lastActivityAt);
    expect(deriveSessionUnread(entry)).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});
