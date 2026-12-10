import { expect, it, vi } from "vitest";
import { ApprovalNotifier } from "./autofill-approval-notice.js";

const finished = (granted: boolean, state = "resolved") => ({
  state,
  requestId: "request",
  entries: [{ entryId: "entry", granted, website: "https://example.com/login" }],
});

function setup(capture: () => Promise<unknown> = async () => ({})) {
  const events = {
    captureSessionEventTarget: vi.fn(capture),
    enqueueSessionEvent: vi.fn((_text: string, _options: unknown) => ({
      accepted: Promise.resolve({ ok: true }),
    })),
  };
  const warn = vi.fn();
  return { events, warn, notifier: new ApprovalNotifier(events as never, warn) };
}

const captured = { agentId: "main", sessionKey: "chat", expectedTarget: {} as never };

it("tells the agent how to continue only when a login was granted", async () => {
  const s = setup();
  await s.notifier.notify(captured, finished(true));
  await s.notifier.notify(captured, finished(false, "denied"));
  const texts = s.events.enqueueSessionEvent.mock.calls.map((call) => call[0]);
  expect(texts[0]).toBe(
    "1Password approved sign-in for example.com. Continue: open the sign-in page and fill it.",
  );
  expect(texts[1]).toContain("sign-in for example.com wasn't approved");
});

it("never wakes the session for a request that is still pending", async () => {
  const s = setup();
  await s.notifier.notify(captured, finished(false, "pending"));
  expect(s.events.enqueueSessionEvent).not.toHaveBeenCalled();
});

it("keys each notice so a retried wake never starts a second turn", async () => {
  const s = setup();
  await s.notifier.notify(captured, finished(true));
  expect(s.events.enqueueSessionEvent.mock.calls[0]![1]).toMatchObject({
    contextKey: "onepassword-approval:request",
    idempotencyKey: "onepassword-approval:request",
  });
});

it("reports a failed capture so the checker can retry it", async () => {
  const s = setup(async () => {
    throw new Error("session reset");
  });
  await expect(s.notifier.capture({ agentId: "main", sessionKey: "chat" })).rejects.toThrow(
    "session reset",
  );
  expect(s.warn).toHaveBeenCalledTimes(1);
});
