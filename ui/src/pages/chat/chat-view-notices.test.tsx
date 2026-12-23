/* @vitest-environment jsdom */

import type { JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SESSION_REFRESH_GUIDANCE } from "../../../../src/shared/run-failure-notice.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { createChatErrorState } from "./chat-error-state.ts";
import { renderChatComposerNotices, renderChatTopbarNotices } from "./chat-view-notices.tsx";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import {
  renderChatInto,
  renderChatView,
  requireElement,
  waitForElement,
} from "./chat-view.test-helpers.ts";
import { ChatConversationMobile } from "./components/chat-conversation-presentation.ts";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import {
  workspaceConflictPathForDisplay,
  workspaceResultConflictFromTranscript,
} from "./workspace-conflict.ts";

const model = "<img src=x onerror=alert(1)>";
type ComposerProps = Parameters<typeof renderChatComposerNotices>[0];
type TopbarProps = Parameters<typeof renderChatTopbarNotices>[0];

function publishedNotices<P extends object>(Notices: (props: P) => JSX.Element, initial: P) {
  const [props, publish] = createSignal<P>(() => initial);
  return { ...mountSolid(() => <Notices {...props()} />), publish };
}
const publishedComposer = (initial: Omit<ComposerProps, "messages">, mobile = false) =>
  publishedNotices<ComposerProps>(
    (props) => (
      <ChatConversationMobile value={() => mobile}>
        {renderChatComposerNotices(props)}
      </ChatConversationMobile>
    ),
    { messages: [], ...initial },
  );
function publishHistory(
  publish: (props: ComposerProps) => void,
  initial: ComposerProps,
  check: () => void,
) {
  for (const messages of [[], [{ role: "assistant", content: "Updated history" }]]) {
    publish({
      ...initial,
      messages,
      runError: initial.runError && { ...initial.runError },
      placementStartup: initial.placementStartup && { ...initial.placementStartup },
      providerPolicyNotice: initial.providerPolicyNotice && { ...initial.providerPolicyNotice },
    });
    flush();
    check();
  }
}

it.each([false, true])(
  "replaces the full reply error without disclosure (mobile=%s)",
  async (mobile) => {
    const { container, publish } = publishedComposer(
      { runError: { summary: "First diagnostic\nAdditional detail" } },
      mobile,
    );
    await vi.dynamicImportSettled();
    const message = await waitForElement(container, ".app-toast__message", "first diagnostic");
    expect(message.textContent).toBe("First diagnostic\nAdditional detail");
    publish({ messages: [], runError: { summary: "Second diagnostic\nReplacement detail" } });
    await waitForSolid(() => {
      expect(message.textContent).toBe("Second diagnostic\nReplacement detail");
      expect(container.querySelector("details, [aria-expanded]")).toBeNull();
    });
  },
);
it("shows recovery instructions without redundant details", async () => {
  const error = "Session is busy; wait for the current run to finish.";
  const { container, publish } = publishedNotices<TopbarProps>(renderChatTopbarNotices, { error });
  await waitForSolid(() => {
    expect(container.querySelector(".chat-error .app-toast__message")?.textContent).toBe(error);
    expect(container.querySelector("details")).toBeNull();
  });
  for (const errorDetail of [`${error}\n${error}`, error.replace("; ", ";\n  ")]) {
    publish({ error, errorDetail });
    flush();
    expect(container.querySelector("details")).toBeNull();
  }
});
it("keeps multiline request diagnostics behind a first-line summary", async () => {
  const message = "Worker enrollment failed\n  at enroll (worker.ts:42:1)";
  const state = createChatErrorState();
  state.setRecoverableChatError(message, new GatewayRequestError({ code: "UNAVAILABLE", message }));
  const { container } = publishedNotices<TopbarProps>(renderChatTopbarNotices, {
    error: state.lastError,
    errorDetail: state.lastErrorDetail,
  });
  await waitForSolid(() => expect(container.querySelector(".chat-error")).not.toBeNull());
  expect(container.querySelector(".app-toast__message")?.textContent).toBe(
    "Worker enrollment failed",
  );
  expect(container.querySelector("details")?.open).toBe(false);
  expect(container.querySelector(".lazy-view-error__detail")?.textContent).toBe(message);
});
const failedPlacement = (error: string) => ({
  sessionKey: "agent:main:failed-start",
  phase: "failed" as const,
  startedAt: 1,
  retryable: false,
  error,
});

afterEach(() => document.body.replaceChildren());

it.each(["transferring", "installing"] as const)("shows %s worker progress", async (phase) => {
  const installing = phase === "installing";
  const title = installing
    ? "Preparing this device…"
    : "Preparing this device · 25 MB of 100 MB (25%)";
  const body = installing
    ? "Installing the update on this device."
    : "Transferring the update to this device: 25 MB of 100 MB (25%). The next reply starts when it finishes.";
  const { container, publish } = publishedNotices<TopbarProps>(renderChatTopbarNotices, {
    workerRuntimeInstall: {
      phase,
      transferredBytes: (installing ? 100 : 25) * 1_024 * 1_024,
      totalBytes: 100 * 1_024 * 1_024,
      startedAtMs: 1,
      updatedAtMs: 2,
    },
  });
  await waitForSolid(() =>
    expect(container.querySelector(".chat-worker-runtime-install-notice")).not.toBeNull(),
  );
  const notice = container.querySelector(".chat-worker-runtime-install-notice");
  expect(notice?.getAttribute("role")).toBe("status");
  expect(notice?.querySelector("strong")).toMatchObject({ textContent: title });
  expect(notice).toMatchObject({ title: body, textContent: expect.stringContaining(body) });

  publish({});
  flush();
  expect(container.querySelector(".chat-worker-runtime-install-notice")).toBeNull();
});

it.each([
  ["buffering", "status", "OpenAI is reviewing this response for cyber safety."],
  ["blocked", "alert", "OpenAI blocked this response under its cyber policy."],
  ["fallback", "status", `OpenAI routed this response to ${model}.`],
  ["escalated", "status", `OpenAI declined this request; retried on ${model}.`],
  [
    "unavailable",
    "alert",
    `OpenAI declined this request, and Daybreak wasn’t available with ${model}.`,
  ],
] as const)("renders %s provider notice as plain text", async (state, role, copy) => {
  const initial = {
    messages: [],
    providerPolicyNotice: { runId: "r", seq: 1, state, model: "m", fallbackModel: model },
  };
  const { container, publish } = publishedComposer(initial);
  await waitForSolid(() =>
    expect(container.querySelector(".chat-provider-policy-notice")).not.toBeNull(),
  );
  const notice = container.querySelector(".chat-provider-policy-notice");
  expect(notice?.getAttribute("role")).toBe(role);
  if (state === "blocked") {
    expect(notice?.querySelector("strong")?.textContent).toBe("Response blocked");
  }
  expect(notice?.textContent).toContain(copy);
  expect(notice?.querySelector("img, button")).toBeNull();
  publishHistory(publish, initial, () => {
    expect(container.querySelector(".chat-provider-policy-notice")).toBe(notice);
    expect(notice?.getAttribute("role")).toBe(role);
  });
  publish({ messages: [] });
  flush();
  expect(container.querySelector(".chat-provider-policy-notice")).toBeNull();
});

it("does not claim an unavailable request was routed when the model is unknown", async () => {
  const { container } = publishedComposer({
    providerPolicyNotice: { runId: "r", seq: 1, state: "unavailable" },
  });
  await waitForSolid(() =>
    expect(
      container.querySelector(
        ".chat-provider-policy-notice .chat-composer-neighbor-card__copy > span",
      )?.textContent,
    ).toBe("OpenAI declined this request, and Daybreak wasn’t available."),
  );
});

it("offers an explicit discard action with the full warning when unsaved starts block recovery", async () => {
  const discardAndReload = vi.fn();
  const retry = vi.fn();
  const { container } = publishedComposer({
    placementStartup: {
      ...failedPlacement("Page not reloaded. Reloading would discard an unsaved session start."),
      discardAndReload,
    },
    onRetrySessionPlacementStartup: retry,
  });
  await waitForSolid(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.querySelector("details")).toBeNull();
  expect(alert?.querySelector(".app-toast__message")?.textContent).toBe("Page not reloaded.");
  expect(alert?.querySelector(".app-toast__description")?.textContent).toBe(
    "Reloading would discard an unsaved session start.",
  );
  expect(
    Array.from(alert?.querySelectorAll("button") ?? [], (button) => button.textContent?.trim()),
  ).toEqual(["Discard unsaved starts and reload"]);
  const action = container.querySelector<HTMLButtonElement>(".chat-error__discard");
  expect(action?.textContent?.trim()).toBe("Discard unsaved starts and reload");
  expect(discardAndReload).not.toHaveBeenCalled();

  action?.click();

  expect(discardAndReload).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});

it.each([
  [false, true],
  [false, false],
  [true, true],
  [true, false],
])("refreshes without retrying (contention=%s, connected=%s)", async (contention, connected) => {
  const onRefresh = vi.fn(),
    onRetrySessionPlacementStartup = vi.fn();
  const diagnostic = contention ? `Busy\n${model}` : SESSION_REFRESH_GUIDANCE;
  const { container } = publishedComposer({
    connected,
    runError: {
      ...(contention ? { kind: "state_contention" as const } : {}),
      summary: diagnostic,
    },
    onRefresh,
    ...(contention ? { onRetrySessionPlacementStartup } : {}),
  });
  await waitForSolid(() => expect(container.querySelector(".chat-error")).not.toBeNull());
  const notice = container.querySelector(".chat-error");
  if (contention) {
    expect(notice?.classList.contains("chat-error--reply")).toBe(true);
    expect(notice?.classList.contains("app-toast")).toBe(false);
    expect(notice?.querySelector(".app-toast__message")?.getAttribute("role")).toBe("status");
    expect(notice?.querySelector(".app-toast__message")?.textContent).toBe(diagnostic);
    expect(notice?.querySelector("details, [aria-expanded], .lazy-view-error__detail")).toBeNull();
    expect(notice?.querySelector(".app-toast__description")).toBeNull();
    expect(notice?.querySelector("img")).toBeNull();
  }
  const action = notice?.querySelector<HTMLButtonElement>(".chat-error__refresh");
  expect(action).toMatchObject({ disabled: !connected });
  expect(action?.textContent?.trim()).toBe(contention ? "Check status" : "Refresh");
  action?.click();
  expect(onRefresh).toHaveBeenCalledTimes(connected ? 1 : 0);
  if (contention) {
    expect(onRetrySessionPlacementStartup).not.toHaveBeenCalled();
  }
});

it.each([
  "Device setup was still in progress at the last check. Your message hasn’t been sent. Retry checks setup first.",
  "OpenClaw couldn’t confirm whether device setup finished. Your message hasn’t been sent. Retry checks setup first.",
])("does not present an unresolved startup as a confirmed failure: %s", async (diagnostic) => {
  const { container } = publishedComposer({ placementStartup: failedPlacement(diagnostic) });
  await waitForSolid(() => expect(container.querySelector(".chat-error")).not.toBeNull());
  const notice = container.querySelector(".chat-error");
  expect(notice?.querySelector(".app-toast__message")?.textContent).toContain(
    "Session setup needs attention.",
  );
  expect(notice?.querySelector(".lazy-view-error__detail")?.textContent).toBe(diagnostic);
  expect(notice?.textContent).not.toContain("Couldn’t start this session");
});

it("preserves expanded startup diagnostics and focus", async () => {
  const diagnostic = "Synthetic failure\n  at workspace/session.ts:42";
  const initial: ComposerProps = {
    messages: [],
    placementStartup: failedPlacement(diagnostic),
  };
  const { container, publish } = publishedComposer(initial);
  await waitForSolid(() => expect(container.querySelector("details")).not.toBeNull());
  const details = container.querySelector("details")!;
  const summary = container.querySelector("summary")!;
  summary.click();
  flush();
  summary.focus();
  publishHistory(publish, initial, () => {
    expect(container.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(document.activeElement).toBe(summary);
    expect(details.querySelector(".lazy-view-error__detail")?.textContent).toBe(diagnostic);
  });
});

it.each([false, true])(
  "updates startup recovery when the error changes (mobile=%s)",
  async (mobile) => {
    const error = "thread not loaded: synthetic-thread";
    const { container, publish } = publishedComposer(
      {
        connected: true,
        runError: { summary: error },
      },
      mobile,
    );
    await waitForSolid(() => expect(container.querySelector(".chat-error")).not.toBeNull());
    const copy = container.querySelector(".app-toast__message");
    expect(container.querySelector(".chat-error")?.textContent).toContain(
      "OpenClaw couldn't find the saved conversation data needed to continue.",
    );
    expect(copy?.textContent).toContain("Start a new conversation and send your request again.");
    expect(copy?.closest("details")).toBeNull();
    expect(container.querySelector("details")?.open).toBe(false);
    expect(container.querySelector(".lazy-view-error__detail")?.textContent).toContain(error);
    publish({ connected: true, messages: [], runError: { summary: "Ordinary failure" } });
    flush();
    expect(container.textContent).not.toContain(
      "Start a new conversation and send your request again.",
    );
    expect(container.textContent).toContain("Ordinary failure");
  },
);

it.each(["chatgpt_business_usage_limit", "chatgpt_consumer_usage_limit"] as const)(
  "keeps %s recovery beside a transcript error and resets dismissal for a new run",
  async (kind) => {
    const restoreDialog = installDialogPolyfill();
    const initial: ComposerProps = {
      sessionKey: "agent:main:business-limit",
      messages: [{ openclawRunError: { runId: "run-1", summary: "Usage limit reached" } }],
      runError: {
        kind,
        runId: "run-1",
        summary: "Usage limit reached",
      },
    };
    const view = publishedNotices(renderChatComposerNotices, initial);
    try {
      await waitForSolid(() => expect(view.container.querySelector("dialog")?.open).toBe(true));
      view.getByRole("button", { name: "Close" }).click();
      flush();
      publishHistory(view.publish, initial, () => {
        expect(view.container.querySelector("dialog")?.open).toBe(false);
      });
      view.publish({ ...initial, runError: { ...initial.runError!, runId: "run-2" } });
      await waitForSolid(() => expect(view.container.querySelector("dialog")?.open).toBe(true));
      view.publish({ messages: [] });
      flush();
      expect(view.container.querySelector("dialog")).toBeNull();
    } finally {
      view.unmount();
      restoreDialog();
    }
  },
);

it.each(["refresh", "details", "message"] as const)(
  "keeps available mobile error actions and diagnostics (%s)",
  async (variant) => {
    const onRefresh = vi.fn();
    const diagnostic =
      variant === "message" ? "Stopped." : "Request interrupted.\nPlease check the conversation.";
    const { container } = publishedComposer(
      {
        connected: true,
        runError: { kind: "stop", summary: diagnostic },
        onRefresh: variant === "refresh" ? onRefresh : undefined,
      },
      true,
    );
    await waitForSolid(() => expect(container.querySelector(".chat-error")).not.toBeNull());
    const notice = container.querySelector(".chat-error")!;
    expect(notice.textContent).toContain(
      diagnostic === "Stopped." ? diagnostic : "Request interrupted.",
    );
    expect(notice.querySelector(".app-toast__dismiss")).toBeNull();
    const details = notice.querySelector("details");
    if (variant === "message") {
      expect(details).toBeNull();
    } else {
      expect(details?.open).toBe(false);
      expect(details?.querySelector("summary .chat-copy-btn")).toBeNull();
      details!.open = true;
      expect(details?.querySelector(".lazy-view-error__detail")?.textContent).toBe(diagnostic);
      expect(details?.querySelector(".chat-copy-btn")?.getAttribute("aria-label")).toBe(
        t("chat.copyError"),
      );
    }
    const refresh = notice.querySelector<HTMLButtonElement>(".chat-error__refresh");
    if (variant === "refresh") {
      refresh!.click();
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(details?.open).toBe(true);
    } else {
      expect(refresh).toBeNull();
    }
  },
);

describe("chat view notice integration", () => {
  beforeEach(async () => {
    onTestFinished(installChatComposerPickerDismissal(document));
    installTranscriptDomMocks();
    await import("./chat-view-notices-content.tsx");
  });

  afterEach(() => {
    resetChatViewState();
    resetTranscriptTestDom();
  });

  describe("chat run error", () => {
    it.each([false, true])(
      "keeps the full redacted reply error and dismiss focus (mobile=%s)",
      async (mobile) => {
        const diagnostic =
          "⚠️ 🛠️ Error:  gateway disconnected near 🧭\n  indented\tdetail\n<img src=x onerror=alert(1)>\npassword=synthetic-secret\nFinal diagnostic line  ";
        const renderedDiagnostic =
          "Error:  gateway disconnected near 🧭\n  indented\tdetail\n<img src=x onerror=alert(1)>\npassword=[redacted]\nFinal diagnostic line";
        const onRefresh = vi.fn();
        const onDismissRunError = vi.fn();
        const initial: ComposerProps = {
          connected: true,
          messages: [],
          runError: { summary: diagnostic },
          onRefresh,
          onDismissRunError,
        };
        const { container, publish } = publishedComposer(initial, mobile);
        const notice = await waitForElement(container, ".chat-error.chat-error--reply");
        const message = requireElement(notice, ".app-toast__message", "reply diagnostic");
        expect(notice.classList.contains("app-toast")).toBe(false);
        expect(message.getAttribute("role")).toBe("alert");
        expect(message.textContent).toBe(renderedDiagnostic);
        expect(notice.textContent).not.toContain("synthetic-secret");
        expect(
          notice.querySelector(
            "img, details, summary, [aria-expanded], .lazy-view-error__chevron, .lazy-view-error__detail",
          ),
        ).toBeNull();
        expect(notice.querySelectorAll("button")).toHaveLength(1);
        const dismiss = notice.querySelector<HTMLButtonElement>(
          ".chat-error__dismiss.app-toast__dismiss",
        )!;
        expect(dismiss.getAttribute("aria-label")).toBe("Dismiss error");
        dismiss.focus();
        publishHistory(publish, initial, () => {
          expect(container.querySelector(".chat-error--reply")).toBe(notice);
          expect(message.textContent).toBe(renderedDiagnostic);
          expect(document.activeElement).toBe(dismiss);
        });
        expect(onRefresh).not.toHaveBeenCalled();
        expect(onDismissRunError).not.toHaveBeenCalled();
        dismiss.click();
        expect(onDismissRunError).toHaveBeenCalledOnce();
      },
    );

    it("keeps diagnostic disclosure and copy in the persistent request error", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const diagnostic =
        "⚠️ 🛠️ Error:  gateway disconnected near 🧭\n  indented\tdetail\n<img src=x onerror=alert(1)>\nFinal diagnostic line  ";
      const renderedDiagnostic =
        "  Error:  gateway disconnected near 🧭\n  indented\tdetail\n<img src=x onerror=alert(1)>\nFinal diagnostic line  ";
      const onDismissError = vi.fn();
      const onRetrySessionPlacementStartup = vi.fn();
      const container = renderChatView({
        error: diagnostic,
        onDismissError,
        onRetrySessionPlacementStartup,
      });
      const alert = await waitForElement(container, ".chat-error.app-toast");
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.classList.contains("app-toast--single-row")).toBe(false);
      const details = requireElement(alert, "details", "request disclosure");
      expect(details.hasAttribute("open")).toBe(false);
      const fullDiagnostic = requireElement(
        details,
        ".lazy-view-error__detail",
        "request diagnostic",
      );
      expect(fullDiagnostic.textContent).toBe(renderedDiagnostic);
      expect(fullDiagnostic.getAttribute("aria-label")).toBe("Error details");
      expect(alert.textContent).not.toMatch(/[⚠🛠]/u);
      expect(alert.querySelector("img")).toBeNull();
      const summary = requireElement(details, "summary", "request header");
      assert(summary instanceof HTMLElement);
      expect(summary.textContent).toContain("Show details");
      expect(alert.querySelectorAll(".chat-copy-btn")).toHaveLength(1);
      const copy = details.querySelector<HTMLButtonElement>('[aria-label="Copy error"]')!;
      for (const open of [false, true]) {
        if (open) {
          summary.click();
          flush();
        }
        copy.click();
        await waitForFast(() => expect(copy.disabled).toBe(false));
        await waitForFast(() => expect(writeText).toHaveBeenCalledTimes(open ? 2 : 1));
        expect(writeText).toHaveBeenLastCalledWith(diagnostic);
        expect(details.hasAttribute("open")).toBe(open);
      }
      summary.click();
      expect(onDismissError).not.toHaveBeenCalled();
      expect(onRetrySessionPlacementStartup).not.toHaveBeenCalled();
      expect(alert.closest(".chat-topbar-notices")).not.toBeNull();
      alert.querySelector<HTMLButtonElement>('[aria-label="Dismiss error"]')!.click();
      expect(onDismissError).toHaveBeenCalledOnce();
    });

    it.each([true])("keeps startup Retry owned by retryable=%s", async (retryable) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const onRetrySessionPlacementStartup = vi.fn();
      const container = renderChatView({
        placementStartup: {
          sessionKey: "agent:main:startup",
          targetKind: "profile",
          phase: "failed",
          startedAt: 1,
          error: "⚠️ Provisioning failed\n  Final diagnostic line  ",
          retryable,
        },
        onRetrySessionPlacementStartup,
      });
      const alert = await waitForElement(container, ".chat-error", "startup error");
      expect(
        requireElement(alert, ".lazy-view-error__detail", "startup diagnostic").textContent,
      ).toBe(" Provisioning failed\n  Final diagnostic line  ");
      expect(alert.textContent).not.toContain("⚠");
      const details = requireElement(alert, "details", "startup disclosure");
      expect(requireElement(details, "summary", "startup header").textContent).toContain(
        "Show details",
      );
      expect(
        requireElement(details, ".lazy-view-error__detail", "startup diagnostic").getAttribute(
          "aria-label",
        ),
      ).toBe("Error details");
      const copy = details.querySelector<HTMLButtonElement>('[aria-label="Copy error"]');
      expect(copy).not.toBeNull();
      copy?.click();
      await waitForFast(() =>
        expect(writeText).toHaveBeenCalledWith("⚠️ Provisioning failed\n  Final diagnostic line  "),
      );
      expect(details.hasAttribute("open")).toBe(false);
      alert.querySelector<HTMLElement>("summary")?.click();
      expect(onRetrySessionPlacementStartup).not.toHaveBeenCalled();
      const retry = Array.from(alert.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Retry",
      );
      expect(Boolean(retry)).toBe(retryable);
      retry?.click();
      expect(onRetrySessionPlacementStartup).toHaveBeenCalledTimes(retryable ? 1 : 0);
    });
  });

  describe("cloud workspace conflict notice", () => {
    const conflict = {
      paths: [
        "src/[path]-1.ts",
        "src/path-2.ts",
        "src/path-3.ts",
        "src/path-4.ts",
        "src/path-5.ts",
        "src/path-6.ts",
      ],
      stagedResultRef: "refs/openclaw/worker-results/claim-123",
      totalCount: 9,
    };

    it("bounds conflict guidance and copies the selected path recovery command", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const onDismissWorkspaceConflict = vi.fn();
      const container = renderChatView({
        workspaceConflict: conflict,
        onDismissWorkspaceConflict,
      });

      const notice = await waitForElement(container, ".chat-workspace-conflict-notice");
      expect(notice.closest(".agent-chat__composer-notices")).not.toBeNull();
      expect(notice.textContent).toContain("9 cloud workspace conflicts");
      expect(notice.querySelector(".chat-composer-neighbor-card__copy > span")?.textContent).toBe(
        "Expand to see affected paths.",
      );
      expect(notice.querySelectorAll(".chat-workspace-conflict-paths li")).toHaveLength(5);
      expect(notice.textContent).toContain("+4 more paths");
      expect(notice.textContent).toContain(conflict.stagedResultRef);
      expect(notice.textContent).toContain("Git Bash on Windows");
      expect(notice.textContent).toContain("file/directory conflict");
      expect(notice.textContent).toContain("cloud deleted it");
      expect(notice.textContent).toContain("staged ref is missing");

      const commands = [...notice.querySelectorAll(".chat-workspace-conflict-commands code")].map(
        (element) => element.textContent,
      );
      expect(commands).toEqual([
        "git show 'refs/openclaw/worker-results/claim-123:src/[path]-1.ts'",
        "git checkout 'refs/openclaw/worker-results/claim-123' -- ':(top,literal)src/[path]-1.ts'",
      ]);
      expect(
        notice.querySelector<HTMLButtonElement>('[aria-label="Copy cloud inspect command"]'),
      ).toBeInstanceOf(HTMLButtonElement);
      expect(
        notice.querySelector<HTMLButtonElement>('[aria-label="Copy take-cloud command"]'),
      ).toBeInstanceOf(HTMLButtonElement);

      const rows = notice.querySelectorAll(".chat-workspace-conflict-paths li");
      rows[1]?.querySelectorAll<HTMLButtonElement>("button")[1]?.click();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith(
        "git checkout 'refs/openclaw/worker-results/claim-123' -- ':(top,literal)src/path-2.ts'",
      );

      notice
        .querySelector<HTMLButtonElement>('[aria-label="Dismiss workspace conflict notice"]')!
        .click();
      expect(onDismissWorkspaceConflict).toHaveBeenCalledTimes(1);
    });

    it.each(["\u0085"])(
      "keeps terminal-control paths visible without building copyable commands (%j)",
      async (controlSequence) => {
        const entryPath = `src/${controlSequence}unsafe.ts`;
        const normalizedConflict = workspaceResultConflictFromTranscript({
          role: "custom",
          customType: "cloud-workspace-conflict",
          details: {
            paths: [entryPath],
            stagedResultRef: "refs/openclaw/worker-results/claim-unsafe",
          },
        });
        expect(normalizedConflict).toBeDefined();
        const container = renderChatView({ workspaceConflict: normalizedConflict });
        await waitForSolid(() =>
          expect(container.querySelector(".chat-workspace-conflict-paths code")?.textContent).toBe(
            workspaceConflictPathForDisplay(entryPath),
          ),
        );
        expect(container.querySelector(".chat-workspace-conflict-commands")).toBeNull();
        expect(container.textContent).toContain(
          "OpenClaw can’t offer copyable commands because the filenames contain characters that can affect your terminal. Copy the staged result reference to review the cloud versions in the checkout that holds it.",
        );
      },
    );
  });

  describe("cloud worker disk-space notice", () => {
    it("updates persistent disk guidance and clears it after recovery", async () => {
      const container = createComposerContainer();
      const selector = ".chat-cloud-disk-space-notice";
      const showDiskSpace = (diskSpace: TopbarProps["diskSpace"]) =>
        renderChatInto(container, { diskSpace });
      showDiskSpace({ status: "warning", availableBytes: 400, totalBytes: 1_000, observedAtMs: 1 });
      await waitForElement(container, selector, "disk-space notice");
      showDiskSpace({
        status: "critical",
        availableBytes: 50 * 1024 * 1024,
        totalBytes: 10 * 1024 * 1024 * 1024,
        observedAtMs: 1_000,
      });
      const notice = requireElement(container, selector, "disk-space notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("Cloud session disk space is critically low");
      expect(notice.textContent).toContain("The agent may stop if it can’t write files.");
      expect(notice.querySelector("svg")).not.toBeNull();
      expect(notice.querySelector("button")).toBeNull();
      expect(notice.closest(".chat-topbar-notices")).not.toBeNull();
      showDiskSpace({ status: "ok", availableBytes: 800, totalBytes: 1_000, observedAtMs: 2 });
      expect(container.querySelector(selector)).toBeNull();
    });
  });
});

it("keeps diagnostics available without offering a public bug report", async () => {
  const { container } = publishedNotices<TopbarProps>(renderChatTopbarNotices, {
    error: "Could not restore the conversation.",
    errorDetail: "The session directory is missing.",
  });
  await waitForSolid(() => expect(container.querySelector("details")).not.toBeNull());
  expect(container.textContent).toContain("Could not restore the conversation.");
  expect(container.textContent).not.toContain("Report a bug");
});
