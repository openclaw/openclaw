import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { loadSessionEntry, patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { captureSessionControllerSettlement } from "../../sessions/session-controller.lifecycle.js";
import { deriveSessionUnread } from "../../shared/session-unread.js";
import { createSessionGoalFixture } from "../session-goal.test-support.js";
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
