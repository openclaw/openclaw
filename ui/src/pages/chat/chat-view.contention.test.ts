/* @vitest-environment jsdom */

import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { cancelLayout, scheduleLayout } from "../../lib/layout-frame.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { findPrimaryButton } from "./chat-composer.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { getComposerTextarea, renderChatView } from "./chat-view.test-helpers.ts";
import { useTranscriptDom } from "./components/chat-transcript.test-support.ts";

beforeAll(() => import("./components/chat-failed-reply.tsx"));

useTranscriptDom(resetChatViewState);

const workingStatus = (container: HTMLElement) =>
  container.querySelector(".chat-working-indicator__status")?.textContent;

it.each([true, false])(
  "keeps a contention check separate from sending and the composer draft (connected=%s)",
  async (connected) => {
    const onRefresh = vi.fn();
    const onSend = vi.fn();
    const onDraftChange = vi.fn();
    const container = renderChatView({
      draft: "My unsent draft",
      connected,
      runError: { kind: "state_contention", summary: "Temporarily busy." },
      onRefresh,
      onSend,
      onDraftChange,
    });
    const input = getComposerTextarea(container);
    expect(input.value).toBe("My unsent draft");
    const refresh = () =>
      container.querySelector<HTMLButtonElement>(".chat-run-failure-row button");
    await waitForSolid(() => expect(refresh()?.textContent).toBe("Check status"));
    expect(refresh()?.disabled).toBe(!connected);
    expect(container.querySelector(".agent-chat__composer-notices [role=status]")).toBeNull();
    refresh()?.click();
    expect(onRefresh).toHaveBeenCalledTimes(connected ? 1 : 0);
    expect(onSend).not.toHaveBeenCalled();
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(input.value).toBe("My unsent draft");
  },
);

it.each([
  ["waiting_for_state", "Temporarily busy—waiting"],
  ["preparing_context", "Preparing reply"],
  ["answer", null],
  ["finishing", null],
] as const)("keeps Stop available during %s", async (phase, status) => {
  const onAbort = vi.fn();
  const onSend = vi.fn();
  if (!status) {
    const queuedLayout = {};
    scheduleLayout(queuedLayout, () => {});
    onTestFinished(() => cancelLayout(queuedLayout));
  }
  const container = renderChatView({
    canAbort: true,
    runActive: true,
    runId: "run-1",
    stream: status ? "" : "The answer is ready.",
    startupStatus: { state: "status", runId: "run-1", phase },
    onAbort,
    onSend,
  });
  expect(container.querySelector(".chat-send-btn--stop")).not.toBeNull();
  if (status) {
    await waitForSolid(() => expect(workingStatus(container)).toContain(status));
    expect(container.querySelector(".chat-error")).toBeNull();
  } else {
    await waitForSolid(() => expect(container.textContent).toContain("The answer is ready."));
    expect(container.querySelector(".chat-working-indicator")).toBeNull();
    expect(
      container.querySelector(".agent-chat__run-status-announcement")?.textContent?.trim(),
    ).toBe("");
  }
  const stop = container.querySelector<HTMLButtonElement>(".chat-send-btn--stop");
  expect(stop).not.toBeNull();
  stop?.click();
  expect(onAbort).toHaveBeenCalledOnce();
  expect(onSend).not.toHaveBeenCalled();
});

it.each([true, false])("stops a waiting run without changing the draft (canSend=%s)", (canSend) => {
  const onAbort = vi.fn();
  const onSend = vi.fn();
  const onDraftChange = vi.fn();
  const onAttachmentsChange = vi.fn();
  const container = renderChatView({
    draft: "Keep this unsent draft",
    canCompose: true,
    canSend,
    attachments: canSend ? [] : [{ id: "photo", mimeType: "image/png", fileName: "photo.png" }],
    onAttachmentsChange,
    canAbort: true,
    runActive: true,
    runId: "waiting-run",
    stream: "",
    startupStatus: { state: "status", runId: "waiting-run", phase: "waiting_for_state" },
    onAbort,
    onSend,
    onDraftChange,
  });
  const send = findPrimaryButton(container);
  expect(send.classList.contains("chat-send-btn--send")).toBe(true);
  expect(send.disabled).toBe(!canSend);
  const stop = container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
  expect(stop?.disabled).toBe(false);
  stop!.click();
  expect(onAbort).toHaveBeenCalledOnce();
  expect(onSend).not.toHaveBeenCalled();
  expect(onDraftChange).not.toHaveBeenCalled();
  expect(onAttachmentsChange).not.toHaveBeenCalled();
  expect(getComposerTextarea(container).value).toBe("Keep this unsent draft");
});

it("waits for startup progress rather than claiming preparation before the first status", async () => {
  const queuedLayout = {};
  scheduleLayout(queuedLayout, () => {});
  onTestFinished(() => cancelLayout(queuedLayout));
  const container = renderChatView({ runActive: true, stream: "" });
  await waitForSolid(() => expect(workingStatus(container)).toContain("Working"));
  expect(
    container.querySelector(".chat-working-indicator__status > span:first-child")?.className,
  ).toContain("sr-only");
});

it("does not claim work while a send waits on session settings", async () => {
  const container = renderChatView({
    runActive: false,
    canAbort: false,
    stream: null,
    queue: [
      {
        id: "pending-send",
        sessionKey: "main",
        text: "Continue",
        createdAt: 1,
        sendState: "waiting-model",
        sendSubmittedAtMs: 1,
      },
    ],
  });
  await waitForSolid(() =>
    expect(container.querySelector(".chat-group.user")?.textContent).toContain("Continue"),
  );
  expect(container.querySelector(".chat-working-indicator")).toBeNull();
  expect(container.querySelector(".chat-queue__item")).toBeNull();
});

it.each(["submitting", "sending"] as const)("awaits %s without Stop", async (sendState) => {
  const container = renderChatView({
    runActive: false,
    canAbort: false,
    stream: null,
    queue: [{ id: "pending-send", sessionKey: "main", text: "Continue", createdAt: 1, sendState }],
  });
  await waitForSolid(() => expect(workingStatus(container)).toContain("Working"));
  expect(container.querySelector(".chat-send-btn--stop")).toBeNull();
});
