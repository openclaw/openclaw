/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { adoptBootComposer, retireBootComposer } from "../../app/boot-composer.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings } from "../../app/settings.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createMockBoardProvider } from "../../test-helpers/board-provider.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { adoptBootComposer as adoptRouteComposer } from "./chat-pane-boot-composer.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import type { ChatPaneProps } from "./chat-pane.tsx";
import "./chat-pane.tsx";
import { discardPrewarmedChatSnapshot, prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import * as desktop from "./components/chat-details-desktop-loader.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import * as snapshotDatabase from "./session-snapshot-database.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "./session-snapshot-record.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";

function mountedFixture(
  id: string,
  row: Partial<Parameters<typeof createMountedPanes>[0][number]> = {},
) {
  installTranscriptDomMocks();
  onTestFinished(resetTranscriptTestDom);
  const sessionKey = `agent:main:${id}`;
  const fixture = createMountedPanes([
    { key: sessionKey, kind: "direct", sessionId: id, updatedAt: 1, ...row },
  ]);
  return {
    ...fixture,
    sessionKey,
    render: (props: Partial<ChatPaneProps> = {}) =>
      mountPane(fixture.context, { paneId: id, sessionKey, ...props }),
  };
}

function mountPane(context: ApplicationContext, props: Partial<ChatPaneProps>) {
  const container = document.body.appendChild(createApplicationContextProvider(context));
  const pane = Object.assign(document.createElement("openclaw-chat-pane"), props);
  container.append(pane);
  onTestFinished(() => container.remove());
  return { container, pane };
}

const composerSelector = ".agent-chat__composer-combobox textarea";

function mountBootInput(value = "") {
  const input = document.createElement("textarea");
  input.id = "openclaw-boot-composer";
  input.value = value;
  document.documentElement.setAttribute("data-openclaw-boot-chat", "");
  document.body.append(input);
  adoptBootComposer(true);
  onTestFinished(() => {
    retireBootComposer();
    document.documentElement.removeAttribute("data-openclaw-boot-chat");
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
  });
  return input;
}

async function mountedHandoff(typed: boolean) {
  const fixture = mountedFixture("handoff");
  const container = document.body.appendChild(createApplicationContextProvider(fixture.context));
  onTestFinished(() => container.remove());
  const pane = fixture.mount(fixture.sessionKey);
  container.appendChild(pane.element);
  await pane.updateComplete;
  const input = expectDefined(
    pane.querySelector<HTMLTextAreaElement>(composerSelector),
    "composer",
  );
  const send = vi.spyOn(pane.state, "handleSendChat").mockResolvedValue(undefined);
  const change = vi.spyOn(pane.state, "handleChatDraftChange");
  const boot = mountBootInput("Startup note");
  boot.toggleAttribute("data-typed", typed);
  boot.setAttribute("data-submit-queued", "");
  const handoff = async (account: ApplicationContext["bootDraftAccount"]) => {
    Object.assign(pane.context, { bootDraftAccount: account });
    pane.ownsRouteComposer = true;
    adoptRouteComposer(pane);
    await pane.updateComplete;
  };
  return { handoff, input, send, change, state: pane.state };
}

it.each([false, true])(
  "only hands off new typing for an unknown writer (typed: %s)",
  async (typed) => {
    const { handoff, input, send, change, state } = await mountedHandoff(typed);
    await handoff("unknown");
    expect(input.value).toBe(typed ? "Startup note" : "");
    expect(state.chatMessage).toBe(input.value);
    expect(change).toHaveBeenCalledTimes(typed ? 1 : 0);
    await handoff("matched");
    expect(input.value).toBe("Startup note");
    expect(change).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  },
);

it.each([
  ["held", "matched"],
  ["held", "changed"],
  ["pending", "matched"],
  ["pending", "changed"],
] as const)(
  "recovers held startup text alongside a mounted edit only for the writer (%s to %s)",
  async (waiting, account) => {
    const { handoff, input, send, change, state } = await mountedHandoff(waiting === "held");
    await handoff(waiting);
    expect(input.value).toBe("");
    expect(change).not.toHaveBeenCalled();
    input.value = "Later note";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await handoff(waiting);
    expect(state.chatMessage).toBe("Later note");
    await handoff(account);
    expect(input.value).toBe(account === "matched" ? "Later note\nStartup note" : "Later note");
    expect(state.chatMessage).toBe(input.value);
    expect(send).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "holds DOM completion until the yielded pane mounts or retires (retire: %s)",
  async (retire) => {
    mountBootInput();
    const yielding = createDeferred();
    vi.stubGlobal("chrome", {});
    vi.stubGlobal("scheduler", { yield: () => yielding.promise });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    onTestFinished(() => {
      yielding.resolve();
      hidden.mockRestore();
      vi.unstubAllGlobals();
    });
    const { pane, container } = mountedFixture("yielded-pane").render({
      active: true,
      presented: true,
    });
    await vi.dynamicImportSettled();
    flush();
    let completed = false;
    const completion = pane.updateComplete.then(() => {
      completed = true;
    });
    await Promise.resolve();
    flush();
    expect(pane.querySelector(".chat-pane__header")).toBeNull();
    expect(pane.querySelector(".lazy-view-state--route")).not.toBeNull();
    expect(completed).toBe(false);

    if (retire) {
      container.remove();
      await completion;
    }
    yielding.resolve();
    await completion;
    await Promise.resolve();
    flush();
    expect(completed).toBe(true);
    expect(pane.querySelectorAll(".chat-pane__header")).toHaveLength(retire ? 0 : 1);
  },
);

it("mounts route handoffs immediately without a retained boot composer", async () => {
  const yieldTask = vi.fn(() => Promise.resolve());
  vi.stubGlobal("chrome", {});
  vi.stubGlobal("scheduler", { yield: yieldTask });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { pane } = mountedFixture("immediate-pane").render({ active: true, presented: true });
  await waitForSolid(() => expect(pane.querySelector(".chat-pane__header")).not.toBeNull());
  await pane.updateComplete;
  expect(yieldTask).not.toHaveBeenCalled();
});

it("applies a route draft and its focus cue to an already mounted native pane", async () => {
  const { pane } = mountedFixture("bridge-draft").render({ active: true, presented: true });
  const textarea = await waitForSolid(() =>
    expectDefined(pane.querySelector<HTMLTextAreaElement>(composerSelector), "composer"),
  );
  Object.assign(pane, { draft: "What can you do?", focusComposer: true });
  await pane.updateComplete;
  expect(textarea.value).toBe("What can you do?");
  expect(document.activeElement).toBe(textarea);
  expect(textarea.closest(".agent-chat__input")?.classList).toContain(
    "agent-chat__input--prefill-attention",
  );
});

it("updates held Send as a mounted composer's draft changes between commands and ordinary input", async () => {
  const fixture = mountedFixture("held-send");
  const client = expectDefined(fixture.context.gateway.snapshot.client, "recovering client");
  Object.defineProperty(client, "recoveryScopeReady", { value: false });
  const container = document.body.appendChild(createApplicationContextProvider(fixture.context));
  onTestFinished(() => container.remove());
  const pane = fixture.mount(fixture.sessionKey);
  container.appendChild(pane.element);
  await pane.updateComplete;
  const sendChat = vi.spyOn(pane.state, "handleSendChat").mockResolvedValue(undefined);
  pane.state.handleChatDraftChange("/stop");
  await pane.updateComplete;
  const input = expectDefined(
    pane.querySelector<HTMLTextAreaElement>(composerSelector),
    "composer",
  );
  const send = expectDefined(pane.querySelector<HTMLButtonElement>(".chat-send-btn--send"), "send");
  const edit = async (draft: string) => {
    input.value = draft;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await pane.updateComplete;
    expect(pane.querySelector(composerSelector)).toBe(input);
  };

  expect(send.disabled).toBe(false);
  await edit("Keep this ordinary draft");
  expect(input.value).toBe("Keep this ordinary draft");
  expect(send.disabled).toBe(true);
  send.click();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(sendChat).not.toHaveBeenCalled();

  await edit("/approve approval-123 allow-once");
  expect(send.disabled).toBe(false);
  send.click();
  expect(sendChat).toHaveBeenCalledOnce();
});

it("replaces the command provider while document-hidden rendering is parked", async () => {
  let visibility: DocumentVisibilityState = "visible";
  const visibilitySpy = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibility);
  onTestFinished(() => visibilitySpy.mockRestore());
  const { sessionKey, render } = mountedFixture("bridge-board-provider");
  const first = createMockBoardProvider(sessionKey);
  const second = createMockBoardProvider(sessionKey);
  const subscribe = vi.spyOn(second.events, "subscribe");
  const { pane } = render({ boardProvider: first });
  await pane.updateComplete;
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  pane.boardProvider = second;
  await waitForSolid(() => expect(subscribe).toHaveBeenCalledOnce());
  second.emitCommand({ kind: "focus_tab", tabId: "research" });
  expect(loadSettings().boardSessionViews?.[sessionKey]?.activeTabId).toBe("research");
  first.emitCommand({ kind: "focus_tab", tabId: "main" });
  expect(loadSettings().boardSessionViews?.[sessionKey]?.activeTabId).toBe("research");
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await pane.updateComplete;
});

it("opens provider findings through the mounted pane's first rendered frame", async () => {
  const review = {
    id: "bridge-review",
    runId: "bridge-paused-run",
    canContinue: true,
    explanation: "The agent tried to modify a synthetic file outside the selected project.",
    continuationMessage: "Continue only inside the selected project.",
  };
  const { container, pane } = mountedFixture("bridge-provider-review", {
    agentId: "main",
    providerReview: review,
  }).render({ active: true });
  const dialog = () => container.querySelector("openclaw-modal-dialog");
  await pane.updateComplete;
  await vi.dynamicImportSettled();
  const reviewButton = await waitForSolid(() =>
    expectDefined(
      container.querySelector<HTMLButtonElement>(".chat-provider-review button"),
      "provider review",
    ),
  );
  reviewButton.click();
  await vi.dynamicImportSettled();
  await waitForSolid(() => {
    expect(dialog()?.textContent).toContain(review.explanation);
    expect(dialog()?.querySelector("blockquote")?.textContent).toBe(review.continuationMessage);
  });
  expectDefined(
    container.querySelector<HTMLButtonElement>("openclaw-modal-actions button"),
    "modal action",
  ).click();
  await waitForSolid(() => expect(dialog()).toBeNull());
  expect(reviewButton.isConnected).toBe(true);
  reviewButton.click();
  await waitForSolid(() => expect(dialog()?.textContent).toContain(review.explanation));
});

it.each([
  "ready",
  "dashboard-link",
  "holding",
  "fallback",
  "unavailable",
  "unavailable-holding",
  "unavailable-fallback",
] as const)(
  "admits the first pane from a pending snapshot, bounded at 100ms (%s)",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const yielding = createDeferred();
    const yieldTask = vi.fn(() => yielding.promise);
    vi.stubGlobal("scheduler", { yield: yieldTask });
    onTestFinished(() => {
      yielding.resolve();
      vi.unstubAllGlobals();
    });
    const bootComposer = mountBootInput("Keep the pending draft");
    bootComposer.setAttribute("data-focused", "");
    bootComposer.focus();
    bootComposer.setSelectionRange(5, 8, "backward");
    const fixture = mountedFixture("snapshot-admission");
    const details = outcome === "dashboard-link" ? createDeferred<never>() : undefined;
    using load = details
      ? vi.spyOn(desktop, "loadChatDetailsDesktopComposition").mockReturnValue(details.promise)
      : undefined;
    const gateway = fixture.context.gateway;
    gateway.snapshot.phase = "connecting";
    Object.defineProperty(gateway.snapshot.client, "offlineRecoveryScope", { value: "account-a" });
    const key = resolveChatSnapshotKey(
      {
        settings: gateway.connection,
        client: gateway.snapshot.client,
        hello: gateway.snapshot.hello,
        agentsList: fixture.context.agents.state.agentsList,
      },
      { sessionKey: fixture.sessionKey },
    );
    const read = createDeferred<unknown>();
    const disk = vi
      .spyOn(snapshotDatabase, "readStoredChatSnapshotRecord")
      .mockReturnValue(read.promise);
    onTestFinished(async () => {
      read.resolve(undefined);
      discardPrewarmedChatSnapshot();
      disk.mockRestore();
      vi.useRealTimers();
    });
    const prepared = prewarmChatSnapshot(key);
    const warmFrame = outcome.endsWith("holding")
      ? "holding"
      : outcome.endsWith("fallback")
        ? "fallback"
        : undefined;
    if (warmFrame) {
      document.documentElement.setAttribute("data-openclaw-warm-frame", warmFrame);
    }
    const view = fixture.render({
      active: true,
      ownsRouteComposer: true,
      presentationId: "snapshot-active",
      routeFace: details ? "dashboard" : undefined,
      sessionSnapshotStore: new SessionSnapshotStore(),
    });
    const inactive = fixture.render({
      paneId: "inactive",
      active: false,
      ownsRouteComposer: false,
      presentationId: "snapshot-inactive",
      sessionSnapshotStore: new SessionSnapshotStore(),
    });
    flush();
    await vi.advanceTimersByTimeAsync(99);
    flush();
    expect(view.pane.querySelector(".chat-pane__header")).toBeNull();
    expect(view.pane.querySelector(".lazy-view-state--route")).not.toBeNull();
    expect(inactive.pane.querySelector("textarea")).toBeNull();
    expect(view.pane.querySelectorAll("textarea")).toHaveLength(1);
    expect(view.pane.querySelector("textarea")).toBe(bootComposer);
    expect(bootComposer.value).toBe("Keep the pending draft");
    inactive.container.remove();
    if (!outcome.startsWith("unavailable")) {
      read.resolve({
        projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
        savedAt: 1,
        sessionKey: key,
        sessionId: "snapshot-session",
        snapshot: {
          messages: [{ role: "assistant", content: "Stored conversation" }],
          pagination: { hasMore: false, completeSnapshot: true },
          sessionId: "snapshot-session",
          details: details
            ? { locale: "en", docking: { layout: JSON.stringify([window.innerWidth]), wide: true } }
            : undefined,
          sessionState: {
            archived: true,
            unarchiveAllowed: false,
            parentSession: { key: "agent:main:parent", title: "Stored parent" },
          },
        },
      });
      await prepared;
      await vi.advanceTimersByTimeAsync(0);
      flush();
      if (details) {
        expect(view.pane.routeFace).toBe("dashboard");
        expect(load).toHaveBeenCalledOnce();
        expect(view.pane.querySelector(".lazy-view-state--route")).not.toBeNull();
        expect(view.pane.querySelector("textarea")).toBe(bootComposer);
        expect(bootComposer.value).toBe("Keep the pending draft");
        details.reject(new Error("Details unavailable"));
        await vi.advanceTimersByTimeAsync(0);
        flush();
      }
      expect(view.pane.querySelector(".chat-pane__header")).not.toBeNull();
      expect(view.pane.querySelector(".lazy-view-state--route")).toBeNull();
      expect(view.pane.querySelector(".chat-pane__parent-session")?.textContent).toContain(
        "Stored parent",
      );
      await waitForSolid(() =>
        expect(view.pane.querySelector(".agent-chat__disabled-banner--replacement")).not.toBeNull(),
      );
      expect(view.pane.querySelector(".agent-chat__input")).toBeNull();
      expect(view.pane.querySelector('[data-cached-session="true"]')).not.toBeNull();
      if (outcome === "holding") {
        expect(yieldTask).toHaveBeenCalledOnce();
        expect(view.pane.textContent).not.toContain("Stored conversation");
        expect(view.pane.querySelector(".chat-conversation-loading")).toBeNull();
        yielding.resolve();
        await yielding.promise;
        flush();
      } else {
        expect(yieldTask).not.toHaveBeenCalled();
      }
      expect(view.pane.textContent).toContain("Stored conversation");
    } else {
      await vi.advanceTimersByTimeAsync(1);
      flush();
      if (warmFrame) {
        expect(yieldTask).not.toHaveBeenCalled();
      } else {
        expect(view.pane.querySelector(".chat-pane__header")).toBeNull();
        expect(view.pane.querySelector("textarea")).toBe(bootComposer);
        expect(yieldTask).toHaveBeenCalledOnce();
        yielding.resolve();
        await yielding.promise;
        flush();
      }
      expect(view.pane.querySelector(".chat-pane__header")).not.toBeNull();
      expect(view.pane.querySelector(".lazy-view-state--route")).toBeNull();
      const composer = view.pane.querySelector<HTMLTextAreaElement>(composerSelector);
      expect(composer?.value).toBe("Keep the pending draft");
      await view.pane.updateComplete;
      expect([
        composer?.selectionStart,
        composer?.selectionEnd,
        composer?.selectionDirection,
      ]).toEqual([5, 8, "backward"]);
      expect(view.pane.querySelectorAll("textarea")).toHaveLength(1);
      read.resolve(undefined);
      await prepared;
    }
  },
);
