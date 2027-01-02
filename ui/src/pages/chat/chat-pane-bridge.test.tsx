/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { IDBFactory } from "fake-indexeddb";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { adoptBootComposer, retireBootComposer } from "../../app/boot-composer.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings } from "../../app/settings.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import * as database from "../../lib/chat/control-ui-database.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createMockBoardProvider } from "../../test-helpers/board-provider.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { admitQueuedMessageForSession } from "./chat-outbox-admission.test-support.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import type { ChatPaneProps } from "./chat-pane.tsx";
import "./chat-pane.tsx";
import { updateQueuedMessage } from "./chat-queue.ts";
import { discardPrewarmedChatSnapshot, prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import * as desktop from "./components/chat-details-desktop-loader.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import * as snapshotDatabase from "./session-snapshot-database.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "./session-snapshot-projection.ts";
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

it("accepts input while a failed initial draft read recovers", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("sessionStorage", createStorageMock());
  const recovery = createDeferred<{ status: "storage-failed" }>();
  const boot = document.createElement("textarea");
  boot.id = "openclaw-boot-composer";
  document.documentElement.setAttribute("data-openclaw-boot-chat", "");
  document.body.append(boot);
  adoptBootComposer(true);
  onTestFinished(() => {
    recovery.resolve({ status: "storage-failed" });
    retireBootComposer();
    document.documentElement.removeAttribute("data-openclaw-boot-chat");
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
    vi.unstubAllGlobals();
  });
  const fixture = mountedFixture("cold-draft", { agentId: "main" });
  const initial = vi
    .spyOn(database, "readStoredComposerRecord")
    .mockRejectedValueOnce(new Error("Read failed"));
  vi.spyOn(database, "hasStoredComposerDrafts").mockResolvedValue(true);
  const prepare = vi
    .spyOn(draftStore, "prepareDurableComposerRecovery")
    .mockReturnValue(recovery.promise);
  const { pane } = fixture.render({ active: true, ownsRouteComposer: true });
  await waitForSolid(() =>
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ scopeKey: expect.stringContaining(fixture.sessionKey) }),
    ),
  );
  expect(initial).toHaveBeenCalledWith(expect.stringContaining(fixture.sessionKey));
  const input = await waitForSolid(() =>
    expectDefined(pane.querySelector<HTMLTextAreaElement>(composerSelector), "composer"),
  );
  expect(boot.isConnected).toBe(false);
  expect(input.value).toBe("");
  expect(input.disabled).toBe(false);
  input.value = "New draft";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await pane.updateComplete;
  expect(input.value).toBe("New draft");
  recovery.resolve({ status: "storage-failed" });
  await pane.composerRestored;
  expect(pane.querySelector(composerSelector)).toBe(input);
  expect(input.value).toBe("New draft");
});

it.each([false, true])(
  "holds DOM completion until the yielded pane mounts or retires (retire: %s)",
  async (retire) => {
    const bootComposer = document.createElement("textarea");
    bootComposer.id = "openclaw-boot-composer";
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    document.body.append(bootComposer);
    adoptBootComposer(true);
    const yielding = createDeferred();
    vi.stubGlobal("chrome", {});
    vi.stubGlobal("scheduler", { yield: () => yielding.promise });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    onTestFinished(() => {
      retireBootComposer();
      document.documentElement.removeAttribute("data-openclaw-boot-chat");
      document.documentElement.removeAttribute("data-openclaw-warm-frame");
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

const review = {
  id: "bridge-review",
  runId: "bridge-paused-run",
  canContinue: true,
  explanation: "The agent tried to modify a synthetic file outside the selected project.",
  continuationMessage: "Continue only inside the selected project.",
};

it.each([
  { sendState: "held", pause: "before Retry", failedWrite: false },
  { sendState: "failed", pause: "before Retry", failedWrite: false },
  { sendState: "held", pause: "while editing", failedWrite: false },
  { sendState: "failed", pause: "while editing", failedWrite: false },
  { sendState: "held", pause: "before Retry", failedWrite: true },
  { sendState: "held", pause: "offline", failedWrite: false },
] as const)(
  "saves a $sendState Interrupt draft without sending ($pause, write failure: $failedWrite)",
  async ({ sendState, pause, failedWrite }) => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const id = "paused-draft";
    const fixture = mountedFixture(id, { agentId: "main" });
    const { context, sessionKey, emitGatewayEvent } = fixture;
    const request = vi.spyOn(expectDefined(context.gateway.snapshot.client, "client"), "request");
    const container = document.body.appendChild(createApplicationContextProvider(context));
    onTestFinished(() => container.remove());
    const pane = fixture.mount(sessionKey);
    container.appendChild(pane.element);
    await pane.updateComplete;
    await vi.dynamicImportSettled();
    const { state } = pane;
    const row = { createdAt: 1, sessionKey, agentId: "main", routingSessionKey: sessionKey };
    const draft = {
      ...row,
      id: "draft",
      text: "Include the published totals",
      sessionId: id,
      sendRunId: "original-delivery",
      expectedLeafEntryId: "start",
      sendAttempts: 0,
      sendState,
      queueMode: "interrupt",
      offlineTarget: "captured",
      storageScope: outboxStorageScope(state, true),
    } as const;
    const ordinary = { ...row, id: "ordinary", text: "Ordinary", sendState: "held" } as const;
    const attempted = {
      ...draft,
      id: "attempted",
      text: "Earlier input",
      sendRunId: "earlier-delivery",
      sendAttempts: 1,
      sendState: "held",
    } as const;
    for (const item of [draft, ordinary, attempted]) {
      const admission = captureChatOutboxAdmission(state, sessionKey, "main");
      expect(admitQueuedMessageForSession(state, admission, item)).toBe(true);
    }
    const pauseSession = async () => {
      const session = { key: sessionKey, kind: "direct", sessionId: id, agentId: "main" };
      emitGatewayEvent("sessions.changed", {
        sessionKey,
        agentId: "main",
        session: { ...session, updatedAt: 2, snapshotAt: 2, providerReview: review },
      });
      await waitForSolid(() =>
        expect(pane.querySelector<HTMLTextAreaElement>(composerSelector)?.disabled).toBe(true),
      );
    };
    const buttons = (label: string) =>
      pane.element.querySelectorAll<HTMLButtonElement>(`.chat-queue [aria-label="${label}"]`);
    const editor = () => pane.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input");
    if (pause === "before Retry") {
      await pauseSession();
      await waitForSolid(() => expect(buttons("Retry queued message")).toHaveLength(1));
    }
    request.mockClear();
    if (pause === "offline") {
      context.gateway.snapshot.phase = "reconnecting";
      pane.applyGatewaySnapshot(context.gateway.snapshot);
      const item = await waitForSolid(() =>
        expectDefined(
          !state.connected ? pane.querySelector('[data-chat-queue-item="draft"]') : null,
          "visible offline draft",
        ),
      );
      item.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      item.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    } else {
      await waitForSolid(() => expect(buttons("Retry queued message").length).toBeGreaterThan(0));
      buttons("Retry queued message")[0]!.click();
    }
    const input = await waitForSolid(() => expectDefined(editor(), "draft editor"));
    expect(input.value).toBe(draft.text);
    if (pause === "while editing") {
      await pauseSession();
      expect(editor()).toBe(input);
    }
    if (pause === "while editing" && sendState === "held") {
      input.value = "   ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() => expect(buttons("Save draft")[0]?.disabled).toBe(true));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(editor()).toBe(input);
      expect(listStoredChatOutboxes(state)[0]?.queue[0]?.text).toBe(draft.text);
    }
    input.value = "/help deploy";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForSolid(() => expect(buttons("Save draft")[0]?.disabled).toBe(false));
    if (failedWrite) {
      const write = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
      buttons("Save draft")[0]!.click();
      await waitForSolid(() =>
        expect(pane.element.textContent).toContain("Couldn’t save your edit."),
      );
      expect(editor()?.value).toBe("/help deploy");
      expect(listStoredChatOutboxes(state)[0]?.queue[0]).toMatchObject({
        id: draft.id,
        text: draft.text,
      });
      write.mockRestore();
    }
    buttons("Save draft")[0]!.click();
    await waitForSolid(() => expect(editor()).toBeNull());
    expect(listStoredChatOutboxes(state)[0]?.queue).toMatchObject([
      { ...draft, text: "/help deploy", sendState: "held" },
      ordinary,
      { id: attempted.id, sendRunId: attempted.sendRunId, sendAttempts: 1 },
    ]);
    const methods = request.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("chat.send");
    expect(methods).not.toContain("chat.history");
  },
);

it("shows a peer edit conflict while provider review is active", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const id = "peer-draft";
  const fixture = mountedFixture(id, { agentId: "main" });
  const { context, sessionKey, emitGatewayEvent } = fixture;
  const request = vi.spyOn(expectDefined(context.gateway.snapshot.client, "client"), "request");
  const container = document.body.appendChild(createApplicationContextProvider(context));
  onTestFinished(() => container.remove());
  const first = fixture.mount(sessionKey);
  const second = fixture.mount(sessionKey);
  container.append(first.element, second.element);
  await Promise.all([first.updateComplete, second.updateComplete]);
  await vi.dynamicImportSettled();
  const state = first.state;
  const draft = {
    id: "draft",
    text: "Keep these totals",
    createdAt: 1,
    sessionKey,
    agentId: "main",
    routingSessionKey: sessionKey,
    sessionId: id,
    sendRunId: "delivery",
    expectedLeafEntryId: "start",
    sendAttempts: 0,
    sendState: "held",
    queueMode: "interrupt",
    offlineTarget: "captured",
    storageScope: outboxStorageScope(state, true),
  } as const;
  expect(
    admitQueuedMessageForSession(
      state,
      captureChatOutboxAdmission(state, sessionKey, "main"),
      draft,
    ),
  ).toBe(true);
  const session = { key: sessionKey, kind: "direct", sessionId: id, agentId: "main" };
  emitGatewayEvent("sessions.changed", {
    sessionKey,
    agentId: "main",
    session: { ...session, updatedAt: 2, snapshotAt: 2, providerReview: review },
  });
  const retry = (pane: typeof first) =>
    pane.element.querySelector<HTMLButtonElement>('[aria-label="Retry queued message"]');
  await waitForSolid(() => expect(retry(first)).not.toBeNull());
  await waitForSolid(() => expect(retry(second)).not.toBeNull());
  request.mockClear();
  retry(first)!.click();
  const editor = () => first.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input");
  const input = await waitForSolid(() => expectDefined(editor(), "draft editor"));
  retry(second)!.click();
  await waitForSolid(() =>
    expect(second.element.textContent).toContain(
      "A queued message is being edited in another pane.",
    ),
  );
  expect(editor()).toBe(input);
  input.value = "My correction";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(
    updateQueuedMessage(second.state, draft.id, (item) => ({ ...item, text: "New totals" })),
  ).not.toBeNull();
  first.querySelector<HTMLButtonElement>('[aria-label="Save draft"]')!.click();
  await waitForSolid(() =>
    expect(first.element.textContent).toContain("The queued message changed."),
  );
  expect(editor()?.value).toBe("My correction");
  expect(listStoredChatOutboxes(state)[0]?.queue[0]?.text).toBe("New totals");
  const methods = request.mock.calls.map(([method]) => method);
  expect(methods).not.toContain("chat.send");
  expect(methods).not.toContain("chat.history");
});

it("opens provider findings through the mounted pane's first rendered frame", async () => {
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
    const bootComposer = document.createElement("textarea");
    bootComposer.id = "openclaw-boot-composer";
    bootComposer.value = "Keep the pending draft";
    bootComposer.setAttribute("data-focused", "");
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    document.body.append(bootComposer);
    bootComposer.focus();
    bootComposer.setSelectionRange(5, 8, "backward");
    adoptBootComposer(true);
    onTestFinished(() => {
      retireBootComposer();
      document.documentElement.removeAttribute("data-openclaw-boot-chat");
      document.documentElement.removeAttribute("data-openclaw-warm-frame");
    });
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
