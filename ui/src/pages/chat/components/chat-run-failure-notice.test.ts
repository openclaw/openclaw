// @vitest-environment jsdom
import { createComponent } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../../app/context.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { mountSolid as mountStatefulSolid } from "../../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createHarnessUpdateSession } from "../chat-pane-session-operations.runtime.ts";
import { createChatPaneRunRecoveryActions } from "../chat-pane-state.ts";
import { projectChatSystemNotice } from "../chat-system-notice.ts";
import { renderChatComposerNotices } from "../chat-view-notices.tsx";
import { ChatNotice } from "./chat-notice-view.tsx";
import { nativeRows } from "./chat-transcript-rows.ts";

let container: HTMLDivElement;
let noticeView: { update: (props: Parameters<typeof ChatNotice>[0]) => void } | undefined;
const query = (selector: string) => container.querySelector<HTMLElement>(selector);
const part = (name: string) => query(`.chat-run-failure__${name}`);
const retry = () => query(".chat-run-failure__retry")?.click();
async function copy(summary: string) {
  query('button[aria-label="Copy error"]')?.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(summary);
}
const failure = (summary: string) => ({
  kind: "notice" as const,
  key: "failure",
  label: "",
  text: "",
  timestamp: 1,
  runError: { runId: "run-a", summary },
});
function drawNotice(
  item: Parameters<typeof ChatNotice>[0]["item"],
  recovery?: Parameters<typeof ChatNotice>[0]["recovery"],
) {
  const props: Parameters<typeof ChatNotice>[0] = { item, recovery };
  if (noticeView) {
    noticeView.update(props);
  } else {
    noticeView = mountStatefulSolid(ChatNotice, props, container);
  }
}
const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  noticeView = undefined;
  vi.useFakeTimers();
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  container = document.body.appendChild(document.createElement("div"));
});

afterEach(async () => {
  container.remove();
  await Promise.resolve();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("commits a cached failure summary with its transcript row", () => {
  mountStatefulSolid(nativeRows.notice, { item: failure("Cached failure details") }, container);
  expect(container.querySelector('[data-chat-row-key="failure"]')).not.toBeNull();
  expect(container.querySelector(".chat-run-failure__log")?.textContent).toBe(
    "Cached failure details",
  );
});

it("replaces the canonical failed run row with one line-icon notice and explicit actions", async () => {
  const summary = "⚠️ The AI service needs a short break. Please try again in a few minutes.";
  const message = {
    role: "custom",
    content: summary,
    timestamp: 1,
    openclawRunError: { runId: "run-a", summary },
  };
  const items = projectChatSystemNotice({ kind: "message", key: "failure", message });
  expect(items).toHaveLength(1);
  const item = items[0];
  if (item?.kind !== "notice") {
    throw new Error("Expected failure notice");
  }
  const onRetry = vi.fn();
  drawNotice(item, { failureActionsRunId: "run-a", onRetryRun: onRetry });
  expect(container.textContent).toContain("Couldn’t finish this reply");
  expect(container.textContent).not.toContain("⚠");
  expect(part("icon")?.getAttribute("aria-hidden")).toBe("true");
  expect(query("details")).toBeNull();
  expect(container.textContent).not.toContain("Change model");
  expect(part("summary")).toBeNull();
  expect(part("log")?.textContent).toBe(
    "The AI service needs a short break. Please try again in a few minutes.",
  );
  await copy(summary);
  retry();
  expect(onRetry).toHaveBeenCalledExactlyOnceWith("run-a");
  for (const runId of ["run-a", "run-b"]) {
    const view = mountSolid(() =>
      renderChatComposerNotices({ messages: [message], runError: { runId, summary } }),
    );
    await waitForSolid(() =>
      expect(view.container.querySelector(".chat-error") === null).toBe(runId === "run-a"),
    );
  }
});

it("updates text and callbacks without closing the open details", async () => {
  const onRetry = vi.fn();
  const item = failure("First failure\nFirst details");
  drawNotice(item, { failureActionsRunId: "run-a", onRetryRun: onRetry });
  const host = query("openclaw-chat-run-failure-notice");
  expect(part("summary")?.textContent).toBe("First failure");
  expect(part("log")?.textContent).toBe("First failure\nFirst details");
  part("toggle")?.click();
  expect(part("toggle")?.getAttribute("aria-expanded")).toBe("true");

  const nextRetry = vi.fn();
  const detail = `${"Long failure ".repeat(30)}\nUpdated details`;
  const summary = `⚠️ ${detail}`;
  drawNotice(
    { ...item, runError: { runId: "run-a", summary } },
    { failureActionsRunId: "run-a", onRetryRun: nextRetry },
  );
  expect(query("openclaw-chat-run-failure-notice")).toBe(host);
  expect(part("toggle")?.getAttribute("aria-expanded")).toBe("true");
  expect(part("summary")).toBeNull();
  expect(part("log")?.textContent).toBe(detail);
  retry();
  expect(onRetry).not.toHaveBeenCalled();
  expect(nextRetry).toHaveBeenCalledExactlyOnceWith("run-a");
  await copy(summary);
});

it.each([
  { failureActionsRunId: "run-b" },
  { failureActionsRunId: "run-a", runActive: true },
  { failureActionsRunId: "run-a", runWorking: true },
])("removes recovery actions when the run is no longer eligible: %j", async (recovery) => {
  const item = failure("Failure details");
  const actions = { onRetryRun: vi.fn() };
  drawNotice(item, { failureActionsRunId: "run-a", ...actions });
  expect(query(".chat-run-failure__retry")).not.toBeNull();
  drawNotice(item, { ...recovery, ...actions });
  expect(query(".chat-run-failure__retry")).toBeNull();
  expect(query('button[aria-label="Copy error"]')).not.toBeNull();
});

it("keeps ordinary assistant warning text as authored content", () => {
  const item = {
    kind: "message" as const,
    key: "text",
    message: { role: "assistant", content: "⚠️ A warning written by the assistant" },
  };
  expect(projectChatSystemNotice(item)).toEqual([item]);
});

it("keeps undated history historical without inventing a display or DOM timestamp", () => {
  for (const timestamp of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const [item] = projectChatSystemNotice({
      kind: "message",
      key: "retained",
      message: { role: "custom", timestamp, openclawRunError: failure("Unavailable").runError },
    });
    if (item?.kind !== "notice") {
      throw new Error("Expected failure notice");
    }
    expect(item.timestamp).toBeUndefined();
    drawNotice(item);
    expect(part("repeat")?.textContent?.trim()).toBe("· Previous");
    expect(query("[data-run-failure]")?.hasAttribute("data-ts")).toBe(false);
    expect(query(".chat-run-failure__retry")).toBeNull();
  }
});

it("shows the saved local day and time after midnight and respects explicit in-flight ownership", () => {
  const saved = new Date(2026, 11, 10, 23, 59);
  vi.setSystemTime(new Date(2026, 11, 11, 0, 1));
  const item = { ...failure("Unavailable"), timestamp: saved.getTime() };
  drawNotice(item);
  const stamp = new Intl.DateTimeFormat("en", { dateStyle: "short", timeStyle: "short" }).format(
    saved,
  );
  expect(part("repeat")?.textContent).toContain(stamp);
  expect(query("[data-run-failure]")?.getAttribute("data-ts")).toBe(String(saved.getTime()));
  drawNotice(item, { runId: "run-a", runWorking: true });
  expect(part("repeat")?.textContent).not.toContain("Previous");
  expect(query(".chat-run-failure__retry")).toBeNull();
  drawNotice(item, { runId: "another", runActive: true });
  expect(part("repeat")?.textContent).toContain("Previous");
});

it("shows a repeat count only for repeated failures", () => {
  const item = { ...failure("Rate-limit recovery stopped"), repeatCount: 3 };
  drawNotice(item);
  expect(part("repeat")?.textContent).toContain("· 3 times");
  for (const repeatCount of [1, undefined]) {
    drawNotice({ ...item, repeatCount });
    expect(part("repeat")?.textContent).not.toContain("times");
  }
});

it("names a provider's billing problem with its declared label and sends its fix to Models", () => {
  const navigate = vi.fn<ApplicationContext["navigate"]>();
  const onRetryRun = vi.fn<(runId: string) => void>();
  // The provider plugin's declared label arrives on the chat's model catalog rows.
  const modelCatalog = [
    { id: "acme-large", name: "Acme Large", provider: "acme", providerName: "Acme Cloud Plan" },
  ];
  const draw = (failoverReason: string, recovery: Parameters<typeof ChatNotice>[0]["recovery"]) =>
    mountSolid(
      () =>
        createComponent(ApplicationProvider, {
          value: { navigate } as unknown as ApplicationContext,
          get children() {
            return createComponent(ChatNotice, {
              item: {
                ...failure("Provider error"),
                runError: {
                  runId: "run-a",
                  summary: "Provider error",
                  cause: { provider: "acme", failoverReason },
                },
              },
              recovery,
              modelCatalog,
            });
          },
        }),
      { container },
    );
  const current = { failureActionsRunId: "run-a", onRetryRun };
  for (const reason of ["auth", "billing"]) {
    for (const recovery of [
      undefined,
      { failureActionsRunId: "other" },
      { ...current, runWorking: true },
      { ...current, runActive: true },
    ]) {
      const view = draw(reason, recovery);
      expect(query(".chat-run-failure__retry")).toBeNull();
      view.unmount();
    }
  }
  const billing = draw("billing", current);
  expect(part("title")?.textContent).toBe("Acme Cloud Plan reports a billing problem");
  const buttons = container.querySelectorAll<HTMLButtonElement>(".chat-run-failure button.btn");
  const openModels = buttons[0];
  expect(buttons).toHaveLength(1);
  expect(openModels?.textContent).toBe("Open Models");
  expect(openModels?.classList.contains("primary")).toBe(true);
  openModels?.click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("model-providers", {
    search: "?provider=acme",
  });
  expect(onRetryRun).not.toHaveBeenCalled();
  billing.unmount();

  // A failure another attempt can fix keeps its generic title and Try again.
  draw("overloaded", current);
  expect(part("title")?.textContent).toBe("Couldn’t finish this reply");
  expect(container.querySelectorAll(".chat-run-failure__retry")).toHaveLength(1);
  expect(query(".chat-run-failure__retry")?.classList.contains("primary")).toBe(true);
});

it("starts an OpenClaw update session only for a harness-update failure", async () => {
  vi.useRealTimers();
  const summary = 'gpt-6.2-sol needs a newer Codex. Update with "npm i -g @openai/codex".';
  const create = vi.fn<ApplicationContext["sessions"]["createResult"]>().mockResolvedValue({
    key: "agent:cx:update-session",
    initialRun: { status: "started", runId: "update-run" },
  });
  const open = vi.fn();
  const actions = createChatPaneRunRecoveryActions(
    {
      sessionKey: "agent:cx:failed",
      connected: true,
      chatRunId: null,
      chatSending: false,
      handleSendChat: vi.fn(),
    },
    {
      canSend: true,
      isCurrent: () => true,
      latestFailedRunId: () => "run-a",
      onStartNewSession: (failureSummary) =>
        createHarnessUpdateSession(
          {
            agentId: "cx",
            sourceSessionKey: "agent:cx:failed",
            model: "openai/gpt-6.2-sol",
            create,
            open,
            signal: new AbortController().signal,
            isCurrent: () => true,
          },
          failureSummary,
        ),
    },
  );
  const item = failure(summary);
  const recovery = { failureActionsRunId: "run-a", ...actions };
  const start = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Start a new session",
    );
  // Matching prose alone must not offer an update.
  drawNotice(item, recovery);
  expect(start()).toBeUndefined();
  const updateItem = {
    ...item,
    runError: {
      ...item.runError,
      cause: { provider: "openai", code: "harness_update_required" as const },
    },
  };
  drawNotice(updateItem, { failureActionsRunId: "run-a" });
  expect(start()).toBeUndefined();
  drawNotice(updateItem, recovery);
  expect(start()?.classList.contains("primary")).toBe(true);
  expect(container.querySelectorAll(".chat-run-failure button.btn")).toHaveLength(1);
  start()?.click();
  await waitForSolid(() => expect(open).toHaveBeenCalledExactlyOnceWith("agent:cx:update-session"));
  expect(create).toHaveBeenCalledExactlyOnceWith(
    {
      agentId: "cx",
      model: "openai/gpt-6.2-sol",
      agentRuntime: "openclaw",
      message: expect.stringContaining(summary),
    },
    { signal: expect.any(AbortSignal) },
  );
});

it("keeps an update session incognito when the failed conversation was incognito", async () => {
  const create = vi.fn<ApplicationContext["sessions"]["createResult"]>().mockResolvedValue({
    key: "agent:cx:dashboard:incognito-update",
    initialRun: { status: "started", runId: "update-run" },
  });
  await createHarnessUpdateSession(
    {
      agentId: "cx",
      sourceSessionKey: "agent:cx:dashboard:incognito-failed",
      model: "openai/gpt-6.2-sol",
      create,
      open: vi.fn(),
      signal: new AbortController().signal,
      isCurrent: () => true,
    },
    "gpt-6.2-sol needs a newer Codex.",
  );
  // An ordinary session would persist the private conversation's error and follow-up; without
  // the model and OpenClaw runtime it could rerun on the outdated Codex harness.
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    agentId: "cx",
    incognito: true,
    model: "openai/gpt-6.2-sol",
    agentRuntime: "openclaw",
  });
});
