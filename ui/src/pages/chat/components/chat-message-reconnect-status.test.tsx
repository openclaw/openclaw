/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { queued } from "../chat-thread-fixtures.test-support.ts";
import { queuedSendThreadMessage } from "../chat-thread-items.ts";
import { createChatMessageHarness } from "./chat-message-render.test-support.tsx";
import { createUserMessage } from "./chat-message.test-support.ts";

const harness = createChatMessageHarness();

const waiting = {
  connected: true,
  admissionPending: true,
  label: "Waiting for confirmation",
  discard: false,
} as const;

it.each([
  { ...waiting, state: "waiting-reconnect", attempts: 1 },
  { state: "waiting-reconnect", attempts: 1, connected: true, label: "Restoring…", discard: false },
  { state: "submitting", attempts: 1, connected: true, label: "Restoring…", discard: false },
  { state: "sending", attempts: 2, connected: true, label: undefined, discard: false },
  { ...waiting, state: "sending", attempts: 2 },
  {
    state: "waiting-reconnect",
    attempts: 0,
    connected: true,
    label: "Waiting to send",
    discard: false,
  },
  { state: "submitting", attempts: 0, connected: true, label: "Waiting to send", discard: true },
  { state: "sending", attempts: 1, connected: true, label: undefined, discard: false },
  { state: "waiting-idle", attempts: 1, connected: true, label: "Waiting to send", discard: false },
  {
    state: "waiting-reconnect",
    attempts: 1,
    connected: false,
    label: "Waiting for reconnect",
    discard: true,
  },
  {
    state: "waiting-reconnect",
    attempts: 0,
    connected: false,
    label: "Waiting for reconnect",
    discard: true,
  },
  { state: "held", attempts: 1, connected: true, label: "Needs review", discard: true },
  { state: "failed", attempts: 1, connected: true, label: "Not sent", discard: true },
] as const)(
  "shows $label for $state after $attempts attempts (connected=$connected)",
  (scenario) => {
    const { state, attempts, connected, label, discard } = scenario;
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const item = queued("question", "Question", 1_000, state, {
      admissionPending: "admissionPending" in scenario ? scenario.admissionPending : undefined,
      sendAttempts: attempts,
      sendRunId: "original-run",
    });
    const original = structuredClone(item);
    const onDiscardQueuedMessage = vi.fn();
    const onRetryQueuedMessage = vi.fn();
    harness.renderGroupedMessage(queuedSendThreadMessage(item), "user", {
      connected,
      onDiscardQueuedMessage,
      onRetryQueuedMessage,
    });
    vi.advanceTimersByTime(350);
    flush();
    expect(harness.elementText('.chat-send-status [role="status"]')).toBe(label);
    expect(Boolean(harness.element(".chat-send-status__discard"))).toBe(discard);
    expect(Boolean(harness.element(".chat-send-status__retry"))).toBe(
      state === "held" || state === "failed",
    );
    expect(onDiscardQueuedMessage).not.toHaveBeenCalled();
    expect(onRetryQueuedMessage).not.toHaveBeenCalled();
    expect(item).toEqual(original);

    const bubble = harness.element(".chat-bubble");
    harness.renderGroupedMessage(
      createUserMessage("Question", {
        timestamp: 1_000,
        __openclaw: { id: "committed", idempotencyKey: "original-run:user" },
      }),
      "user",
      { connected: true, onDiscardQueuedMessage, onRetryQueuedMessage },
    );
    flush();
    harness.expectAbsent(".chat-send-status");
    expect(harness.element(".chat-bubble")).toBe(bubble);
  },
);
