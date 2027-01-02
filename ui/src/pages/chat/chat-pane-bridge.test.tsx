/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../../src/gateway/control-ui-bootstrap-contract.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  adoptBootComposer,
  bootComposerElement,
  confirmBootComposer,
  retireBootComposer,
} from "../../app/boot-composer.ts";
import { prepareApplicationStartup } from "../../app/bootstrap-connection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { sessionProgressCardsForGateway } from "../../lib/session-progress-cards.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createMockBoardProvider } from "../../test-helpers/board-provider.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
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
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "./session-snapshot-projection.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";

function mountedFixture(
  id: string,
  row: Partial<Parameters<typeof createMountedPanes>[0][number]> = {},
  responses?: Parameters<typeof createMountedPanes>[3],
) {
  installTranscriptDomMocks();
  onTestFinished(resetTranscriptTestDom);
  const sessionKey = `agent:main:${id}`;
  const fixture = createMountedPanes(
    [{ key: sessionKey, kind: "direct", sessionId: id, updatedAt: 1, ...row }],
    "main",
    undefined,
    responses,
  );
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
it.each([false, true])(
  "holds DOM completion until the yielded pane mounts or retires (retire: %s)",
  async (retire) => {
    const bootComposer = document.createElement("textarea");
    bootComposer.id = "openclaw-boot-composer";
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    document.body.append(bootComposer);
    adoptBootComposer(prepareApplicationStartup());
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
  "admits the first pane within 100ms without exposing its snapshot before live confirmation (%s)",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const yielding = createDeferred();
    const yieldTask = vi.fn(() => yielding.promise);
    vi.stubGlobal("scheduler", { yield: yieldTask });
    onTestFinished(() => {
      yielding.resolve();
      vi.unstubAllGlobals();
    });
    const previousGatewayUrl = loadSettings().gatewayUrl;
    const previousBootstrap = document.documentElement.getAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
    );
    const gatewayUrl = window.location.origin.replace(/^http/, "ws");
    patchSettings({ gatewayUrl });
    document.documentElement.setAttribute(
      CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
      JSON.stringify({ basePath: "", preferences: { profileId: "account-a" } }),
    );
    onTestFinished(() => {
      patchSettings({ gatewayUrl: previousGatewayUrl });
      if (previousBootstrap === null) {
        document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE);
      } else {
        document.documentElement.setAttribute(
          CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
          previousBootstrap,
        );
      }
    });
    const bootComposer = document.createElement("textarea");
    bootComposer.id = "openclaw-boot-composer";
    Object.assign(bootComposer, { bootInput: true, value: "Keep the pending draft" });
    bootComposer.setAttribute("data-focused", "");
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    document.body.append(bootComposer);
    bootComposer.focus();
    bootComposer.setSelectionRange(5, 8, "backward");
    adoptBootComposer(prepareApplicationStartup());
    onTestFinished(() => {
      retireBootComposer();
      document.documentElement.removeAttribute("data-openclaw-boot-chat");
      document.documentElement.removeAttribute("data-openclaw-warm-frame");
    });
    const available = !outcome.startsWith("unavailable");
    const confirmed = createDeferred<unknown>();
    const liveRead = vi.fn(() => confirmed.promise);
    const confirmedSession: GatewaySessionRow = {
      key: "agent:main:snapshot-admission",
      agentId: "main",
      kind: "direct",
      sessionId: "snapshot-session",
      updatedAt: 2,
      ...(available ? { archived: true, parentSessionKey: "agent:main:parent" } : {}),
    };
    const confirmedParent: GatewaySessionRow = {
      key: "agent:main:parent",
      agentId: "main",
      kind: "direct",
      sessionId: "parent-session",
      label: "Confirmed parent",
      updatedAt: 2,
    };
    const fixture = mountedFixture(
      "snapshot-admission",
      { agentId: "main", sessionId: "snapshot-session" },
      {
        "chat.startup": liveRead,
        "chat.history": liveRead,
        "sessions.list": async () => {
          await confirmed.promise;
          return sessionsResult([confirmedSession, ...(available ? [confirmedParent] : [])], 2);
        },
        "sessions.describe": async (_method, params) => {
          await confirmed.promise;
          return {
            session:
              asOptionalRecord(params)?.key === "agent:main:parent"
                ? confirmedParent
                : confirmedSession,
          };
        },
      },
    );
    onTestFinished(() => confirmed.resolve(undefined));
    const details = outcome === "dashboard-link" ? createDeferred<never>() : undefined;
    using load = details
      ? vi.spyOn(desktop, "loadChatDetailsDesktopComposition").mockReturnValue(details.promise)
      : undefined;
    const gateway = fixture.context.gateway;
    gateway.connection.gatewayUrl = gatewayUrl;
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
    const undone = outcome === "unavailable-holding";
    if (undone) {
      Object.assign(bootComposer, { bootInput: true, value: "" });
    }
    inactive.container.remove();
    if (available) {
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
    } else {
      await vi.advanceTimersByTimeAsync(1);
      flush();
    }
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
    expect(view.pane.querySelector('[data-cached-session="false"]')).not.toBeNull();
    const assertSnapshotHidden = () => {
      expect(view.pane.textContent).not.toContain("Stored conversation");
      expect(view.pane.textContent).not.toContain("Stored parent");
      expect(view.pane.querySelector(".chat-pane__parent-session")).toBeNull();
      expect(view.pane.querySelector(".agent-chat__disabled-banner--replacement")).toBeNull();
    };
    assertSnapshotHidden();
    expect(view.pane.querySelector("textarea")).toBe(bootComposer);
    if (undone) {
      expect(bootComposer.value).toBe("");
      bootComposer.value = "Keep the pending draft";
      bootComposer.dispatchEvent(new InputEvent("input", { inputType: "historyRedo" }));
      bootComposer.setSelectionRange(5, 8, "backward");
    }
    expect(bootComposer.value).toBe("Keep the pending draft");
    expect(view.pane.querySelector(composerSelector)).toBeNull();
    expect(view.pane.querySelector(".chat-send-btn--send")).toBeNull();
    expect(view.pane.querySelectorAll("textarea")).toHaveLength(1);
    expect(liveRead).not.toHaveBeenCalled();
    expect(bootComposerElement()).toBe(bootComposer);
    if (!available) {
      read.resolve(undefined);
      await prepared;
    }
    if (outcome === "ready") {
      confirmBootComposer(undefined, gatewayUrl);
      fixture.pane.applyGatewaySnapshot({
        ...gateway.snapshot,
        phase: "connected",
        selfUser: undefined,
      });
      await waitForSolid(() => expect(view.pane.querySelector(composerSelector)).not.toBeNull());
      fixture.pane.applyGatewaySnapshot({
        ...gateway.snapshot,
        phase: "reconnecting",
        selfUser: undefined,
      });
      await view.pane.updateComplete;
      flush();
      expect(bootComposer.hidden).toBe(true);
      expect(view.pane.contains(bootComposer)).toBe(false);
      expect(view.pane.querySelector(composerSelector)).toMatchObject({
        value: "",
        disabled: false,
        hidden: false,
      });
    }
    fixture.pane.applyGatewaySnapshot({
      ...gateway.snapshot,
      phase: "connected",
      selfUser: { id: "account-a" },
    });
    await waitForSolid(() => expect(liveRead).toHaveBeenCalled());
    assertSnapshotHidden();
    const authenticatedComposer = await waitForSolid(() => {
      const current = expectDefined(
        view.pane.querySelector<HTMLTextAreaElement>(composerSelector),
        "authenticated composer",
      );
      expect(current.value).toBe("Keep the pending draft");
      return current;
    });
    await view.pane.updateComplete;
    expect(document.activeElement).toBe(authenticatedComposer);
    expect([
      authenticatedComposer.selectionStart,
      authenticatedComposer.selectionEnd,
      authenticatedComposer.selectionDirection,
    ]).toEqual([5, 8, "backward"]);
    confirmed.resolve({
      messages: [{ role: "assistant", content: "Confirmed conversation" }],
      sessionId: "snapshot-session",
      sessionInfo: confirmedSession,
    });
    await waitForSolid(() => expect(view.pane.textContent).toContain("Confirmed conversation"));
    expect(view.pane.textContent).not.toContain("Stored conversation");
    if (available) {
      await waitForSolid(() => {
        expect(view.pane.querySelector(".chat-pane__parent-session")?.textContent).toContain(
          "Confirmed parent",
        );
        expect(view.pane.querySelector(".agent-chat__disabled-banner--replacement")).not.toBeNull();
      });
      expect(view.pane.querySelector(".agent-chat__input")).toBeNull();
    } else {
      expect(view.pane.querySelector(composerSelector)).toBe(authenticatedComposer);
      expect(authenticatedComposer.value).toBe("Keep the pending draft");
      expect(document.activeElement).toBe(authenticatedComposer);
      authenticatedComposer.value = "Keep the pending draft and keep typing";
      authenticatedComposer.dispatchEvent(new Event("input", { bubbles: true }));
      await view.pane.updateComplete;
      expect(view.pane.querySelector(composerSelector)).toBe(authenticatedComposer);
      expect(authenticatedComposer.value).toBe("Keep the pending draft and keep typing");
      expect(authenticatedComposer.disabled).toBe(false);
    }
  },
);

it("joins pending storage when hello arrives before the literal pane has a cursor", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disk = createDeferred<unknown>();
  const delta = createDeferred<unknown>();
  const history = vi.fn((_method: string, _params: unknown) => delta.promise);
  const fixture = mountedFixture(
    "late-snapshot",
    {},
    { "chat.startup": history, "chat.history": history },
  );
  const { sessionKey, context } = fixture;
  const { gateway } = context;
  gateway.connection.gatewayUrl = loadSettings().gatewayUrl;
  const client = expectDefined(gateway.snapshot.client, "connecting client");
  const scope = client.recoveryScope;
  Object.assign(context, { readWarmScope: () => scope });
  Object.assign(gateway.snapshot, { phase: "connecting", hello: null });
  using ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
  using identity = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("");
  using read = vi
    .spyOn(snapshotDatabase, "readStoredChatSnapshotRecord")
    .mockReturnValue(disk.promise);
  onTestFinished(() => {
    disk.resolve(null);
    delta.resolve(null);
    discardPrewarmedChatSnapshot();
    vi.useRealTimers();
  });
  const key = resolveChatSnapshotKey(
    { settings: gateway.connection, client: { offlineRecoveryScope: scope } },
    { sessionKey },
  );
  const pending = prewarmChatSnapshot(key);
  const { pane } = fixture.render({
    active: true,
    ownsRouteComposer: true,
    sessionSnapshotStore: new SessionSnapshotStore(),
  });
  flush();
  await vi.advanceTimersByTimeAsync(10);
  const hello = gatewayHelloForMethods(["chat.startup", "chat.history"]);
  Object.assign(expectDefined(hello.auth, "live auth"), { recoveryScope: scope });
  identity.mockRestore();
  using offline = vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue(scope);
  fixture.pane.applyGatewaySnapshot({
    ...gateway.snapshot,
    phase: "connected",
    hello,
    selfUser: { id: "account-a" },
  });
  await vi.advanceTimersByTimeAsync(20);
  flush();
  expect(history).not.toHaveBeenCalled();
  const sessionId = "late-snapshot";
  const progressCard = { sessionKey, markdown: "Review the saved plan", revision: 1, updatedAt: 1 };
  const progress = () => sessionProgressCardsForGateway(gateway).get({ sessionKey });
  disk.resolve({
    projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
    savedAt: 1,
    sessionKey: key,
    sessionId,
    snapshot: {
      sessionId,
      deltaCursor: "admitted-cursor",
      messages: [{ role: "assistant", content: "Stored conversation" }],
      pagination: { hasMore: false, completeSnapshot: true },
      progressCard,
    },
  });
  await pending;
  await vi.advanceTimersByTimeAsync(0);
  await waitForSolid(() => expect(history).toHaveBeenCalledOnce());
  expect(offline).toHaveBeenCalled();
  expect(history.mock.calls[0]?.[1]).toMatchObject({ sessionKey, cursor: "admitted-cursor" });
  expect(pane.textContent).not.toContain("Stored conversation");
  expect(progress()).toBeUndefined();
  ready.mockRestore();
  fixture.pane.applyGatewaySnapshot({ ...gateway.snapshot });
  delta.resolve({
    kind: "delta",
    messages: [],
    deltaCursor: "accepted-cursor",
    sessionInfo: { key: sessionKey, kind: "direct", sessionId, updatedAt: 2 },
  });
  await waitForSolid(() => expect(pane.textContent).toContain("Stored conversation"));
  expect(progress()).toEqual(progressCard);
  expect(read).toHaveBeenCalledExactlyOnceWith(key);
  expect(history).toHaveBeenCalledOnce();
});
