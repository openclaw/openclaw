// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { FREE_TIER_INLINE_TITLE } from "../../../../../src/shared/provider-run-failure-shape.js";
import type { RunFailureCause } from "../../../../../src/shared/run-failure-notice.js";
import type { ApplicationContext } from "../../../app/context.ts";
import type { ChatComposerScope } from "../../../lib/chat/outbox-store.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { mountSolid as mountStatefulSolid } from "../../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../../test-helpers/storage.ts";
import { projectChatFailureRetirements } from "../chat-failure-retirement.ts";
import { createChatPaneRunRecoveryActions } from "../chat-pane-run-recovery.ts";
import { createHarnessUpdateSession } from "../chat-pane-session-operations.runtime.ts";
import { projectChatSystemNotice } from "../chat-system-notice.ts";
import { renderChatComposerNotices } from "../chat-view-notices.tsx";
import { ChatFailedReply as ChatNotice } from "./chat-failed-reply.tsx";
import { readRetiredChatFailureTitle } from "./chat-failure-text.ts";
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
  );
  expect(part("description")?.textContent).toBe("Acme is limiting requests to Example Large.");
});

it("shows the provider's reason under classified and unclassified failures", () => {
  const detail = "Upstream provider openai returned 429: Rate limit reached";
  const summary = `⚠️ The AI service is having trouble.\n\nError details: ${detail}`;
  drawNotice(
    failureWith(summary, {
      cause: { provider: "acme", model: "large", failoverReason: "server_error" },
    }),
  );
  expect(part("title")?.textContent).toBe("The AI service is having trouble.");
  expect(part("details")?.textContent).toBe(detail);
  drawNotice(failure(summary));
  expect(part("title")?.textContent).toBe("Couldn’t finish this reply");
  expect(part("details")?.textContent).toBe(detail);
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

it("renders a cached fallback failure without mounting raw diagnostics or a focus target", async () => {
  const summary = "Cached failure details\n  at synthetic stack frame";
  mountStatefulSolid(nativeRows.notice, { item: failure(summary) }, container);
  expect(query('[data-chat-row-key="failure"]')).not.toBeNull();
  expect(container.textContent?.trim()).toBe("Couldn’t finish this reply");
  await waitForSolid(() =>
    expect(container.querySelectorAll(".chat-run-failure__heading svg")).toHaveLength(1),
  );
  expect(container.textContent?.trim()).toBe("Couldn’t finish this reply");
  expect(query(".chat-run-failure__heading svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(query("button, " + disclosureTarget)).toBeNull();
});

it("preserves a curated legacy title without rendering its diagnostic tail", () => {
  const title = "The session ended before the reply was saved.";
  const item = failure(title + "\n  at synthetic stack frame");
  drawNotice(
    { ...item, runError: { ...item.runError, summaryAsTitle: true } },
    { failureActionsRunId: item.runError.runId, onRetryRun: vi.fn() },
  );
  expect(part("retry")).toBeNull();
  expect(part("title")?.textContent).toBe(title);
  expect(container.textContent?.trim()).toBe(title);
  expect(query(disclosureTarget)).toBeNull();
});

it("describes an unclassified failed reply and offers only admitted actions", async () => {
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
  expect(part("title")?.textContent).toBe("Couldn’t finish this reply");
  expect(part("description")?.textContent).toBe(
    "An unexpected error stopped the reply before it was complete.",
  );
  expect(container.textContent).not.toContain("⚠");
  expect(query(disclosureTarget)).toBeNull();
  expect(container.textContent).not.toContain("The AI service needs a short break");
  expect(part("retry")?.matches(".btn.primary")).toBe(true);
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

it("keeps Try again focused on refresh but not across failed runs", async () => {
  const onRetry = vi.fn();
  const item = failure("First failure\nFirst details");
  const view = mountStatefulSolid(
    nativeRows.notice,
    {
      item,
      recovery: { failureActionsRunId: "run-a", onRetryRun: onRetry },
    },
    container,
  );
  await waitForSolid(() => expect(part("retry")).not.toBeNull());
  const host = query("openclaw-chat-run-failure-notice");
  const button = part("retry");
  button?.focus();
  expect(container.textContent).not.toContain("First details");

  const nextRetry = vi.fn();
  const detail = `${"Long failure ".repeat(30)}\nUpdated details`;
  const summary = `⚠️ ${detail}`;
  const update = (runId: string) =>
    view.update({
      item: { ...item, runError: { runId, summary } },
      recovery: { failureActionsRunId: runId, onRetryRun: nextRetry },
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
  await waitForSolid(() => expect(part("retry")).not.toBeNull());
  expect(part("retry")).not.toBe(button);
});

it.each([{ failureActionsRunId: "run-b" }, { failureActionsRunId: "run-a", runActive: true }])(
  "removes recovery actions when the run is no longer eligible: %j",
  (recovery) => {
    const item = failure("Failure details");
    const actions = { onRetryRun: vi.fn() };
    drawNotice(item, { failureActionsRunId: "run-a", ...actions });
    expect(query(".chat-run-failure__retry")).not.toBeNull();
    drawNotice(item, { ...recovery, ...actions });
    expect(query(".chat-run-failure__retry")).toBeNull();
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

it("shows only the structured title when no recovery can run", () => {
  const item = failureWith("Legacy provider text must not leak into the new presentation.", {
    presentation: {
      title: "OpenClaw couldn’t finish this reply.",
      recoveries: ["choose_model", "retry"],
    },
  });
  drawNotice(item);
  expect(part("title")?.textContent).toBe("OpenClaw couldn’t finish this reply.");
  expect(query(".chat-run-failure--card")).toBeNull();
  expect(query("button")).toBeNull();
  expect(container.textContent).not.toContain("Legacy provider text");
  drawNotice(item, { failureActionsRunId: "run-a", onRetryRun: vi.fn() });
  expect(query(".chat-run-failure--card")).not.toBeNull();
  expect(part("description")?.textContent).toBe(
    "An unexpected error stopped the reply before it was complete.",
  );
  expect(part("actions")?.textContent).toBe("Try again");
});

it("shows the grouped failure count without offering another retry", () => {
  const item = failure("Rate-limit recovery stopped");
  const onRetryRun = vi.fn();
  const recovery = { failureActionsRunId: "run-a", onRetryRun };
  drawNotice({ ...item, repeatCount: 3 }, recovery);
  expect(part("retry")).toBeNull();
  expect(query(".chat-run-failure--card")).toBeNull();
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

it("stays inline when a structured notice has a title and only undisplayed details", () => {
  const item = failureWith("Compatibility diagnostics are not public details.", {
    presentation: {
      title: "The reply stopped.",
      details: "The provider could not finish the request.",
    },
  });
  drawNotice(item);
  expect(query(".chat-run-failure--card")).toBeNull();
  expect(container.textContent?.trim()).toBe("The reply stopped.");
  expect(query("button, " + disclosureTarget)).toBeNull();
});

it.each<{
  cause: RunFailureCause | undefined;
  action: NonNullable<Parameters<typeof ChatNotice>[0]["recovery"]>;
}>([
  { cause: undefined, action: { onRetryRun: vi.fn() } },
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
  { cause: { provider: "acme", failoverReason: "rate_limit" }, action: {} },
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

it("retires a failure only after its exact delivered terminal answer", () => {
  const item = failureWith("Private synthetic diagnostic", {
    cause: { provider: "acme", failoverReason: "billing" },
  });
  const receipt = { role: "custom", openclawRunError: item.runError };
  const identity = { __openclaw: { runId: "run-a" } };
  const messages: unknown[] = [receipt];
  const recovery = () => ({
    failureRetirement: projectChatFailureRetirements(
      { sessionKey: "session-a", connected: true, selectedSession: undefined, messages },
      [],
    ),
  });
  for (const nonterminal of [
    { phase: "commentary", content: "Checking the result." },
    { phase: "final_answer", endTurn: false, content: "The result is ready." },
    { stopReason: "error", content: "The request failed." },
    { stopReason: "stop", content: "NO_REPLY" },
  ]) {
    messages.push({ role: "assistant", ...identity, ...nonterminal });
    drawNotice(item, recovery());
    expect(part("title")?.textContent).toBe("Billing problem");
    messages.pop();
  }
  messages.push({
    role: "assistant",
    ...identity,
    phase: "final_answer",
    content: "The result is ready.",
  });
  drawNotice(item, recovery());
  expect(query(".chat-run-failure-row")).toBeNull();
  messages.pop();
  messages.push({
    role: "assistant",
    content: "The result is ready.",
    openclawDeliveryMirror: {
      kind: "message-tool-source-reply",
      final: true,
      sourceTurnId: "run-a",
    },
  });
  drawNotice(item, recovery());
  expect(query(".chat-run-failure-row")).toBeNull();
  expect(receipt.openclawRunError.summary).toBe("Private synthetic diagnostic");
  messages.reverse();
  drawNotice(item, recovery());
  expect(part("title")?.textContent).toBe("Billing problem");
});

it.each([
  { name: "late answer for A", runId: "run-a", sourceTurnId: undefined, retiresA: true },
  {
    name: "final mirror for A, output run B",
    runId: "run-b",
    sourceTurnId: "run-a",
    retiresA: true,
  },
  { name: "missing identity", runId: undefined, sourceTurnId: undefined, retiresA: false },
  { name: "unmatched identity", runId: "run-c", sourceTurnId: undefined, retiresA: false },
  {
    name: "unmatched mirror, output run A",
    runId: "run-a",
    sourceTurnId: "run-c",
    retiresA: false,
  },
])("keeps failure B after $name", ({ runId, sourceTurnId, retiresA }) => {
  const first = failureWith("Failure A", { cause: rateLimitCause() });
  const second = {
    ...first,
    key: "failure-b",
    runError: { ...first.runError, runId: "run-b", summary: "Failure B" },
  };
  const messages = [
    { role: "custom", openclawRunError: first.runError },
    { role: "custom", openclawRunError: second.runError },
    {
      role: "assistant",
      stopReason: "stop",
      content: "A's result is ready.",
      ...(runId ? { __openclaw: { runId } } : {}),
      ...(sourceTurnId
        ? {
            openclawDeliveryMirror: {
              kind: "message-tool-source-reply",
              final: true,
              sourceTurnId,
            },
          }
        : {}),
    },
  ];
  const failureRetirement = projectChatFailureRetirements(
    { sessionKey: "session-a", connected: true, selectedSession: undefined, messages },
    [],
  );
  expect(failureRetirement("run-a")).toBe(retiresA ? "hidden" : undefined);
  expect(failureRetirement("run-b")).toBeUndefined();
  drawNotice(second, { failureRetirement });
  expect(query(".chat-run-failure-row")).not.toBeNull();
});

it("keeps observed inline account guidance after an automatic answer and a fresh host", () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const host = (): ChatComposerScope => ({
    connected: true,
    settings: { gatewayUrl: "ws://example.test" },
    client: { recoveryScope: "account-a", recoveryScopeReady: true },
  });
  const originalHost = host();
  const sessionKey = "agent:main:inline-guidance";
  const item = failureWith("Private account diagnostic", {
    cause: { provider: "acme", code: "free_tier_client_restricted" },
  });
  const messages: unknown[] = [{ role: "custom", openclawRunError: item.runError }];
  const props: Parameters<typeof projectChatFailureRetirements>[0] = {
    sessionKey,
    connected: true,
    messages,
    runActive: false,
    runError: { runId: "run-a", summary: "Private account diagnostic" },
    selectedSession: { key: sessionKey, kind: "direct", status: "failed", lastRunId: "run-a" },
    hasFreeTierFailureRecovery: () => false,
  };
  const draw = (historyState = originalHost) => {
    drawNotice(item, {
      failureRetirement: projectChatFailureRetirements({ ...props, historyState }, []),
    });
    expect(part("title")?.textContent).toBe(FREE_TIER_INLINE_TITLE);
    expect(query(".chat-run-failure--card, button")).toBeNull();
  };
  draw();
  props.runActive = true;
  props.runError = null;
  props.selectedSession = {
    key: sessionKey,
    kind: "direct",
    status: "running",
    lastRunId: "run-w",
  };
  draw();
  messages.push({
    role: "assistant",
    stopReason: "stop",
    content: "The result is ready.",
    __openclaw: { runId: "run-w" },
    openclawDeliveryMirror: {
      kind: "message-tool-source-reply",
      final: true,
      sourceTurnId: "run-a",
    },
  });
  props.runActive = false;
  props.selectedSession = {
    key: sessionKey,
    kind: "direct",
    status: "done",
    lastRunId: "run-w",
  };
  draw();
  draw(host());
});

it("keeps explicitly text-only notices and non-retryable streaks in history", () => {
  const item = failure("The reply stopped.");
  const recovery = { failureRetirement: () => "hidden" as const };
  drawNotice({ ...item, repeatCount: 3 }, recovery);
  expect(part("title")?.textContent).toBe("Couldn’t finish this reply");
  drawNotice(
    { ...item, runError: { ...item.runError, presentation: { title: item.runError.summary } } },
    recovery,
  );
  expect(part("title")?.textContent).toBe("The reply stopped.");
  expect(query(".chat-run-failure--card, button")).toBeNull();
});

it.each([
  {
    cause: { provider: "acme", failoverReason: "tls_certificate" },
    title: "Couldn't connect securely to the AI service.",
  },
  {
    cause: { provider: "acme", code: "harness_update_required" },
    title: undefined,
  },
  {
    cause: { provider: "acme", failoverReason: "auth" },
    curatedTitle: "Sign-in failed",
    title: "Sign-in failed",
  },
  {
    cause: { provider: "acme", failoverReason: "auth" },
    curatedTitle: "Check the provider's sign-in settings.",
    title: undefined,
  },
] satisfies Array<{ cause: RunFailureCause; curatedTitle?: string; title?: string }>)(
  "uses the same safe inline title for retired typed failures ($cause)",
  ({ cause, curatedTitle, title }) => {
    const item = failure("Private synthetic diagnostic");
    const runError = {
      ...item.runError,
      cause,
      ...(curatedTitle
        ? { summaryAsTitle: true as const, presentation: { title: curatedTitle } }
        : {}),
    };
    const retired = { ...item, runError };
    expect(readRetiredChatFailureTitle(runError)).toBe(title);
    drawNotice(retired, { failureRetirement: () => "hidden" });
    expect(part("title")?.textContent).toBe(title);
    expect(query(".chat-run-failure--card, button")).toBeNull();
    expect(container.textContent).not.toContain("Private synthetic diagnostic");
  },
);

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
  expect(query(".chat-run-failure--card")).not.toBeNull();
  expect(part("title")?.textContent).toBe("The AI service stopped.");
  expect(part("description")?.textContent).toBe("Your earlier reply is still here.");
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
