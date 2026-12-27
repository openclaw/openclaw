/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-page-retained.test/"} */

import { expectDefined } from "@openclaw/normalization-core";
import { createRouter } from "@openclaw/uirouter";
import { describe, expect, it, onTestFinished as registerTestCleanup, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";

// mock-isolation: Retention fixtures own pane bindings and DOM custody; real tag registration would start domain lifecycles.
vi.mock("./chat-pane.tsx", async () => {
  const { mockChatPagePane } = await import("./chat-page-pane.test-support.ts");
  return { ChatPaneView: mockChatPagePane };
});
vi.mock("../../app/native-gateways.runtime.ts", () => ({
  nativeGatewaysCapability: () => null,
}));

import type { GatewayHelloOk } from "../../api/gateway.ts";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { UI_COMMAND_EVENT, type UiCommandDetail } from "../../components/panel-toggle-contract.ts";
import { SESSION_DRAG_MIME } from "../../lib/sessions/drag.ts";
import {
  runSessionNavigationIntent,
  SESSION_NAVIGATION_INTENT_EVENT,
} from "../../lib/sessions/navigation-handoff.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { createFrameClock } from "../../test-helpers/animation-frame-clock.ts";
import { createChatPageFixture, useChatPageFixture } from "./chat-page-lifecycle.test-support.ts";
import {
  ChatPageRetainedSessions,
  QUEUED_EDIT_RETENTION_CHANGE_EVENT,
} from "./chat-page-retained-sessions.ts";
import { settleChatPage, setNavigationContext, showSession } from "./chat-page.test-support.ts";
import { type ChatPaneElement, registerChatPane } from "./chat-pane-elements.ts";
import type { ChatPaneProps } from "./chat-pane-inputs.ts";
import { routeDraft } from "./route-draft.ts";
import type { SessionChatRouteData } from "./route-loader.ts";
import { openSplitPane } from "./side-chat-split.ts";

type RenderedPane = ChatPaneElement & ChatPaneProps;

const paneTag = "openclaw-chat-pane";
const paneIn = (page: HTMLElementTagNameMap["openclaw-chat-page"]) =>
  expectDefined(page.querySelector<RenderedPane>(paneTag), paneTag);
function command(detail: UiCommandDetail) {
  const event = new CustomEvent(UI_COMMAND_EVENT, { detail, cancelable: true });
  window.dispatchEvent(event);
  return event;
}
function showThread(pane: HTMLElement, state: Record<string, unknown>) {
  const thread = document.createElement("div");
  thread.className = "chat-thread";
  pane.append(thread);
  Object.assign(pane, state);
}

function stubFrames() {
  const framesClock = createFrameClock();
  const frames = framesClock.frames;

  vi.spyOn(window, "requestAnimationFrame").mockImplementation(framesClock.request);
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => {
    framesClock.cancel(frame);
  });
  return frames;
}
function composer(pane: HTMLElement) {
  const combobox = Object.assign(document.createElement("div"), {
    className: "agent-chat__composer-combobox",
  });
  const textarea = document.createElement("textarea");
  combobox.append(textarea);
  pane.append(combobox);
  Object.defineProperty(pane, "composerElement", { configurable: true, value: textarea });
  return textarea;
}
function unknownLayout(key: string) {
  return {
    activePaneId: "known",
    columnWeights: [0.5, 0.5],
    columns: [
      { id: "c1", paneWeights: [1], panes: [{ id: "unknown", sessionKey: "global" }] },
      { id: "c2", paneWeights: [1], panes: [{ id: "known", sessionKey: key }] },
    ],
  };
}
function expectPresentation(
  pane: RenderedPane | undefined,
  expected: {
    presented?: boolean;
    inert?: boolean;
    visible?: boolean;
    active?: boolean;
    hidden?: string;
  },
) {
  expect({
    presented: pane?.presented,
    inert: pane?.hasAttribute("inert"),
    visible: pane?.classList.contains("chat-pane-cache__pane--visible"),
    active: pane?.active,
    hidden: pane?.getAttribute("aria-hidden"),
  }).toMatchObject(expected);
}

async function mountRetainedPage(sessionKey: string, ...warmSessionKeys: string[]) {
  const { page, navigation, mount } = createChatPageFixture(sessionKey);
  await mount();
  for (const key of warmSessionKeys) {
    await showSession(page, key);
  }
  const panes = () => [...page.querySelectorAll<RenderedPane>("openclaw-chat-pane")];
  const paneFor = (key: string) => panes().find((pane) => pane.sessionKey === key);
  return { navigation, page, paneFor, panes };
}

function navigationIntent(
  sessionKey: string,
  face: "chat" | "dashboard" = "chat",
  commit = () => true,
) {
  return new CustomEvent(SESSION_NAVIGATION_INTENT_EVENT, {
    cancelable: true,
    detail: { commit, face, sessionKey },
  });
}

describe("chat page retained sessions", () => {
  useChatPageFixture();

  it("keeps case-distinct Matrix DM panes separate across same-pane navigation", async () => {
    const selected = "agent:main:matrix:direct:@alice:example.org:thread:$Ab";
    const distinct = "agent:main:matrix:direct:@alice:example.org:thread:$ab";
    const { page, paneFor, navigation } = await mountRetainedPage(selected);
    const original = expectDefined(paneFor(selected), "selected Matrix DM pane");
    navigation.navigate.mockClear();

    expect(original.onPaneSessionChange?.(original.paneId, distinct)).toBe(true);
    expect(navigation.navigate).toHaveBeenCalledOnce();
    await showSession(page, distinct);
    const replacement = expectDefined(paneFor(distinct), "distinct Matrix DM pane");
    expect(replacement).not.toBe(original);
    expectPresentation(original, { visible: false, presented: false, active: false, inert: true });
    expectPresentation(replacement, { visible: true, presented: true, active: true, inert: false });

    await showSession(page, selected);
    expect(paneFor(selected)).toBe(original);
    expectPresentation(original, { visible: true, presented: true, active: true, inert: false });
    expectPresentation(replacement, {
      visible: false,
      presented: false,
      active: false,
      inert: true,
    });
  });

  it("allocates a provisional slot for a case-distinct Matrix DM thread", () => {
    const selected = "agent:main:main:thread:$Ab";
    const distinct = "agent:main:main:thread:$ab";
    const pane = { id: "p1", sessionKey: selected };
    const retention = new ChatPageRetainedSessions(document.createElement("div"), {
      context: () => undefined,
      presented: () => true,
      routeHref: () => window.location.href,
      layout: () => ({ activePaneId: "p1", columns: [], columnWeights: [] }),
      narrow: () => false,
      selectReplacement: () => {},
      adoptNavigation: () => {},
      warmSnapshot: () => undefined,
    });
    retention.retain([pane]);
    expect(retention.retainProvisional([{ ...pane, sessionKey: distinct }]).get("p1")).toEqual([
      selected,
      distinct,
      undefined,
    ]);
  });

  it("keeps inactive native conversations visible and synchronizes routes selected while hidden", async ({
    onTestFinished,
  }) => {
    const previousHref = window.location.href;
    const previousState: unknown = window.history.state;
    onTestFinished(() => window.history.replaceState(previousState, "", previousHref));
    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", {
      platform: "macos",
      formFactor: "desktop",
      surface: "conversation",
    });
    const page = document.createElement("openclaw-chat-page");
    const navigation = setNavigationContext(page);
    const presentation = { visible: true, active: false };
    let notify = () => {};
    Object.assign(navigation.context, {
      nativeConversation: {
        presentation,
        subscribe(listener: () => void) {
          notify = listener;
          return () => {};
        },
      },
    });
    page.data = { sessionKey: "agent:main:main", agentId: "main" };
    window.history.replaceState({}, "", "/chat/main");
    document.body.append(page);
    await settleChatPage(page);
    expect(page.querySelector<RenderedPane>("openclaw-chat-pane")?.presented).toBe(true);
    presentation.visible = false;
    notify();
    await settleChatPage(page);
    window.history.replaceState({}, "", "/chat/research/next");
    page.data = { sessionKey: "agent:research:next", agentId: "research" };
    await settleChatPage(page);
    presentation.visible = true;
    notify();
    await settleChatPage(page);
    expect(navigation.setAgent).toHaveBeenLastCalledWith("research", { background: true });
    const pane = page.querySelector<RenderedPane>(".chat-pane-cache__pane--visible");
    expect(pane?.presented).toBe(true);
    expect(pane?.onPaneSessionChange?.("p1", "agent:research:forked")).toBe(true);
    expect(navigation.navigate).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ pathname: "/chat/research/forked" }),
    );
  });

  it("keeps route ownership on the selected split pane while dock input is active", async () => {
    const workSessionKey = "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef";
    const page = document.createElement("openclaw-chat-page");
    const { context } = setNavigationContext(page);
    page.data = { sessionKey: workSessionKey, agentId: "main" };
    document.body.append(page);
    await settleChatPage(page);
    chatInputOwnerForContext(context).claim("dock");
    const otherSession = "agent:research:review";
    command({
      command: { kind: "split", direction: "right", sessionKey: otherSession },
      sessionKey: workSessionKey,
    });
    await settleChatPage(page);
    expect(context.gateway.setSessionKey).toHaveBeenLastCalledWith(otherSession);
    expect(context.agentSelection.set).toHaveBeenLastCalledWith("research", { background: true });
    page
      .querySelector<HTMLElement>(".chat-split-view__cell")
      ?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await settleChatPage(page);

    expect(context.gateway.setSessionKey).toHaveBeenLastCalledWith(workSessionKey);
    expect(loadSettings()).toMatchObject({
      sessionKey: workSessionKey,
      lastActiveSessionKey: workSessionKey,
    });
    expect(context.agentSelection.set).toHaveBeenLastCalledWith("main", { background: true });
    expect(chatInputOwnerForContext(context).current).toBe("dock");
  });

  it.each([
    { routeKey: "main", canonicalKey: "agent:main:main", scope: "per-sender" },
    { routeKey: "agent:main:main", canonicalKey: "global", scope: "global" },
  ] as const)(
    "keeps a route draft while binding $scope Home defaults",
    async ({ routeKey, canonicalKey, scope }) => {
      const previousHref = window.location.href;
      registerTestCleanup(() => window.history.replaceState({}, "", previousHref));
      window.history.replaceState({}, "", "/chat/main?draft=What+can+you+do%3F");
      const { page, navigation } = await mountRetainedPage(routeKey);
      const { context, navigate, replace } = navigation;
      context.agents.state.agentsList = {
        defaultId: "main",
        mainKey: "main",
        scope,
        agents: [{ id: "main" }],
      };
      context.gateway.snapshot.hello = {
        snapshot: {
          sessionDefaults: {
            defaultAgentId: "main",
            mainKey: "main",
            mainSessionKey: canonicalKey,
          },
        },
      } as GatewayHelloOk;
      const pane = paneIn(page);
      const deliveredDraft = vi.fn();
      Object.defineProperty(pane, "draft", { configurable: true, set: deliveredDraft });
      page.data = { sessionKey: routeKey, draft: "What can you do?" };

      pane.onPaneSessionChange?.(pane.paneId, canonicalKey, { replace: true });

      expect(navigate).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(context.gateway.setSessionKey).toHaveBeenLastCalledWith(canonicalKey);
      expect(loadSettings().sessionKey).toBe(canonicalKey);
      expect(page.data.draft).toBe("What can you do?");
      await settleChatPage(page);
      expect(deliveredDraft).toHaveBeenCalledWith("What can you do?");
    },
  );

  it("keeps edited panes mounted through overflow and prunes released custody without moving survivors", async () => {
    const { page, paneFor, panes } = await mountRetainedPage("agent:main:a");
    const paneA = expectDefined(paneFor("agent:main:a"), "first edited pane");
    paneA.hasQueuedMessageEdit = true;
    await showSession(page, "agent:main:b");
    const paneB = expectDefined(paneFor("agent:main:b"), "second edited pane");
    paneB.hasQueuedMessageEdit = true;
    await showSession(page, "agent:main:c");
    const paneC = expectDefined(paneFor("agent:main:c"), "third edited pane");
    paneC.hasQueuedMessageEdit = true;
    await showSession(page, "agent:main:d");
    expect(panes()).toHaveLength(4);
    await showSession(page, "agent:main:e");
    const paneE = paneFor("agent:main:e");
    expect(paneFor("agent:main:d")).toBeUndefined();
    expect(panes()).toHaveLength(4);
    expect(paneFor("agent:main:a")).toBe(paneA);
    expect(paneFor("agent:main:b")).toBe(paneB);
    expect(paneFor("agent:main:c")).toBe(paneC);

    paneB.hasQueuedMessageEdit = false;
    paneB.dispatchEvent(new Event(QUEUED_EDIT_RETENTION_CHANGE_EVENT, { bubbles: true }));
    await settleChatPage(page);
    expect(panes()).toHaveLength(3);
    expect(paneB.isConnected).toBe(false);
    expect(paneFor("agent:main:a")).toBe(paneA);
    expect(paneFor("agent:main:c")).toBe(paneC);
    expect(paneFor("agent:main:e")).toBe(paneE);

    paneA.hasQueuedMessageEdit = false;
    paneC.hasQueuedMessageEdit = false;
    await showSession(page, "agent:main:f");
    await showSession(page, "agent:main:g");
    expect(panes()).toHaveLength(3);
    expect(paneFor("agent:main:a")).toBeUndefined();
    expect(paneFor("agent:main:c")).toBeUndefined();
    expect(paneFor("agent:main:e")).toBe(paneE);
  });

  it.each(["page", "pane"] as const)(
    "rejects navigation and face changes from a hidden %s",
    async (hidden) => {
      const { page, paneFor, navigation } = await mountRetainedPage("agent:main:a", "agent:main:b");
      const paneB = paneFor(hidden === "page" ? "agent:main:b" : "agent:main:a");
      if (hidden === "page") {
        page.presented = false;
        await settleChatPage(page);
      }
      navigation.navigate.mockClear();
      navigation.patch.mockClear();
      navigation.context.gateway.setSessionKey = vi.fn();
      expect(paneB?.isConnected).toBe(true);
      expect(paneB?.active).toBe(false);
      expectPresentation(paneB, { presented: false, inert: true });

      if (hidden === "page") {
        const intent = navigationIntent("agent:main:a");
        window.dispatchEvent(intent);
        expect(intent.defaultPrevented).toBe(false);
        const uiCommand = new CustomEvent(UI_COMMAND_EVENT, {
          cancelable: true,
          detail: { command: { kind: "navigate", sessionKey: "agent:main:a" } },
        });
        window.dispatchEvent(uiCommand);
        expect(uiCommand.defaultPrevented).toBe(false);
      }
      expect(paneB?.onPaneSessionChange?.(paneB.paneId, "agent:main:stale-result")).toBe(false);
      paneB?.onFaceChange?.(paneB.paneId, paneB.sessionKey, "dashboard");
      expect(navigation.navigate).not.toHaveBeenCalled();
      expect(navigation.patch).not.toHaveBeenCalled();
      expect(navigation.context.gateway.setSessionKey).not.toHaveBeenCalled();

      expect(page.data.sessionKey).toBe("agent:main:b");
      if (hidden === "pane") {
        page.remove();
        expect(navigation.chatAttachmentHandoff.clearPane).not.toHaveBeenCalled();
        return;
      }
      page.presented = true;
      await settleChatPage(page);
      expect(paneFor("agent:main:b")).toBe(paneB);
      expect(paneB?.active).toBe(true);
      expectPresentation(paneB, { presented: true, inert: false });
    },
  );

  it.each([
    { retainedSessionKey: "main", routeSessionKey: "agent:main:main" },
    { retainedSessionKey: "agent:main:main", routeSessionKey: "main" },
  ])(
    "delivers a one-shot route draft and composer focus across the $retainedSessionKey alias",
    async ({ retainedSessionKey, routeSessionKey }) => {
      const { navigation, page, paneFor } = await mountRetainedPage(retainedSessionKey);
      const pane = expectDefined(paneFor(retainedSessionKey), "retained main chat pane");
      const draft = vi.fn<(value: string | undefined) => void>();
      const focus = vi.fn<(value: boolean) => void>();
      Object.defineProperty(pane, "draft", { configurable: true, set: draft });
      Object.defineProperty(pane, "focusComposer", { configurable: true, set: focus });

      page.data = {
        sessionKey: routeSessionKey,
        draft: "What can you do?",
        focusComposer: true,
      };
      await settleChatPage(page);
      await Promise.resolve();
      await settleChatPage(page);

      expect(paneFor(retainedSessionKey)).toBe(pane);
      expect(
        draft.mock.calls.map(([value]) => value).filter((value) => value !== undefined),
      ).toEqual(["What can you do?"]);
      expect(focus).toHaveBeenCalledWith(true);
      expect(navigation.replace).toHaveBeenCalledOnce();

      page.data = { sessionKey: routeSessionKey };
      await settleChatPage(page);
    },
  );

  it.each([
    ["agent:main:main", "main", true],
    ["agent:main:main", "", false],
    ["agent:main:main", "global", false],
    ["agent:main:main", "agent:research:main", false],
    [
      "agent:ops:matrix:channel:!Room:Example.Org",
      "agent:ops:matrix:channel:!room:example.org",
      false,
    ],
    ["agent:ops:signal:group:AbC123=", "agent:ops:signal:group:abc123=", false],
  ] as const)(
    "rejects misdirected or consumed route drafts (%s -> %s)",
    (routeSessionKey, paneSessionKey, consumed) => {
      const data = { sessionKey: routeSessionKey, draft: "private draft" };
      expect(routeDraft(data, consumed ? data : null, paneSessionKey)).toBeUndefined();
    },
  );

  it.each(["persistent focus", "transient focus", "pointer intent"] as const)(
    "hands route-owned focus to the final page across pane replacement (%s)",
    async (intent) => {
      const sourcePage = document.createElement("openclaw-chat-page");
      setNavigationContext(sourcePage);
      sourcePage.data = {
        sessionKey: "main",
        draft: "What can you do?",
        focusComposer: true,
      };
      const { page, mount } = createChatPageFixture("main");

      vi.useFakeTimers();
      try {
        document.body.append(sourcePage);
        await settleChatPage(sourcePage);
        await Promise.resolve();

        await mount();
        const pane = paneIn(page);
        expect(pane.focusComposer).toBe(true);

        const textarea = composer(pane);
        vi.advanceTimersByTime(250);
        expect(document.activeElement).toBe(textarea);

        const replacementPane = document.createElement("openclaw-chat-pane") as RenderedPane;
        replacementPane.active = true;
        replacementPane.sessionKey = "main";
        const replacementTextarea = composer(replacementPane);
        registerTestCleanup(registerChatPane(replacementPane));
        pane.replaceWith(replacementPane);

        vi.advanceTimersByTime(250);
        expect(document.activeElement).toBe(replacementTextarea);

        const userTarget = document.createElement("button");
        document.body.append(userTarget);
        if (intent === "pointer intent") {
          replacementTextarea.blur();
          userTarget.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        } else {
          userTarget.focus();
          expect(document.activeElement).toBe(userTarget);
          if (intent === "transient focus") {
            userTarget.blur();
          }
        }
        vi.advanceTimersByTime(250);
        expect(document.activeElement).toBe(
          intent === "persistent focus" ? userTarget : document.body,
        );
      } finally {
        sourcePage.remove();
        page.remove();
        vi.useRealTimers();
      }
    },
  );

  it("rejects a pane callback while a newer browser route is loading", async () => {
    const { navigation, page } = await mountRetainedPage("main");
    const pane = page.querySelector<RenderedPane>("openclaw-chat-pane");
    const previousHref = window.location.href;

    try {
      history.pushState(null, "", "/chat/main?catalog=pi&host=node&thread=next");

      expect(pane?.onPaneSessionChange?.("p1", "agent:main:main", { replace: true })).toBe(false);
      expect(navigation.replace).not.toHaveBeenCalled();
    } finally {
      history.replaceState(null, "", previousHref);
    }
  });

  it.each([
    { sourceFace: "chat", targetFace: "chat" },
    { sourceFace: "chat", targetFace: "dashboard" },
    { sourceFace: "dashboard", targetFace: "chat" },
  ] as const)(
    "presents a retained $targetFace from $sourceFace before route data resolves",
    async ({ sourceFace, targetFace }) => {
      const { page, paneFor, panes } = await mountRetainedPage(
        "agent:main:a",
        "agent:main:b",
        "agent:main:a",
      );
      const paneA = paneFor("agent:main:a");
      const paneB = paneFor("agent:main:b");
      page.data = { sessionKey: "agent:main:b", face: targetFace, dashboardExpanded: true };
      await settleChatPage(page);
      page.data = { sessionKey: "agent:main:a", face: sourceFace };
      await settleChatPage(page);
      expect(paneB?.routeFace).toBe(targetFace);
      expect(paneB?.dashboardExpanded).toBe(true);
      expect(paneFor("agent:main:b")).toBe(paneB);

      const intent = navigationIntent("agent:main:b", targetFace);
      window.dispatchEvent(intent);

      expect(intent.defaultPrevented).toBe(true);
      expect(page.data.sessionKey).toBe("agent:main:a");
      expectPresentation(paneA, { visible: false, presented: true, inert: true, hidden: "false" });
      expectPresentation(paneB, { visible: true, presented: false, inert: true, hidden: "true" });
      expect(paneA?.active).toBe(true);
      expect(paneB?.active).toBe(false);

      window.dispatchEvent(navigationIntent("agent:main:a", sourceFace));
      expectPresentation(paneA, { visible: true, presented: true, inert: false });
      expectPresentation(paneB, { visible: false, presented: false, inert: true });

      window.dispatchEvent(navigationIntent("agent:main:b", targetFace));
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(paneA?.presented).toBe(true);
      expect(paneB?.presented).toBe(false);

      window.dispatchEvent(navigationIntent("agent:main:b", targetFace));
      page.data = { sessionKey: "agent:main:b", face: targetFace };
      await settleChatPage(page);
      await settleChatPage(page);
      expect(panes().find((pane) => pane.sessionKey === "agent:main:b")).toBe(paneB);
      expect(paneA?.active).toBe(false);
      expectPresentation(paneA, { presented: false, inert: true });
      expect(paneB?.active).toBe(true);
      expectPresentation(paneB, { presented: true, inert: false });
      expect(paneB?.routeFace).toBe(targetFace);
      expect(paneB?.dashboardExpanded).toBe(false);
    },
  );

  it("reuses a deleted middle position without replacing survivors or changing eviction recency", async () => {
    const { navigation, page, paneFor, panes } = await mountRetainedPage(
      "agent:main:a",
      "agent:main:b",
      "agent:main:c",
    );
    const paneA = paneFor("agent:main:a");
    const paneB = paneFor("agent:main:b");
    const paneC = paneFor("agent:main:c");

    navigation.navigate.mockClear();
    paneB?.onSessionDeleted?.("p1", "agent:main:b", "agent:main:main");
    await settleChatPage(page);
    expect(panes().some((pane) => pane.sessionKey === "agent:main:b")).toBe(false);
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(page.data.sessionKey).toBe("agent:main:c");
    await showSession(page, "agent:main:d");

    expect(paneB?.isConnected).toBe(false);
    expect(paneFor("agent:main:a")).toBe(paneA);
    expect(paneFor("agent:main:c")).toBe(paneC);
    expect(
      panes()
        .map((pane) => pane.sessionKey)
        .toSorted(),
    ).toEqual(["agent:main:a", "agent:main:c", "agent:main:d"]);

    await showSession(page, "agent:main:a");
    await showSession(page, "agent:main:e");

    expect(paneFor("agent:main:a")).toBe(paneA);
    expect(paneC?.isConnected).toBe(false);
    expect(
      panes()
        .map((pane) => pane.sessionKey)
        .toSorted(),
    ).toEqual(["agent:main:a", "agent:main:d", "agent:main:e"]);
  });

  it("drops a snapshot-held open once newer navigation or a history step takes over", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const reads = new Map<string, () => void>();
    const retention = new ChatPageRetainedSessions(host, {
      context: () => undefined,
      presented: () => true,
      routeHref: () => window.location.href,
      layout: () => ({
        activePaneId: "p1",
        columnWeights: [1],
        columns: [
          { id: "c1", paneWeights: [1], panes: [{ id: "p1", sessionKey: "agent:main:a" }] },
        ],
      }),
      narrow: () => false,
      selectReplacement: () => {},
      adoptNavigation: () => {},
      warmSnapshot: (key) => {
        const read = createDeferred();
        reads.set(key, read.resolve);
        return read.promise;
      },
    });
    retention.connect();
    try {
      const commitB = vi.fn(() => true);
      const commitC = vi.fn(() => true);
      const commitD = vi.fn(() => true);
      window.dispatchEvent(navigationIntent("agent:main:b", "chat", commitB));
      window.dispatchEvent(navigationIntent("agent:main:c", "chat", commitC));
      reads.get("agent:main:b")?.();
      reads.get("agent:main:c")?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(commitB).not.toHaveBeenCalled();
      expect(commitC).toHaveBeenCalledOnce();

      window.dispatchEvent(navigationIntent("agent:main:d", "chat", commitD));
      window.dispatchEvent(new PopStateEvent("popstate"));
      reads.get("agent:main:d")?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(commitD).not.toHaveBeenCalled();
    } finally {
      retention.disconnect();
      host.remove();
    }
  });

  it("rolls a retained preview back when authoritative navigation never commits", async () => {
    vi.useFakeTimers();
    try {
      const { paneFor } = await mountRetainedPage("agent:main:a", "agent:main:b", "agent:main:a");
      const paneA = paneFor("agent:main:a");
      const paneB = paneFor("agent:main:b");

      window.dispatchEvent(navigationIntent("agent:main:b"));
      expectPresentation(paneA, { presented: true, inert: true });
      expectPresentation(paneB, { presented: false, inert: true });
      vi.advanceTimersByTime(5_000);

      expectPresentation(paneA, { presented: true, inert: false });
      expectPresentation(paneB, { presented: false, inert: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits a retained session intent while another route is still loading", async () => {
    const originalHref = window.location.href;
    const { page, paneFor } = await mountRetainedPage(
      "agent:main:a",
      "agent:main:b",
      "agent:main:a",
    );
    const paneB = expectDefined(paneFor("agent:main:b"), "retained navigation target");
    const commit = vi.fn(() => true);
    try {
      window.history.pushState(null, "", "/sessions");
      expect(page.presented).toBe(true);
      runSessionNavigationIntent(paneB, {
        commit,
        face: "chat",
        sessionKey: "agent:main:b",
      });

      expect(commit).toHaveBeenCalledOnce();
      expect(paneB.hasAttribute("inert")).toBe(true);
      expect(paneFor("agent:main:a")?.hasAttribute("inert")).toBe(false);
      page.presented = false;
      await settleChatPage(page);
      expect(commit).toHaveBeenCalledOnce();
    } finally {
      window.history.replaceState(null, "", originalHref);
    }
  });

  it("retires a retained preview when newer navigation supersedes its pending route", async () => {
    const originalHref = window.location.href;
    const frames = stubFrames();
    const { page, paneFor } = await mountRetainedPage(
      "agent:main:a",
      "agent:main:b",
      "agent:main:a",
    );
    const paneA = expectDefined(paneFor("agent:main:a"), "selected conversation");
    const paneB = expectDefined(paneFor("agent:main:b"), "retained conversation");
    const returnToA = vi.fn(() => true);
    try {
      runSessionNavigationIntent(paneA, {
        face: "chat",
        sessionKey: paneB.sessionKey,
        commit: () => {
          history.pushState(null, "", "/chat/pending-b");
          return true;
        },
      });
      frames.get(1)?.(0);
      frames.get(2)?.(16);
      expect(paneB.classList.contains("chat-pane-cache__pane--visible")).toBe(true);
      expect(page.data.sessionKey).toBe(paneA.sessionKey);

      runSessionNavigationIntent(paneA, {
        commit: returnToA,
        face: "chat",
        sessionKey: paneA.sessionKey,
      });

      expect(returnToA).toHaveBeenCalledOnce();
      expectPresentation(paneA, { visible: true, inert: false });
      expectPresentation(paneB, { visible: false, inert: true });
    } finally {
      page.remove();
      history.replaceState(null, "", originalHref);
      vi.restoreAllMocks();
    }
  });

  it("cannot commit a retained navigation after supersession or page disposal", async () => {
    const frames = stubFrames();
    const { page } = await mountRetainedPage(
      "agent:main:a",
      "agent:main:b",
      "agent:main:c",
      "agent:main:a",
    );
    const commitB = vi.fn(() => true);
    const commitC = vi.fn(() => true);

    window.dispatchEvent(navigationIntent("agent:main:b", "chat", commitB));
    frames.get(1)?.(0);
    const staleSecondFrame = frames.get(2);
    window.dispatchEvent(navigationIntent("agent:main:c", "chat", commitC));
    staleSecondFrame?.(16);
    frames.get(3)?.(16);
    const disposedSecondFrame = frames.get(4);

    expect(commitB).not.toHaveBeenCalled();
    page.remove();
    disposedSecondFrame?.(32);
    expect(commitC).not.toHaveBeenCalled();
  });
  it("does not activate a late Side chat after another pane was selected", async () => {
    const { page, mount } = createChatPageFixture("agent:main:parent");
    await mount();
    const parent = paneIn(page);
    command({
      command: { kind: "split", direction: "right", sessionKey: "agent:main:sibling" },
      sessionKey: "agent:main:parent",
      agentId: "main",
    });
    await settleChatPage(page);
    const selected = loadSettings().chatSplitLayout;
    expect(selected?.columns).toHaveLength(2);
    expect(parent.active).toBe(false);
    expect(parent.presented).toBe(true);
    expect(
      parent.onPaneSessionChange?.(parent.paneId, "agent:main:late", {
        splitRight: openSplitPane(""),
      }),
    ).toBe(false);
    expect(loadSettings().chatSplitLayout).toEqual(selected);
  });
  it.each([
    { entry: "button", scope: "global" },
    { entry: "command", scope: "global" },
    { entry: "edge-drop", scope: "global" },
    { entry: "side-chat", scope: "global" },
    { entry: "button", scope: "per-sender" },
    { entry: "command", scope: "per-sender" },
    { entry: "edge-drop", scope: "per-sender" },
  ] as const)(
    "preserves captured global ownership when creating a split via $entry ($scope)",
    async ({ entry, scope }) => {
      const workSessionKey = "agent:main:work";
      const page = document.createElement("openclaw-chat-page");
      const { context } = setNavigationContext(page);
      context.agents.state.agentsList = {
        defaultId: "main",
        mainKey: "main",
        scope,
        agents: [{ id: "main" }, { id: "research" }],
      };
      page.data = { sessionKey: "global", agentId: "research" };
      document.body.append(page);
      await settleChatPage(page);
      if (entry === "button") {
        paneIn(page).viewport?.onOpenSplitView?.();
      } else if (entry === "side-chat") {
        const pane = paneIn(page);
        expect(
          pane.onPaneSessionChange?.(pane.paneId, workSessionKey, {
            splitRight: openSplitPane(""),
          }),
        ).toBe(true);
      } else if (entry === "command") {
        command({
          command: { kind: "split", direction: "right", sessionKey: workSessionKey },
          sessionKey: "global",
          agentId: "research",
        });
      } else {
        const pane = paneIn(page);
        vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
        const drop = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperties(drop, {
          clientX: { value: 99 },
          clientY: { value: 50 },
          dataTransfer: {
            value: {
              types: [SESSION_DRAG_MIME],
              getData: (mime: string) => (mime === SESSION_DRAG_MIME ? workSessionKey : ""),
            },
          },
        });
        pane.dispatchEvent(drop);
        expect(drop.defaultPrevented).toBe(true);
      }
      await settleChatPage(page);
      expect(
        loadSettings().chatSplitLayout?.columns.map((column) => column.panes[0]?.sessionKey),
      ).toEqual([
        scope === "global" ? "agent:research:main" : "global",
        entry === "button"
          ? scope === "global"
            ? "agent:research:main"
            : "global"
          : workSessionKey,
      ]);
      expect(page.querySelector("[data-unbound-pane-id]")).toBeNull();
    },
  );
  it.each(["canonical replacement", "explicit command"] as const)(
    "distinguishes an %s from implicit pane recovery",
    async (reason) => {
      const key = "agent:main:12345678-90ab-cdef-1234-567890abcdef";
      const route = (title: string) =>
        sessionNavigationTarget({
          fallbackAgentId: "main",
          face: "chat",
          sessionKey: key,
          row: { key, displayName: title },
        }).href;
      window.history.replaceState({}, "", route("Old title"));
      const { page, mount } = createChatPageFixture(key);
      patchSettings({
        chatSplitLayout: unknownLayout(key),
      });
      await mount();
      expectDefined(
        page.querySelector<HTMLElement>("[data-unbound-pane-id]"),
        "[data-unbound-pane-id]",
      ).focus();
      await settleChatPage(page);
      if (reason === "canonical replacement") {
        expect(route("New title")).not.toBe(route("Old title"));
        window.history.replaceState({}, "", route("New title"));
        page.data = { sessionKey: key };
      } else {
        command({ command: { kind: "navigate", sessionKey: key }, agentId: "main" });
      }
      await settleChatPage(page);
      expect(loadSettings().chatSplitLayout?.columns[0]?.panes[0]?.sessionKey).toBe(
        reason === "canonical replacement" ? "global" : key,
      );
    },
  );

  it.each([false, true])(
    "fences the router read already pending when an unknown pane is focused (new choice: %s)",
    async (chooseAgain) => {
      const page = document.createElement("openclaw-chat-page");
      const { context } = setNavigationContext(page);
      const initial: SessionChatRouteData = { sessionKey: "agent:main:a" };
      const destination: SessionChatRouteData = { sessionKey: "agent:main:b" };
      const entered = createDeferred();
      const release = createDeferred<SessionChatRouteData>();
      const router = createRouter<
        "chat" | "dashboard",
        ApplicationContext,
        Record<string, never>,
        SessionChatRouteData
      >({
        routes: [
          { id: "chat", path: "/chat", component: () => ({}), loader: () => initial },
          {
            id: "dashboard",
            path: "/pending",
            component: () => ({}),
            loader: () => {
              entered.resolve();
              return release.promise;
            },
          },
        ],
      });
      Object.assign(context, { router });
      window.history.replaceState({}, "", "/chat");
      const location = () => ({
        pathname: window.location.pathname,
        search: window.location.search,
        hash: window.location.hash,
      });
      const unsubscribe = router.subscribe((state) => {
        const match = state.matches.find((entry) => entry.status === "success");
        if (match?.data) {
          page.data = match.data;
        }
      });
      let pending: Promise<void> | undefined;
      let replacement: Promise<void> | undefined;
      try {
        await router.start(
          {
            location,
            push: (next) =>
              window.history.pushState({}, "", next.pathname + next.search + next.hash),
            replace: (next) =>
              window.history.replaceState({}, "", next.pathname + next.search + next.hash),
            listen: () => () => {},
          },
          "",
          context,
        );
        patchSettings({
          chatSplitLayout: unknownLayout(initial.sessionKey),
        });
        document.body.append(page);
        await settleChatPage(page);
        pending = router.navigate("dashboard", context);
        await entered.promise;
        expect(page.data).toBe(initial);
        expectDefined(
          page.querySelector<HTMLElement>("[data-unbound-pane-id]"),
          "[data-unbound-pane-id]",
        ).focus();
        await settleChatPage(page);
        if (chooseAgain) {
          const owner = Object.assign(document.createElement("nav"), {
            activeRouteId: "dashboard",
            sessionKey: destination.sessionKey,
          });
          document.body.append(owner);
          runSessionNavigationIntent(owner, {
            face: "chat",
            sessionKey: initial.sessionKey,
            agentId: "main",
            commit: () => {
              replacement = router.navigate("chat", context);
              return true;
            },
          });
          expect(loadSettings().chatSplitLayout?.columns[0]?.panes[0]?.sessionKey).toBe(
            initial.sessionKey,
          );
          await replacement;
        }
        release.resolve(destination);
        await pending;
        await settleChatPage(page);
        expect(loadSettings().chatSplitLayout?.columns[0]?.panes[0]?.sessionKey).toBe(
          chooseAgain ? initial.sessionKey : "global",
        );
      } finally {
        release.resolve(destination);
        await Promise.allSettled([pending, replacement]);
        unsubscribe();
        router.stop();
        page.remove();
      }
    },
  );

  it("retires a switch hold immediately when superseding navigation selects a settled cached chat", async () => {
    const frames = stubFrames();
    const { page, paneFor } = await mountRetainedPage("agent:main:c", "agent:main:a");
    const paneA = expectDefined(paneFor("agent:main:a"), "source chat A");
    const paneC = expectDefined(paneFor("agent:main:c"), "cached chat C");
    showThread(paneA, {
      transcriptReady: true,
      switchFrameSettled: true,
    });
    showThread(paneC, {
      transcriptReady: true,
      switchFrameSettled: true,
    });

    try {
      const intentB = navigationIntent("agent:main:b", "chat");
      window.dispatchEvent(intentB);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);

      await showSession(page, "agent:main:b");
      const paneB = expectDefined(paneFor("agent:main:b"), "cold chat B");
      showThread(paneB, {
        transcriptReady: false,
        transcriptLoading: true,
        switchFrameSettled: false,
      });
      // Advance one hold frame so B is marked incoming while A remains held outgoing.
      [...frames.values()].at(-1)?.(16);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);

      // Supersede with already-settled retained chat C.
      const intentC = navigationIntent("agent:main:c", "chat");
      window.dispatchEvent(intentC);
      expect(intentC.defaultPrevented).toBe(true);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(false);
      expect(paneC.classList.contains("chat-pane-cache__pane--visible")).toBe(true);
      expect(paneA.classList.contains("chat-pane-cache__pane--visible")).toBe(false);

      await showSession(page, "agent:main:c");
      expectPresentation(paneC, { visible: true, presented: true, active: true, inert: false });
      expectPresentation(paneA, { visible: false, presented: false, active: false, inert: true });
      expectPresentation(paneB, { visible: false, presented: false, active: false, inert: true });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("retires an active switch hold on browser history navigation", async () => {
    const frames = stubFrames();
    const { page, paneFor } = await mountRetainedPage("agent:main:a");
    const paneA = expectDefined(paneFor("agent:main:a"), "source chat A");
    showThread(paneA, {
      transcriptReady: true,
      switchFrameSettled: true,
    });

    try {
      window.dispatchEvent(navigationIntent("agent:main:b", "chat"));
      await showSession(page, "agent:main:b");
      const paneB = expectDefined(paneFor("agent:main:b"), "cold chat B");
      showThread(paneB, {
        transcriptReady: false,
        transcriptLoading: true,
        switchFrameSettled: false,
      });
      [...frames.values()].at(-1)?.(16);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);

      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("hands input to the incoming chat while the previous one covers it", async () => {
    const frames = stubFrames();
    const { page, paneFor } = await mountRetainedPage("agent:main:a");
    const paneA = expectDefined(paneFor("agent:main:a"), "source chat A");
    showThread(paneA, { switchFrameSettled: true });

    try {
      window.dispatchEvent(navigationIntent("agent:main:b", "chat"));
      await showSession(page, "agent:main:b");
      const paneB = expectDefined(paneFor("agent:main:b"), "cold chat B");
      expect(paneB.hasAttribute("inert")).toBe(false);
      showThread(paneB, { switchFrameSettled: false });
      [...frames.values()].at(-1)?.(16);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);
      expect(paneA.hasAttribute("inert")).toBe(true);
      expect(paneB.hasAttribute("inert")).toBe(false);

      paneB.switchFrameSettled = true;
      [...frames.values()].at(-1)?.(32);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["types", () => new KeyboardEvent("keydown", { key: "h", bubbles: true })],
    ["tabs", () => new KeyboardEvent("keydown", { key: "Tab", bubbles: true })],
    ["presses the chat", () => new MouseEvent("pointerdown", { bubbles: true })],
  ])("shows the incoming chat as soon as someone %s during a switch", async (_action, input) => {
    const frames = stubFrames();
    const { page, paneFor } = await mountRetainedPage("agent:main:a");
    const paneA = expectDefined(paneFor("agent:main:a"), "source chat A");
    showThread(paneA, { switchFrameSettled: true });

    try {
      window.dispatchEvent(navigationIntent("agent:main:b", "chat"));
      await showSession(page, "agent:main:b");
      const paneB = expectDefined(paneFor("agent:main:b"), "cold chat B");
      showThread(paneB, { switchFrameSettled: false });
      [...frames.values()].at(-1)?.(16);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);

      paneB.dispatchEvent(input());
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("previews a retained chat that is still settling behind the previous one", async () => {
    const frames = stubFrames();
    const { page, paneFor } = await mountRetainedPage("agent:main:b", "agent:main:a");
    const paneA = expectDefined(paneFor("agent:main:a"), "source chat A");
    const paneB = expectDefined(paneFor("agent:main:b"), "retained chat B");
    showThread(paneA, { switchFrameSettled: true });
    showThread(paneB, { switchFrameSettled: false });

    try {
      const intent = navigationIntent("agent:main:b", "chat");
      window.dispatchEvent(intent);
      expect(intent.defaultPrevented).toBe(true);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);
      expect(paneB.classList.contains("chat-pane-cache__pane--visible")).toBe(true);

      await showSession(page, "agent:main:b");
      [...frames.values()].at(-1)?.(16);
      expect(paneA.hasAttribute("data-switch-outgoing")).toBe(true);
      expect(paneB.hasAttribute("inert")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
