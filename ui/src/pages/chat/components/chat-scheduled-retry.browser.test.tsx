import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { phase } from "../../../test-helpers/solid-menu.tsx";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { ChatNotice } from "./chat-notice-view.tsx";
import { createChatRetryTimer } from "./chat-scheduled-retry.tsx";

afterEach(() => vi.useRealTimers());

it("retires a local wait when its scope changes without losing manual retry or details", async () => {
  const now = Date.now();
  const [resetAt, setResetAt] = createSignal(now + 30 * 24 * 60 * 60 * 1_000);
  const retry = vi.fn();
  const register = async () => () => undefined;
  const onError = vi.fn();
  const [draft, setDraft] = createSignal("");
  const [snapshot, setSnapshot] = createSignal(0);
  const [draftRevision, setDraftRevision] = createSignal(0);
  const [active, setActive] = createSignal(true);
  const [presented, setPresented] = createSignal(true);
  const [connection, setConnection] = createSignal(1);
  const [model, setModel] = createSignal("original");
  const [switching, setSwitching] = createSignal(false);
  const props: Parameters<typeof createChatRetryTimer>[0] = () => {
    snapshot();
    return {
      connected: true,
      sessionKey: "agent:main:retry",
      currentSessionId: "session",
      currentAgentId: "main",
      draft: draft(),
      draftRevision: draftRevision(),
      ownsComposer: active(),
      modelSwitching: switching(),
      sending: false,
      selectedSession: {
        key: "agent:main:retry",
        kind: "direct",
        status: "failed",
        lastRunId: "failed-run",
        sessionModelRevision: model(),
      },
    };
  };
  const view = mountSolid(() => {
    const timer = createChatRetryTimer(props, presented, connection, register, onError);
    return (
      <ChatNotice
        item={{
          kind: "notice",
          key: "failure",
          label: "",
          text: "",
          timestamp: 1,
          runError: {
            runId: "failed-run",
            summary: "Quota exhausted",
            cause: {
              provider: "fixture",
              failoverReason: "rate_limit",
              rateLimitResetAt: resetAt(),
            },
          },
        }}
        recovery={{
          sessionKey: "agent:main:retry",
          currentAgentId: "main",
          failureActionsRunId: "failed-run",
          onRetryRun: (runId) => {
            timer.cancel();
            retry(runId);
          },
          retryTimer: switching() ? undefined : timer.retryTimer,
        }}
      />
    );
  });
  const toggle = view.container.querySelector<HTMLButtonElement>(".chat-run-failure__toggle")!;
  const panel = view.container.querySelector<HTMLElement>(".chat-run-failure__panel")!;
  await userEvent.click(toggle);
  await phase(panel, "open");
  expect(panel.ownerDocument).toBe(toggle.ownerDocument);
  expect(view.container.querySelector(".chat-run-failure__log")?.textContent).toBe(
    "Quota exhausted",
  );
  await userEvent.keyboard("{Escape}");
  await phase(panel, "hidden");

  view.getByRole("button", { name: /^Try at / }).click();
  flush();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  expect(view.queryByRole("button", { name: "Cancel" })).not.toBeNull();
  expect(retry).not.toHaveBeenCalled();
  view.getByRole("button", { name: "Cancel" }).click();
  setResetAt(now + 120_000);
  flush();

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const changes: Array<readonly [() => void, () => void]> = [
    [() => setDraft("edited"), () => setDraft("")],
    [() => setDraftRevision(1), () => setDraftRevision(2)],
    [() => setActive(false), () => setActive(true)],
    [() => setPresented(false), () => setPresented(true)],
    [() => setConnection(2), () => setConnection(1)],
    [() => setModel("replacement"), () => setModel("original")],
    [() => setSwitching(true), () => setSwitching(false)],
  ];
  for (const [change, restore] of changes) {
    vi.setSystemTime(now);
    view.getByRole("button", { name: /^Try at / }).click();
    flush();
    expect(view.getByRole("button", { name: "Cancel" })).not.toBeNull();
    change();
    flush();
    restore();
    flush();
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(retry).not.toHaveBeenCalled();
  }
  vi.setSystemTime(now);
  view.getByRole("button", { name: /^Try at / }).click();
  flush();
  view.getByRole("button", { name: "Cancel" }).click();
  flush();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(retry).not.toHaveBeenCalled();
  vi.setSystemTime(now);
  setResetAt(now + 30 * 24 * 60 * 60 * 1_000);
  flush();
  view.getByRole("button", { name: /^Try at / }).click();
  flush();
  await vi.advanceTimersByTimeAsync(2_147_483_647);
  expect(retry).not.toHaveBeenCalled();
  expect(view.queryByRole("button", { name: "Cancel" })).not.toBeNull();
  await vi.advanceTimersByTimeAsync(resetAt() - Date.now());
  expect(retry).toHaveBeenCalledExactlyOnceWith("failed-run");
  retry.mockClear();
  vi.setSystemTime(now);
  setResetAt(now + 120_000);
  flush();
  view.getByRole("button", { name: /^Try at / }).click();
  flush();
  setSnapshot(1);
  flush();
  expect(
    view.queryByRole("button", { name: "Cancel" }),
    "unchanged pane snapshot must keep an armed retry",
  ).not.toBeNull();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(retry).toHaveBeenCalledExactlyOnceWith("failed-run");
  retry.mockClear();
  view.getByRole("button", { name: "Try again" }).click();
  expect(retry).toHaveBeenCalledExactlyOnceWith("failed-run");
  expect(onError).not.toHaveBeenCalled();
});
