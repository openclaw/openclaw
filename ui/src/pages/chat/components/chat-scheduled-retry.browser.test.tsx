import { createSignal } from "solid-js";
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../../i18n/index.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { makeChatPageHost } from "../chat-pending-inputs.test-support.ts";
import { ChatNotice } from "./chat-notice-view.tsx";
import { createChatPaneRetryTimer } from "./chat-scheduled-retry.tsx";

beforeAll(() => import("./chat-failed-reply.tsx"));

afterEach(() => vi.useRealTimers());

it("dates both retry labels in the interface language until local midnight", async () => {
  const initialLocale = i18n.getLocale();
  onTestFinished(() => i18n.setLocale(initialLocale));
  await i18n.setLocale("de");
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 58));
  const resetAt = new Date(2027, 0, 1, 14, 30).getTime();
  const [armedRunId, setArmedRunId] = createSignal<string>();
  const view = mountSolid(() => (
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
          cause: { provider: "fixture", failoverReason: "rate_limit", rateLimitResetAt: resetAt },
        },
      }}
      recovery={{
        sessionKey: "agent:main:retry",
        currentAgentId: "main",
        failureActionsRunId: "failed-run",
        onRetryRun: () => {},
        retryTimer: { runId: armedRunId(), prepare: () => () => {}, cancel: () => {} },
      }}
    />
  ));
  const card = () => view.container.querySelector(".chat-run-failure--card");
  const time = new Date(resetAt).toLocaleTimeString("de", { hour: "numeric", minute: "2-digit" });
  await expect
    .poll(() => card()?.querySelector(".chat-run-failure__description")?.textContent)
    .toContain(time);
  const date = new Date(resetAt).toLocaleDateString("de", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const later = time + " (" + date + ")";
  const buttonLabels = () =>
    [...(card()?.querySelectorAll("button") ?? [])].map((button) => button.textContent?.trim());
  expect(buttonLabels()).toContainEqual(expect.stringContaining(later));
  setArmedRunId("failed-run");
  flush();
  const title = () => card()?.querySelector(".chat-run-failure__title")?.textContent;
  expect(title()).toContain(later);
  await vi.advanceTimersByTimeAsync(3_000);
  flush();
  expect(title()).toContain(time);
  expect(title()).not.toContain(later);
  setArmedRunId(undefined);
  flush();
  expect(buttonLabels()).toContainEqual(expect.stringContaining(time));
  expect(buttonLabels()).not.toContainEqual(expect.stringContaining(later));
});

it("keeps a wait through terminal publication and retires it when its scope changes", async () => {
  const now = Date.now();
  const [resetAt, setResetAt] = createSignal<number>();
  const retry = vi.fn();
  const [draft, setDraft] = createSignal("");
  const [snapshot, setSnapshot] = createSignal(0);
  const [aborted, setAborted] = createSignal<boolean>();
  const [draftRevision, setDraftRevision] = createSignal(0);
  const [presented, setPresented] = createSignal(true);
  const [connection, setConnection] = createSignal(1);
  const [model, setModel] = createSignal("original");
  const [runtime, setRuntime] = createSignal("claude-cli");
  const [switching, setSwitching] = createSignal(false);
  const [status, setStatus] = createSignal<"failed" | "running" | "done">("done");
  const [lastRunId, setLastRunId] = createSignal<string | undefined>("earlier-run");
  const sessionKey = "agent:main:retry";
  const state = makeChatPageHost({ requestHandlers: {}, sessionKey, currentSessionId: "session" });
  state.autoRetryRunId = "failed-run";
  state.chatRunError = { runId: "failed-run", summary: "Quota exhausted" };
  state.sessionsResult = {
    ts: now,
    path: "sessions",
    count: 1,
    defaults: { modelProvider: null, model: null, contextTokens: null },
    sessions: [
      {
        key: sessionKey,
        kind: "direct",
        get status() {
          return status();
        },
        get lastRunId() {
          return lastRunId();
        },
        updatedAt: now,
        get abortedLastRun() {
          return aborted();
        },
        get sessionModelRevision() {
          return model();
        },
        get agentRuntime() {
          return { id: runtime(), source: "session" as const };
        },
      },
    ],
  };
  const pendingSwitch = { [sessionKey]: Promise.resolve(true) };
  Object.defineProperty(state, "chatModelSwitchPromises", {
    get: () => (switching() ? pendingSwitch : {}),
  });
  const view = mountSolid(() => {
    const timer = createChatPaneRetryTimer(
      state,
      () => {
        snapshot();
        return state;
      },
      () => ({
        draft: draft(),
        draftRevision: draftRevision(),
        ownsComposer: presented(),
        addingCollaborator: false,
      }),
      connection,
    );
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
  const card = () => view.container.querySelector(".chat-run-failure--card");
  await expect
    .poll(() => card()?.querySelector(".chat-run-failure__description")?.textContent?.trim())
    .toBeTruthy();
  expect(card()?.textContent).not.toContain("Quota exhausted");

  expect(view.queryByRole("button", { name: "Cancel" })).toBeNull();
  setResetAt(now + 120_000);
  flush();
  expect(view.getByRole("button", { name: "Cancel" })).not.toBeNull();
  expect(retry).not.toHaveBeenCalled();
  setStatus("failed");
  setLastRunId("failed-run");
  flush();
  expect(
    view.queryByRole("button", { name: "Cancel" }),
    "publishing the same failed run must keep its automatic retry",
  ).not.toBeNull();
  state.chatRunError = null;
  setAborted(false);
  flush();
  view.getByRole("button", { name: "Cancel" }).click();
  flush();
  setSnapshot(1);
  flush();
  expect(view.getByRole("button", { name: /^Try again at / })).not.toBeNull();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const changes: Array<readonly [() => void, () => void]> = [
    [() => setStatus("running"), () => setStatus("failed")],
    [() => setAborted(true), () => setAborted(false)],
    [() => setDraft("edited"), () => setDraft("")],
    [() => setDraftRevision(1), () => setDraftRevision(2)],
    [() => setPresented(false), () => setPresented(true)],
    [() => setConnection(2), () => setConnection(1)],
    [() => setModel("replacement"), () => setModel("original")],
    [() => setRuntime("openclaw"), () => setRuntime("claude-cli")],
    [() => setSwitching(true), () => setSwitching(false)],
  ];
  for (const [change, restore] of changes) {
    vi.setSystemTime(now);
    view.getByRole("button", { name: /^Try again at / }).click();
    flush();
    expect(view.getByRole("button", { name: "Cancel" })).not.toBeNull();
    expect(
      card()?.querySelector(".chat-run-failure__description")?.textContent?.trim(),
    ).toBeTruthy();
    change();
    flush();
    restore();
    flush();
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(retry).not.toHaveBeenCalled();
  }
  state.chatRunError = { runId: "failed-run", summary: "Quota exhausted" };
  for (const completedRunId of [undefined, "failed-run", "newer-completed-run"]) {
    vi.setSystemTime(now);
    setLastRunId(completedRunId === undefined ? undefined : "failed-run");
    setStatus("failed");
    setResetAt(now + 121_000);
    flush();
    view.getByRole("button", { name: /^Try again at / }).click();
    flush();
    expect(view.queryByRole("button", { name: "Cancel" })).not.toBeNull();
    setLastRunId(completedRunId);
    setStatus("done");
    flush();
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull();
    if (completedRunId !== "newer-completed-run") {
      expect(view.queryByRole("button", { name: /^Try again at / })).toBeNull();
    }
    await vi.advanceTimersByTimeAsync(121_000);
    expect(retry).not.toHaveBeenCalled();
  }
  vi.setSystemTime(now);
  state.chatRunError = null;
  setLastRunId("failed-run");
  setStatus("failed");
  setResetAt(now + 120_000);
  flush();
  vi.setSystemTime(now);
  view.getByRole("button", { name: /^Try again at / }).click();
  flush();
  view.getByRole("button", { name: "Cancel" }).click();
  flush();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(retry).not.toHaveBeenCalled();
  vi.setSystemTime(now);
  const longReset = now + 30 * 24 * 60 * 60 * 1_000;
  setResetAt(longReset);
  flush();
  view.getByRole("button", { name: /^Try again at / }).click();
  flush();
  await vi.advanceTimersByTimeAsync(2_147_483_647);
  expect(retry).not.toHaveBeenCalled();
  expect(view.queryByRole("button", { name: "Cancel" })).not.toBeNull();
  await vi.advanceTimersByTimeAsync(longReset - Date.now());
  expect(retry).toHaveBeenCalledExactlyOnceWith("failed-run");
  retry.mockClear();
  vi.setSystemTime(now);
  setResetAt(now + 120_000);
  flush();
  view.getByRole("button", { name: /^Try again at / }).click();
  flush();
  setSnapshot(2);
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
});
