// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunFailureCause } from "../../../../../src/shared/run-failure-notice.js";
import type { ApplicationContext } from "../../../app/context.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { mountSolid as mountStatefulSolid } from "../../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { projectChatFailureRetirements } from "../chat-failure-retirement.ts";
import { createChatPaneRunRecoveryActions } from "../chat-pane-run-recovery.ts";
import { createHarnessUpdateSession } from "../chat-pane-session-operations.runtime.ts";
import { projectChatSystemNotice } from "../chat-system-notice.ts";
import { renderChatComposerNotices } from "../chat-view-notices.tsx";
import { loadNoticeContent } from "../system-notice-kinds.ts";
import { ChatFailedReply as ChatNotice } from "./chat-failed-reply.tsx";
import { nativeRows } from "./chat-transcript-rows.ts";

let container: HTMLDivElement;
let noticeView: { update: (props: Parameters<typeof ChatNotice>[0]) => void } | undefined;
const query = (selector: string) => container.querySelector<HTMLElement>(selector);
const part = (name: string) => query(`.chat-run-failure__${name}`);
const retry = () => query(".chat-run-failure__retry")?.click();
const disclosureTarget =
  'details, summary, [popover], [aria-controls], [tabindex], [aria-label="Copy error"]';
const failure = (summary: string) => ({
  kind: "notice" as const,
  key: "failure",
  label: "",
  text: "",
  timestamp: 1,
  runError: { runId: "run-a", summary },
});
type NoticeError = NonNullable<Parameters<typeof ChatNotice>[0]["item"]["runError"]>;
function failureWith(summary: string, fields: Pick<NoticeError, "cause" | "presentation">) {
  const item = failure(summary);
  return { ...item, runError: { ...item.runError, ...fields } };
}
const rateLimitCause = () => ({ provider: "acme", model: "large", failoverReason: "rate_limit" });

function drawNotice(
  item: Parameters<typeof ChatNotice>[0]["item"],
  recovery?: Parameters<typeof ChatNotice>[0]["recovery"],
  modelCatalog?: Parameters<typeof ChatNotice>[0]["modelCatalog"],
) {
  const props: Parameters<typeof ChatNotice>[0] = { item, recovery, modelCatalog };
  if (noticeView) {
    noticeView.update(props);
  } else {
    noticeView = mountStatefulSolid(ChatNotice, props, container);
  }
}
beforeEach(() => {
  noticeView = undefined;
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement("div"));
});

afterEach(async () => {
  container.remove();
  await Promise.resolve();
  vi.clearAllTimers();
  vi.useRealTimers();
});

it.each([false, true])(
  "offers Continue without a rate-limit deadline only on a confirmed replacement (confirmed: %s)",
  (confirmed) => {
    const choose = vi.fn();
    const send = vi.fn(async () => {});
    const recovery = createChatPaneRunRecoveryActions(
      {
        sessionKey: "session-a",
        connected: true,
        chatRunId: null,
        chatSending: false,
        handleSendChat: send,
      },
      {
        canSend: true,
        isCurrent: () => true,
        latestFailedRunId: () => "run-a",
        canContinue: () => true,
        openFailureModelPicker: choose,
        readConfirmedModel: () =>
          confirmed ? { modelProvider: "alternate", model: "other" } : undefined,
      },
    );
    const item = failureWith("Rate limited", { cause: rateLimitCause() });
    drawNotice(item, { ...recovery, failureActionsRunId: "run-a" });
    const actions = [...container.querySelectorAll(".chat-run-failure__action")];
    expect(actions.map((action) => action.textContent)).toEqual(
      confirmed ? ["Choose another model", "Continue"] : ["Choose another model"],
    );
    expect(actions.map((action) => action.matches(".btn.primary"))).toEqual(
      confirmed ? [false, true] : [true],
    );
    expect(actions[0]?.querySelector("svg")).toBeNull();
    part("action")?.click();
    expect(choose).toHaveBeenCalledExactlyOnceWith();
    expect(send).not.toHaveBeenCalled();
    drawNotice(item, { ...recovery, failureActionsRunId: "run-b" });
    expect(part("actions")).toBeNull();
  },
);

it("offers the existing model picker for the provider-app-only free tier only when available", () => {
  const choose = vi.fn();
  const retryRun = vi.fn();
  const base = failure("Legacy provider error");
  const item = {
    ...base,
    runError: {
      ...base.runError,
      cause: {
        provider: "acme",
        failoverReason: "auth",
        code: "free_tier_client_restricted" as const,
      },
    },
  };
  const recovery = { failureActionsRunId: "run-a", onRetryRun: retryRun };
  drawNotice(item, recovery);
  expect(query(".chat-run-failure--card")).toBeNull();
  expect(part("action")).toBeNull();
  drawNotice(item, { ...recovery, onChooseRunFailureModel: choose });
  expect(part("title")?.textContent).toBe("Free tier restricted");
  expect(part("description")?.textContent).toContain("only in the model provider’s own app");
  expect(part("actions")?.textContent).toBe("Choose another model");
  part("action")?.click();
  expect(choose).toHaveBeenCalledExactlyOnceWith("run-a");
  expect(retryRun).not.toHaveBeenCalled();
  drawNotice(item, { ...recovery, onChooseRunFailureModel: choose, failureActionsRunId: "stale" });
  expect(part("action")).toBeNull();
});

it("preserves a saved rate-limit model name before the catalog is available", () => {
  drawNotice(
    failureWith("Rate limited", {
      cause: rateLimitCause(),
      presentation: {
        title: "Rate limit reached",
        description: "Acme is limiting requests to Example Large.",
      },
    }),
    { failureActionsRunId: "run-a", onChooseRunFailureModel: vi.fn() },
  );
  expect(part("description")?.textContent).toBe("Acme is limiting requests to Example Large.");
});

it("keeps diagnostics on actionable failures without displaying unclassified receipts", () => {
  const detail = "Upstream provider openai returned 429: Rate limit reached";
  const summary = `⚠️ The AI service is having trouble.\n\nError details: ${detail}`;
  drawNotice(
    failureWith(summary, {
      cause: { provider: "acme", model: "large", failoverReason: "billing" },
    }),
  );
  expect(part("title")?.textContent).toBe("Billing problem");
  expect(part("details")?.textContent).toBe(detail);
  const raw = failure(summary);
  drawNotice(raw);
  expect(query(".chat-run-failure-row")).toBeNull();
  expect(raw.runError.summary).toBe(summary);
  expect(query(disclosureTarget)).toBeNull();
});

it("offers one manual retry after the reset elapses without sending automatically", async () => {
  const handleSendChat = vi.fn(async () => {});
  const recovery = createChatPaneRunRecoveryActions(
    {
      sessionKey: "session-a",
      connected: true,
      chatRunId: null,
      chatSending: false,
      handleSendChat,
    },
    {
      canSend: true,
      isCurrent: () => true,
      latestFailedRunId: () => "run-a",
      canContinue: () => true,
      openFailureModelPicker: vi.fn(),
      readConfirmedModel: () => ({ modelProvider: "acme", model: "large" }),
    },
  );
  drawNotice(
    failureWith("Rate limited", {
      cause: { ...rateLimitCause(), rateLimitResetAt: Date.now() + 1_000 },
    }),
    { ...recovery, failureActionsRunId: "run-a" },
  );
  expect(part("retry")?.textContent).toBe("Try again");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(
    [...container.querySelectorAll(".chat-run-failure__retry")].map((action) => action.textContent),
  ).toEqual(["Try again"]);
  expect(handleSendChat).not.toHaveBeenCalled();
  retry();
  expect(handleSendChat).toHaveBeenCalledExactlyOnceWith(
    "Continue from where you stopped. Check which actions already completed before retrying anything.",
    { recoveryRunId: "run-a" },
  );
});

it("keeps a cached unclassified failure hidden before and after lazy loading", async () => {
  const summary = "Cached failure details\n  at synthetic stack frame";
  const item = failure(summary);
  mountStatefulSolid(nativeRows.notice, { item }, container);
  expect(query(".chat-run-failure-row")).toBeNull();
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(query(".chat-retired-failure")).not.toBeNull());
  expect(query(".chat-run-failure-row, button, " + disclosureTarget)).toBeNull();
  expect(container.textContent?.trim()).toBe("");
  expect(item.runError.summary).toBe(summary);
});

it("does not treat a curated legacy title as an available recovery", () => {
  const title = "The session ended before the reply was saved.";
  const item = failure(title + "\n  at synthetic stack frame");
  drawNotice(
    { ...item, runError: { ...item.runError, summaryAsTitle: true } },
    { failureActionsRunId: item.runError.runId, onRetryRun: vi.fn() },
  );
  expect(part("retry")).toBeNull();
  expect(query(".chat-run-failure-row")).toBeNull();
  expect(container.textContent?.trim()).toBe("");
  expect(query(disclosureTarget)).toBeNull();
});

it("hides retry-only transcript and live notices without altering the receipt", async () => {
  const summary = "The AI service needs a short break.";
  const message = {
    role: "custom",
    content: summary,
    timestamp: 1,
    openclawRunError: { runId: "run-a", summary },
  };
  const [item] = projectChatSystemNotice({ kind: "message", key: "failure", message });
  if (item?.kind !== "notice") {
    throw new Error("Expected failure notice");
  }
  const onRetry = vi.fn();
  drawNotice(item, { failureActionsRunId: "run-a", onRetryRun: onRetry });
  expect(query(".chat-run-failure-row")).toBeNull();
  expect(onRetry).not.toHaveBeenCalled();
  expect(message.openclawRunError.summary).toBe(summary);
  for (const runId of ["run-a", "run-b"]) {
    const view = mountSolid(() =>
      renderChatComposerNotices({ messages: [message], runError: { runId, summary } }),
    );
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(view.container.querySelector(".chat-error")).toBeNull());
  }
});

it("keeps a repair action focused on refresh but not across failed runs", async () => {
  const onRetry = vi.fn();
  const item = failureWith("First failure\nFirst details", {
    presentation: { title: "Refresh this conversation.", recoveries: ["refresh"] },
  });
  const view = mountStatefulSolid(
    nativeRows.notice,
    {
      item,
      recovery: { failureActionsRunId: "run-a", onRefreshRunFailure: onRetry },
    },
    container,
  );
  await waitForSolid(() => expect(part("action")).not.toBeNull());
  const host = query("openclaw-chat-run-failure-notice");
  const button = part("action");
  button?.focus();
  expect(container.textContent).not.toContain("First details");

  const nextRetry = vi.fn();
  const detail = `${"Long failure ".repeat(30)}\nUpdated details`;
  const summary = `⚠️ ${detail}`;
  const update = (runId: string) =>
    view.update({
      item: { ...item, runError: { ...item.runError, runId, summary } },
      recovery: { failureActionsRunId: runId, onRefreshRunFailure: nextRetry },
    });
  update("run-a");
  expect(query("openclaw-chat-run-failure-notice")).toBe(host);
  expect(container.textContent).not.toContain("Updated details");
  expect(query(disclosureTarget)).toBeNull();
  expect(document.activeElement).toBe(button);
  button?.click();
  expect(onRetry).not.toHaveBeenCalled();
  expect(nextRetry).toHaveBeenCalledExactlyOnceWith("run-a");

  update("run-b");
  await waitForSolid(() => expect(part("action")).not.toBeNull());
  expect(part("action")).not.toBe(button);
});

it.each([{ failureActionsRunId: "run-b" }, { failureActionsRunId: "run-a", runActive: true }])(
  "removes recovery actions when the run is no longer eligible: %j",
  (recovery) => {
    const item = failureWith("Failure details", {
      presentation: { title: "Refresh this conversation.", recoveries: ["refresh"] },
    });
    const actions = { onRefreshRunFailure: vi.fn() };
    drawNotice(item, { failureActionsRunId: "run-a", ...actions });
    expect(query(".chat-run-failure__action")).not.toBeNull();
    drawNotice(item, { ...recovery, ...actions });
    expect(query(".chat-run-failure__action")).toBeNull();
    expect(query("button")).toBeNull();
  },
);

it("keeps ordinary assistant warning text as authored content", () => {
  const item = {
    kind: "message" as const,
    key: "text",
    message: { role: "assistant", content: "⚠️ A warning written by the assistant" },
  };
  expect(projectChatSystemNotice(item)).toEqual([item]);
});

it("requires a runnable repair rather than a structured title or retry", () => {
  const item = failureWith("Legacy provider text must not leak into the new presentation.", {
    presentation: {
      title: "OpenClaw couldn’t finish this reply.",
      recoveries: ["choose_model", "retry"],
    },
  });
  drawNotice(item);
  expect(query(".chat-run-failure-row")).toBeNull();
  drawNotice(item, { failureActionsRunId: "run-a", onRetryRun: vi.fn() });
  expect(query(".chat-run-failure-row")).toBeNull();
  const choose = vi.fn();
  drawNotice(item, { failureActionsRunId: "run-a", onChooseRunFailureModel: choose });
  part("action")?.click();
  expect(choose).toHaveBeenCalledExactlyOnceWith("run-a");
  expect(container.textContent).not.toContain("Legacy provider text");
});

it("shows the grouped failure count without offering another retry", () => {
  const item = failureWith("Conversation state unavailable", {
    cause: { provider: "acme", code: "item_conflict" },
  });
  const onRetryRun = vi.fn();
  const recovery = {
    failureActionsRunId: "run-a",
    onRetryRun,
    onChooseRunFailureModel: vi.fn(),
  };
  drawNotice({ ...item, repeatCount: 3 }, recovery);
  expect(part("retry")).toBeNull();
  expect(query(".chat-run-failure--card")).not.toBeNull();
  expect(part("repeat")?.textContent).toBe("· 3 times");
  drawNotice(item, recovery);
  expect(part("repeat")).toBeNull();
  expect(part("retry")?.textContent).toBe("Try again");
});

it("keeps the provider's declared billing label and independent Models access", () => {
  const base = failure("Provider error");
  const item = {
    ...base,
    runError: { ...base.runError, cause: { provider: "acme", failoverReason: "billing" } },
  };
  const open = vi.fn();
  const modelsAction = vi.fn(() => open);
  const onChooseRunFailureModel = vi.fn();
  const onRetryRun = vi.fn();
  const modelCatalog = [
    { id: "acme-large", name: "Acme Large", provider: "acme", providerName: "Acme Cloud Plan" },
  ];
  const recovery = { failureActionsRunId: "run-a", onRetryRun };
  drawNotice(item, recovery, modelCatalog);
  expect(part("title")?.textContent).toBe("Billing problem");
  expect(part("description")?.textContent).toBe(
    "Acme Cloud Plan reported a billing problem with the account OpenClaw uses.",
  );
  expect(part("actions")).toBeNull();
  const continueOnAlternateProvider = vi.fn();
  drawNotice(
    item,
    { ...recovery, providerFailureContinue: () => continueOnAlternateProvider },
    modelCatalog,
  );
  expect(part("actions")?.textContent).toBe("Continue");
  retry();
  expect(continueOnAlternateProvider).toHaveBeenCalledExactlyOnceWith();
  drawNotice(
    item,
    { ...recovery, runFailureModelsAction: modelsAction, onChooseRunFailureModel },
    modelCatalog,
  );
  expect(part("actions")?.textContent).toBe("Choose another modelOpen Models");
  part("action")?.click();
  expect(onChooseRunFailureModel).toHaveBeenCalledExactlyOnceWith("run-a");
  container.querySelectorAll<HTMLButtonElement>("button.chat-run-failure__action")[1]?.click();
  expect(open).toHaveBeenCalledExactlyOnceWith();
  expect(onRetryRun).not.toHaveBeenCalled();
});

it("offers the Models command for a recoverable sign-in only when usable", () => {
  const base = failure("Sign-in error");
  const item = {
    ...base,
    runError: {
      ...base.runError,
      cause: { provider: "acme", failoverReason: "auth" },
      presentation: { title: "Couldn't sign in.", recoveries: ["open_models"] as const },
    },
  };
  const recovery = { failureActionsRunId: "run-a" };
  const open = vi.fn();
  const resolveAction = vi.fn(() => open);
  drawNotice(item, recovery);
  expect(part("action")).toBeNull();
  expect(query(".chat-run-failure--card")).toBeNull();
  drawNotice(item, { ...recovery, runFailureModelsAction: resolveAction });
  expect(part("title")?.textContent).toBe("Sign-in failed");
  expect(part("description")?.textContent).toBe("OpenClaw couldn’t sign in to the model provider.");
  expect(query("a[href]")).toBeNull();
  expect(part("action")?.matches("button[type=button]")).toBe(true);
  expect(part("action")?.matches(".btn.primary")).toBe(true);
  expect(resolveAction).toHaveBeenCalledWith("run-a", "acme");
  part("action")?.click();
  expect(open).toHaveBeenCalledExactlyOnceWith();
  drawNotice(
    {
      ...item,
      runError: { ...item.runError, cause: { provider: "acme", failoverReason: "auth_permanent" } },
    },
    { ...recovery, runFailureModelsAction: resolveAction },
  );
  expect(part("title")?.textContent).toBe("Account rejected");
  expect(part("action")?.textContent).toBe("Open Models");
});

it("does not turn expired-key provenance into an account edit or resend", () => {
  const base = failure("Legacy key error");
  const item = {
    ...base,
    runError: {
      ...base.runError,
      cause: { provider: "acme", failoverReason: "auth", code: "api_key_expired" as const },
    },
  };
  const open = vi.fn();
  const resolver = vi.fn(() => open);
  const onRetryRun = vi.fn();
  drawNotice(item, { failureActionsRunId: "run-a", runFailureModelsAction: resolver, onRetryRun });
  expect(part("title")?.textContent).toBe("API key expired");
  expect(part("description")?.textContent).toBe(
    "Create a new key with your model provider and replace the one OpenClaw uses.",
  );
  expect(container.querySelectorAll(".chat-run-failure__heading svg")).toHaveLength(1);
  expect(part("actions")?.textContent).toBe("Open Models");
  expect(open).not.toHaveBeenCalled();
  expect(onRetryRun).not.toHaveBeenCalled();
  drawNotice(item, { failureActionsRunId: "run-a", onRetryRun });
  expect(part("actions")).toBeNull();
});

it("uses the provider display name when projecting an older sign-in notice", () => {
  const base = failure("Legacy summary");
  drawNotice(
    {
      ...base,
      runError: {
        ...base.runError,
        cause: { provider: "acme", failoverReason: "auth" },
        presentation: {
          title: "Couldn't sign in to the AI service.",
          recoveries: ["open_models"],
        },
      },
    },
    undefined,
    [
      {
        id: "acme-model",
        name: "Example Model",
        provider: "acme",
        providerName: "Acme Cloud",
        available: true,
      },
    ],
  );
  expect(part("title")?.textContent).toBe("OpenClaw couldn’t sign in to Acme Cloud.");
});

it("hides a structured title with only undisplayed details", () => {
  const item = failureWith("Compatibility diagnostics are not public details.", {
    presentation: {
      title: "The reply stopped.",
      details: "The provider could not finish the request.",
    },
  });
  drawNotice(item);
  expect(query(".chat-run-failure--card")).toBeNull();
  expect(container.textContent?.trim()).toBe("");
  expect(query("button, " + disclosureTarget)).toBeNull();
});

it.each<{
  cause: RunFailureCause | undefined;
  action: NonNullable<Parameters<typeof ChatNotice>[0]["recovery"]>;
}>([
  {
    cause: { provider: "acme", failoverReason: "auth" },
    action: { runFailureModelsAction: () => vi.fn() },
  },
  {
    cause: { provider: "acme", code: "free_tier_client_restricted" },
    action: { onChooseRunFailureModel: vi.fn() },
  },
  {
    cause: { provider: "acme", code: "harness_update_required" },
    action: { onStartNewSession: vi.fn() },
  },
  {
    cause: { provider: "acme", failoverReason: "rate_limit" },
    action: { onChooseRunFailureModel: vi.fn() },
  },
])("keeps a retired card hidden with unavailable actions ($cause)", ({ cause, action }) => {
  const base = failure("A failure receipt without stored presentation");
  const item = { ...base, runError: { ...base.runError, cause } };
  drawNotice(item, { failureActionsRunId: "run-a", ...action });
  expect(query(".chat-run-failure--card")).not.toBeNull();
  const retirement = {
    failureRetirement: (runId: string) => (runId === "run-a" ? ("hidden" as const) : undefined),
  };
  for (const state of [
    { failureActionsRunId: "run-a", ...action },
    { runActive: true },
    { failureActionsRunId: "run-a" },
    { failureActionsRunId: "run-a", ...action },
  ]) {
    drawNotice(item, { ...retirement, ...state });
    expect(query(".chat-run-failure-row, [role=status]")).toBeNull();
  }
  drawNotice(
    { ...item, runError: { ...item.runError, runId: "run-b" } },
    { ...retirement, failureActionsRunId: "run-b", ...action },
  );
  expect(query(".chat-run-failure--card")).not.toBeNull();
});

it("retires a failure after a delivered terminal answer, not commentary", () => {
  const item = failureWith("Private synthetic diagnostic", {
    cause: { provider: "acme", failoverReason: "billing" },
  });
  const receipt = { role: "custom", openclawRunError: item.runError };
  const commentary = { role: "assistant", phase: "commentary", content: "Checking the result." };
  const messages: unknown[] = [receipt, commentary];
  const recovery = () => ({
    failureRetirement: projectChatFailureRetirements(
      { sessionKey: "session-a", connected: true, selectedSession: undefined, messages },
      [],
    ),
  });
  drawNotice(item, recovery());
  expect(part("title")?.textContent).toBe("Billing problem");
  messages.push({
    role: "assistant",
    phase: "final_answer",
    endTurn: false,
    content: "The result is ready.",
  });
  drawNotice(item, recovery());
  expect(part("title")?.textContent).toBe("Billing problem");
  messages.pop();
  messages.push({ role: "assistant", phase: "final_answer", content: "The result is ready." });
  drawNotice(item, recovery());
  expect(query(".chat-run-failure-row")).toBeNull();
  messages.pop();
  messages.push({
    role: "assistant",
    content: "The result is ready.",
    openclawDeliveryMirror: {
      kind: "message-tool-source-reply",
      final: true,
      sourceTurnId: "turn-a",
    },
  });
  drawNotice(item, recovery());
  expect(query(".chat-run-failure-row")).toBeNull();
  expect(receipt.openclawRunError.summary).toBe("Private synthetic diagnostic");
});

it("renders structured descriptions and only runnable, native actions", () => {
  const message = {
    role: "custom",
    content: "Private compatibility summary",
    timestamp: 1,
    openclawRunError: {
      runId: "run-a",
      summary: "Private compatibility summary",
      cause: { provider: "acme" },
      presentation: {
        title: "The AI service stopped.",
        description: "Your earlier reply is still here.",
        recoveries: ["refresh", "open_models", "choose_model", "start_new_session"],
        details: "Public diagnostic note",
      },
    },
  };
  const [item] = projectChatSystemNotice({ kind: "message", key: "failure", message });
  if (item?.kind !== "notice") {
    throw new Error("Expected failure notice");
  }
  const onRefreshRunFailure = vi.fn();
  drawNotice(item, { failureActionsRunId: "run-a", onRefreshRunFailure });
  expect(query(".chat-run-failure--card")).not.toBeNull();
  expect(part("title")?.textContent).toBe("The AI service stopped.");
  expect(part("description")?.textContent).toBe("Your earlier reply is still here.");
  expect(container.textContent).not.toContain("Private compatibility summary");
  expect(part("actions")?.textContent).toBe("Refresh");
  expect(container.querySelectorAll(".chat-run-failure__heading svg")).toHaveLength(1);
  expect(query(".chat-run-failure__actions svg")).toBeNull();
  expect(query(disclosureTarget)).toBeNull();
  expect(container.textContent).not.toContain("Public diagnostic note");
  part("action")?.click();
  expect(onRefreshRunFailure).toHaveBeenCalledExactlyOnceWith("run-a");
  expect(part("action")?.matches(".btn.primary")).toBe(true);
  drawNotice(item, { failureActionsRunId: "run-a", runActive: true, onRefreshRunFailure });
  expect(part("actions")).toBeNull();
  expect(query(".chat-run-failure-row")).toBeNull();
  expect(query(disclosureTarget)).toBeNull();
  expect(container.textContent).not.toContain("Public diagnostic note");
  const onStartNewSession = vi.fn();
  drawNotice(item, { failureActionsRunId: "run-a", onStartNewSession });
  expect(part("action")?.textContent).toBe("Start a new session");
  part("action")?.click();
  expect(onStartNewSession).toHaveBeenCalledExactlyOnceWith("run-a", undefined);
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
      onStartNewSession: (failureSummary) => {
        if (!failureSummary) {
          throw new Error("Expected the harness update summary");
        }
        void createHarnessUpdateSession(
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
        );
      },
    },
  );
  const item = failure(summary);
  const recovery = { failureActionsRunId: "run-a", ...actions };
  const start = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Start a new session",
    );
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
  expect(start()?.classList.contains("chat-run-failure__action")).toBe(true);
  expect(part("description")?.textContent).toBe(
    "This model needs a newer version of the harness. Start a new session for help updating it.",
  );
  expect(container.querySelectorAll(".chat-run-failure__action")).toHaveLength(1);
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
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    agentId: "cx",
    incognito: true,
    model: "openai/gpt-6.2-sol",
    agentRuntime: "openclaw",
  });
});

it("preserves native manual system repair guidance and retained file names", async () => {
  await loadNoticeContent.preload();
  const cases = [
    {
      title: 'Task "Review notes" needs your input',
      guidance: "Send a message to continue.",
      message: {
        role: "custom",
        customType: "subagent-completion-notice",
        display: true,
        content:
          'Task "Review notes" needs your input. Its message couldn\'t be delivered here. Send a message to continue.',
        details: { runId: "synthetic-helper-run" },
      },
    },
    {
      title: "OpenClaw couldn’t load one or more images",
      guidance: "Send the missing images again.",
      message: {
        role: "custom",
        customType: "openclaw.system-note",
        display: true,
        content: "System note: 1 image attachment could not be loaded.",
        details: {
          source: "prompt-image-hydration",
          runId: "synthetic-image-run",
          failedMediaCount: 1,
        },
      },
    },
    {
      title: "“Inventory check” couldn’t start",
      guidance: "OpenClaw couldn’t sign in. Check your account in Models.",
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "automation-result",
        openclawAutomation: {
          kind: "cron",
          jobId: "inventory",
          runId: "synthetic-automation-run",
        },
        idempotencyKey: "cron-failure-alert:inventory:1",
        content:
          'Automation "Inventory check" could not run: no account is signed in for its model.',
      },
    },
    {
      title: "Some files were too large to save",
      guidance:
        "OpenClaw saved your other changes. To keep these files, open Files, select each one, and choose Download.",
      file: "field-notes.csv",
      message: {
        role: "custom",
        customType: "cloud-workspace-history-note",
        display: true,
        content: 'These files exceed the transfer limit.\n\n- "reports/field-notes.csv"',
      },
    },
  ];
  for (const row of cases) {
    const [item] = projectChatSystemNotice({
      kind: "message",
      key: "repair",
      message: row.message,
    });
    if (item?.kind !== "notice") {
      throw new Error("Expected native repair notice");
    }
    drawNotice(item);
    expect(container.textContent).toContain(row.title);
    expect(container.textContent).toContain(row.guidance);
    if ("file" in row) {
      expect(container.textContent).toContain(row.file);
    }
  }
});

it("keeps legacy and retry-only system failures hidden", async () => {
  await loadNoticeContent.preload();
  const messages = [
    {
      role: "custom",
      customType: "subagent-completion-notice",
      display: true,
      content:
        'Couldn\'t deliver the automatic follow-up from "Review notes". Its status is saved for the next turn.',
      details: { runId: "synthetic-helper-run" },
    },
    {
      role: "custom",
      customType: "openclaw.system-note",
      display: true,
      content: "System note: 1 image attachment could not be loaded.",
    },
    {
      role: "custom",
      customType: "session-snooze-failed",
      display: true,
      details: {
        outcome: "failed",
      },
      content: "The requested snooze time could not be saved.",
    },
  ];
  for (const message of messages) {
    const [item] = projectChatSystemNotice({ kind: "message", key: "unactionable", message });
    if (item?.kind !== "notice") {
      throw new Error("Expected projected system notice");
    }
    drawNotice(item);
    expect(container.textContent).toBe("");
  }
});
