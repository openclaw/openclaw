import path from "node:path";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { captureSessionControllerSettlement } from "../../sessions/session-controller.lifecycle.js";
import { recordGatewaySessionRunFailure } from "../../sessions/session-run-error.js";
import { deriveSessionUnread } from "../../shared/session-unread.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionGoalFixture } from "../session-goal.test-support.js";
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

it("marks a retained-admission failure notice unread when lifecycle settlement skipped it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const readAt = Date.now() - 5_000;
    const target = {
      agentId: "main",
      sessionKey: "agent:main:retained-admission",
      sessionId: "retained-admission-session",
      storePath: path.join(state.sessionsDir(), "sessions.json"),
    };
    await upsertSessionEntryCore(target, {
      sessionId: target.sessionId,
      createdAt: readAt - 1_000,
      updatedAt: readAt,
      lastActivityAt: readAt - 500,
      lastReadAt: readAt,
      startedAt: readAt,
      lifecycleRunId: "retained-admission-run",
    });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      recordFailureNotice: false,
      event: {
        runId: "retained-admission-run",
        sessionId: target.sessionId,
        ts: Date.now(),
        data: {
          phase: "error",
          startedAt: readAt,
          endedAt: Date.now(),
          error: "retained admission fallback",
        },
      },
    });
    expect(deriveSessionUnread(loadSessionEntry(target))).toBe(false);
    await recordGatewaySessionRunFailure({
      target,
      runId: "retained-admission-run",
      error: "retained admission fallback",
    });
    const entry = loadSessionEntry(target);
    expect(entry?.lastActivityAt).toBeGreaterThan(readAt);
    expect(deriveSessionUnread(entry)).toBe(true);
  });
});
