import { expect, it } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createFixture = useBrowserFollowupFixture();

const seen = "startup-visible";
const early = (followUpMode: "queue" | "steer" | "interrupt" = "queue") => ({
  expectedLeafEntryId: seen,
  earlyAdmission: { lastSeenMessageId: seen, followUpMode },
});

async function append(fixture: Awaited<ReturnType<typeof createFixture>>, eventId = seen) {
  await appendTranscriptMessage(fixture.scope, {
    eventId,
    message: { role: "assistant", content: "A displayed reply.", timestamp: 2 },
  });
}

it.each(["durable", "memory"] as const)(
  "checks startup fences in %s, then starts and replays exactly once",
  async (storage) => {
    await using fixture = await createFixture({
      storage,
      active: false,
      persistDuringDispatch: true,
    });
    await append(fixture);
    const p = { ...fixture.params, ...early("interrupt") };
    for (const [request, reason] of [
      [{ ...p, sessionId: "replaced" }, "session-incarnation-changed"],
      [{ ...p, expectedLeafEntryId: "old-branch" }, "active-leaf-changed"],
      [
        { ...p, earlyAdmission: { ...p.earlyAdmission, lastSeenMessageId: "unknown" } },
        "last-seen-message-changed",
      ],
    ] as const) {
      const refusal = await fixture.send(undefined, undefined, request);
      expect(refusal.mock.calls[0]).toMatchObject({
        0: false,
        2: { details: { earlyAdmission: "not-admitted", reason } },
      });
    }
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    const accepted = await fixture.send(undefined, undefined, p);
    expect(accepted.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
    await fixture.finishDispatch();
    const replay = await fixture.send(undefined, undefined, p);
    expect(replay.mock.calls[0]?.[0]).toBe(true);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    const conflict = await fixture.send(undefined, undefined, { ...p, ...early("steer") });
    expect(conflict.mock.calls[0]).toMatchObject({
      0: false,
      2: { details: { reason: "chat-request-conflict" } },
    });
  },
);

it("leaves the active run and older input intact when early interrupt would bypass FIFO", async () => {
  await using fixture = await createFixture({ active: true });
  const older = await fixture.send();
  expect(older.mock.calls[0]?.[0]).toBe(true);
  await append(fixture);
  const sent = await fixture.send(undefined, undefined, {
    ...fixture.params,
    ...early("interrupt"),
    idempotencyKey: "early-after-older",
  });
  expect(sent.mock.calls[0]).toMatchObject({
    0: false,
    2: { details: { earlyAdmission: "not-admitted", reason: "older-queued-input" } },
  });
  const fallback = await fixture.send(undefined, undefined, {
    ...fixture.params,
    idempotencyKey: "early-after-older",
    expectedLeafEntryId: seen,
    queueMode: "followup",
  });
  expect(fallback.mock.calls[0]?.[0]).toBe(true);
  expect(fixture.activeRun?.result).toBeNull();
  expect(fixture.activeRun?.abortSignal.aborted).toBe(false);
});

it("interrupts the exact active owner when no earlier input is queued", async () => {
  await using fixture = await createFixture({ active: true });
  await append(fixture);
  const sent = await fixture.send(undefined, undefined, {
    ...fixture.params,
    ...early("interrupt"),
  });
  expect(sent.mock.calls[0]?.[0]).toBe(true);
  expect(fixture.activeRun?.abortSignal.aborted).toBe(true);
});

it("does not redirect an early steer if the active owner cannot accept it", async () => {
  await using fixture = await createFixture({ active: true });
  await append(fixture);
  const sent = await fixture.send(undefined, undefined, {
    ...fixture.params,
    ...early("steer"),
  });
  expect(sent.mock.calls[0]).toMatchObject({
    0: false,
    2: { details: { earlyAdmission: "not-admitted", reason: "active-steer-unavailable" } },
  });
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  expect(fixture.activeRun?.abortSignal.aborted).toBe(false);
});
