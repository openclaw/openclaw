/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { AssistantDock } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../app/context.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import { createSessionCapability } from "../lib/sessions/index.ts";
import {
  SESSION_NAVIGATION_INTENT_EVENT,
  type SessionNavigationIntent,
} from "../lib/sessions/navigation-handoff.ts";
import {
  CHAT_ROUTE_READY_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";
import { publishChatWorkContext } from "../pages/chat/chat-work-context.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../test-helpers/application-context-fixtures.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { sessionListResult } from "../test-helpers/chat-model.ts";
import { domProbe } from "../test-helpers/dom-probe.ts";
import { preserveDocumentStyle } from "../test-helpers/preserve-document-style.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { HOME_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import "./assistant-panel-solid.tsx";
import "./assistant-panel-content-solid.tsx";

type HomeProps = Parameters<typeof import("./home-session-solid.tsx").HomeSession>[0];
type TestHome = HTMLElement & HomeProps;

// mock-isolation: The parent panel owns orchestration; Home is an opaque renderer.
vi.mock("./home-session-solid.tsx", () => ({
  HomeSession(props: HomeProps) {
    const host = document.createElement("openclaw-home-session");
    for (const key of ["sessionKey", "agentId", "workContext", "workContextAttachment"] as const) {
      Object.defineProperty(host, key, { get: () => props[key] });
    }
    return host;
  },
}));

type TestAssistantPanel = HTMLElementTagNameMap["openclaw-assistant-panel"];

function createContext(request: ReturnType<typeof vi.fn>, global: boolean) {
  const { gateway, publish } = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: { request } as unknown as GatewayBrowserClient,
      phase: "connected",
      hello: {
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods: ["chat.history", "chat.send", "sessions.create"], capabilities: [] },
      },
      assistantAgentId: "main",
      sessionKey: "main",
    }),
  );
  const context = {
    gateway,
    agents: {
      state: {
        agentsList: {
          defaultId: "main",
          mainKey: "home",
          scope: global ? "global" : "per-sender",
          agents: [
            { id: "main", model: { primary: "openai/gpt-5.5" } },
            { id: "research", name: "Scout" },
            { id: "care", kind: "system" },
          ],
        },
      },
      subscribe: () => () => undefined,
      refreshList: vi.fn(),
    },
    agentSelection: { state: { selectedId: "main" }, subscribe: () => () => {} },
    agentIdentity: {
      get: () => null,
      entries: () => [],
      ensure: async () => undefined,
      invalidate: () => undefined,
      subscribe: () => () => undefined,
    },
    overlays: { snapshot: { approvalQueue: [] }, subscribe: () => () => undefined },
    router: {
      getState: () => ({ location: { pathname: window.location.pathname } }),
      subscribe: () => () => undefined,
    },
    basePath: "",
    navigate: vi.fn(),
    replace: vi.fn(),
  } as unknown as ApplicationContext;
  return {
    context,
    setGatewaySnapshot: (patch: Partial<ApplicationGatewaySnapshot>) =>
      publish({ ...gateway.snapshot, ...patch }),
  };
}

async function mountPanel({
  global,
  ...options
}: Partial<TestAssistantPanel> & { global?: boolean } = {}) {
  const request = vi.fn().mockResolvedValue({});
  const { context: baseContext, setGatewaySnapshot } = createContext(request, Boolean(global));
  const context = {
    ...baseContext,
    assistantDock: new AssistantDock(),
    sessions: createSessionCapability(baseContext.gateway, baseContext.agentSelection),
  };
  onTestFinished(() => context.sessions.dispose());
  const provider = createApplicationContextProvider(context);
  const panel = document.createElement("openclaw-assistant-panel");
  provider.append(panel);
  document.body.append(provider);
  await panel.updateComplete;
  await update(panel, options);
  return { context, panel, provider, request, setGatewaySnapshot, dom: domProbe(panel) };
}

async function update(panel: TestAssistantPanel, values: Partial<TestAssistantPanel>) {
  Object.assign(panel, values);
  await panel.updateComplete;
}
async function click(panel: TestAssistantPanel, selector: string) {
  panel.querySelector<HTMLElement>(selector)!.click();
  await panel.updateComplete;
}
function home(panel: ParentNode) {
  return panel.querySelector<TestHome>("openclaw-home-session");
}
async function toggle(panel: TestAssistantPanel, event: string, detail?: object) {
  window.dispatchEvent(new CustomEvent(event, { detail }));
  await vi.dynamicImportSettled();
  await panel.updateComplete;
}
async function openHome(panel: TestAssistantPanel) {
  await toggle(panel, HOME_PANEL_TOGGLE_EVENT);
}
function reserveRight() {
  return document.documentElement.style.getPropertyValue("--oc-assistant-reserve-right");
}
function session(
  key: string,
  agentId: string,
  fields: Partial<GatewaySessionRow> = {},
): GatewaySessionRow {
  return { key, agentId, kind: key === "global" ? "global" : "direct", updatedAt: 0, ...fields };
}
function openReview(dock: AssistantDock, agentId = "research") {
  dock.openSession({ sessionKey: `agent:${agentId}:review`, agentId, label: "Review" }, {});
}
function deferHomeIntent() {
  let intent: SessionNavigationIntent | undefined;
  const receive = (event: Event) => {
    event.preventDefault();
    intent = (event as CustomEvent<SessionNavigationIntent>).detail;
  };
  window.addEventListener(SESSION_NAVIGATION_INTENT_EVENT, receive);
  onTestFinished(() => window.removeEventListener(SESSION_NAVIGATION_INTENT_EVENT, receive));
  return () => intent;
}
async function restoreHomePanel() {
  const { panel } = await mountPanel({ homeAvailable: true });
  await openHome(panel);
  expect(home(panel)).not.toBeNull();
  panel.remove();
  return mountPanel({ homeAvailable: true, pageSessionKey: "agent:main:task" });
}

function researchAgents(workspace: string) {
  return [{ id: "main" }, { id: "research", workspace }];
}
describe("assistant panel", () => {
  beforeEach(() => {
    preserveDocumentStyle();
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    document.body.replaceChildren();
    document.documentElement.style.removeProperty("--oc-assistant-reserve-bottom");
    document.documentElement.style.removeProperty("--oc-assistant-reserve-right");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("mounts an unavailable panel before application context is supplied", async () => {
    const panel = document.createElement("openclaw-assistant-panel");
    document.body.append(panel);

    await panel.updateComplete;

    expect(panel.querySelector<HTMLElement>(".assistant-panel")?.hidden).toBe(true);
    expect(panel.assistantPanelOpen).toBe(false);
  });

  it("admits same-route Home selection through the pane owner (global=true)", async () => {
    const { panel, context } = await mountPanel({
      global: true,
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: "global",
      pageAgentId: "main",
    });
    const intent = deferHomeIntent();
    const navigate = vi.spyOn(context, "navigate");
    window.dispatchEvent(new CustomEvent(HOME_PANEL_TOGGLE_EVENT));
    expect(intent()).toMatchObject({
      sessionKey: panel.pageSessionKey,
      agentId: "main",
      face: "chat",
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(intent()!.commit()).toBe(true);
    expect(navigate).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ pathname: "/chat/main" }),
    );
    expect(intent()!.commit()).toBe(false);
  });

  it.each(["page", "agent", "gateway", "disconnect"])(
    "retires a deferred Home selection after %s changes",
    async (retirement) => {
      const { panel, context } = await mountPanel({
        homeAvailable: true,
        pageRouteId: "chat",
        pageSessionKey: "agent:main:home",
        pageAgentId: "main",
      });
      const intent = deferHomeIntent();
      const navigate = vi.spyOn(context, "navigate");
      window.dispatchEvent(new CustomEvent(HOME_PANEL_TOGGLE_EVENT));
      expect(intent()).toBeDefined();
      if (retirement === "page") {
        panel.pageSessionKey = "agent:main:other";
      } else if (retirement === "agent") {
        context.agentSelection.state.selectedId = "research";
      } else if (retirement === "gateway") {
        context.gateway.snapshot.hello = null;
      } else {
        panel.remove();
      }
      expect(intent()!.commit()).toBe(false);
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it("follows the sidebar agent switcher and suppresses only the selected conversation (global=false)", async () => {
    const { context, panel, dom } = await mountPanel();
    await update(panel, {
      homeAvailable: true,
      pageSessionKey: "agent:research:task",
      pageAgentId: "research",
      pageRouteId: "chat",
    });
    context.sessions.state.result = sessionListResult(0, [
      session("agent:research:home", "research", { label: "Research notebook" }),
    ]);
    await openHome(panel);
    expect(home(panel)).toMatchObject({ sessionKey: "agent:main:home", agentId: "main" });
    expect(context.assistantDock.homeOpen).toBe(true);
    expect(chatInputOwnerForContext(context).current).toBe("dock");
    expect(dom.query("select")).toBeNull();

    context.agentSelection.state.selectedId = "research";
    await update(panel, { pageSessionKey: "agent:research:other-task" });
    expect(home(panel)).toMatchObject({ sessionKey: "agent:research:home", agentId: "research" });
    const identity = dom.query(".assistant-panel-identity");
    expect(identity?.querySelector(".identity-avatar--agent")).not.toBeNull();
    expect(identity?.querySelector(".assistant-panel-identity__name")?.textContent).toBe("Scout");
    expect(identity?.getAttribute("href")).toBe("/chat/research");
    expect(identity?.getAttribute("aria-label")).toBe("Open Scout chat");
    const navigate = vi.spyOn(context, "navigate");
    for (const target of [".identity-avatar--agent", ".assistant-panel-identity__name"]) {
      const intent = deferHomeIntent();
      identity!.querySelector<HTMLElement>(target)!.click();
      expect(intent()).toMatchObject({
        sessionKey: "agent:research:home",
        agentId: "research",
        face: "chat",
      });
      expect(intent()!.commit()).toBe(true);
      expect(navigate).toHaveBeenLastCalledWith(
        "chat",
        expect.objectContaining({ pathname: "/chat/research" }),
      );
    }
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(panel.assistantPanelOpen).toBe(true);
    expect(context.assistantDock.homeOpen).toBe(true);

    context.agentSelection.state.selectedId = "care";
    await update(panel, { pageSessionKey: "agent:research:task" });
    expect(home(panel)?.agentId).toBe("main");
    context.agentSelection.state.selectedId = "research";

    await update(panel, { pageSessionKey: "agent:research:home" });
    expect(home(panel)).toBeNull();
    expect(context.assistantDock.homeOpen).toBe(false);
    expect(chatInputOwnerForContext(context).current).toBe("page");
    await update(panel, { pageRouteId: "appearance" });
    expect(home(panel)?.agentId).toBe("research");
    expect(context.assistantDock.homeOpen).toBe(true);

    context.gateway.snapshot.phase = "offline";
    context.gateway.snapshot.hello = null;
    context.agents.state.agentsList = null;
    await update(panel, { pageSessionKey: "agent:research:offline-task" });
    expect(home(panel)).toMatchObject({ sessionKey: "agent:research:home", agentId: "research" });
    panel.remove();
    expect(chatInputOwnerForContext(context).current).toBe("page");
  });

  it("opens an activation-owned session and follows navigation without restoring closed docks", async () => {
    const { context, panel } = await mountPanel();
    await update(panel, { homeAvailable: true, pageRouteId: "plugin" });
    const activation = {};
    const hint = { page: "review:board", detail: { filter: "stuck" } };
    context.assistantDock.openSession(
      {
        sessionKey: "agent:research:review",
        agentId: "research",
        label: "Review conversation",
        context: hint,
      },
      activation,
    );
    hint.detail.filter = "changed after opening";
    await panel.updateComplete;
    expect(home(panel)).toMatchObject({
      sessionKey: "agent:research:review",
      agentId: "research",
      workContextAttachment: {
        page: "review:board",
        title: "Review conversation",
        detail: { filter: "stuck" },
      },
    });
    expect(panel.textContent).toContain("Review conversation");
    expect(context.assistantDock.openSessionKey).toBe("agent:research:review");
    expect(context.assistantDock.homeOpen).toBe(false);
    await update(panel, { pageRouteId: "appearance" });
    expect(home(panel)).not.toBeNull();
    panel.pageSessionKey = "agent:research:review";
    panel.pageAgentId = "research";
    for (const route of ["chat", "dashboard"] as const) {
      await update(panel, { pageRouteId: route });
      expect(home(panel), route).toBeNull();
      expect(context.assistantDock.openSessionKey).toBeNull();
      await update(panel, { pageRouteId: "plugin" });
      expect(home(panel)?.sessionKey).toBe("agent:research:review");
    }
    context.assistantDock.close({});
    expect(panel.assistantPanelOpen).toBe(true);
    context.assistantDock.close(activation);
    await panel.updateComplete;
    expect(panel.assistantPanelOpen).toBe(false);
    await update(panel, { pageRouteId: "appearance" });
    expect(panel.assistantPanelOpen).toBe(false);
  });

  it("attaches plugin context to the visible chat without opening a duplicate dock", async () => {
    const sessionKey = "agent:research:review";
    const pane: ChatPaneElement = document.createElement("openclaw-chat-pane");
    const { context, panel } = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: sessionKey,
      pageAgentId: "research",
      getPrimaryChatPane: (key) => (key === sessionKey ? pane : undefined),
    });
    context.assistantDock.openSession(
      {
        sessionKey,
        agentId: "research",
        label: "Review conversation",
        context: { page: "review:board", detail: { filter: "stuck" } },
      },
      {},
    );
    await panel.updateComplete;
    expect(pane.workContextAttachment).toEqual({
      page: "review:board",
      title: "Review conversation",
      detail: { filter: "stuck" },
    });
    expect(home(panel)).toBeNull();
    expect(context.assistantDock.openSessionKey).toBeNull();
    expect(chatInputOwnerForContext(context).current).toBe("page");
  });

  it("retains plugin intent across context replacement and retires it on element removal", async () => {
    const { context, panel, provider } = await mountPanel({ pageRouteId: "plugin" });
    openReview(context.assistantDock);
    await panel.updateComplete;
    const assistantDock = new AssistantDock();
    const replacementContext = { ...context, assistantDock };
    provider.setContext(replacementContext);
    await panel.updateComplete;
    expect(context.assistantDock.openSessionKey).toBeNull();
    expect(assistantDock.openSessionKey).toBe("agent:research:review");
    expect(panel.textContent).toContain("Review");

    panel.remove();
    await panel.updateComplete;
    expect(assistantDock.openSessionKey).toBeNull();
    expect(chatInputOwnerForContext(replacementContext).current).toBe("page");
    provider.append(panel);
    await panel.updateComplete;
    expect(panel.assistantPanelOpen).toBe(false);
  });

  it("opens for read-only viewers and distinguishes agents sharing a global session key", async () => {
    const { context, panel, setGatewaySnapshot } = await mountPanel({ global: true });
    const hello = context.gateway.snapshot.hello!;
    setGatewaySnapshot({
      hello: { ...hello, auth: { role: "operator", scopes: ["operator.read"] } },
    });
    await update(panel, {
      homeAvailable: false,
      pageSessionKey: "global",
      pageAgentId: "main",
    });
    context.assistantDock.openSession(
      { sessionKey: "global", agentId: "research", label: "Research" },
      {},
    );
    await vi.dynamicImportSettled();
    await panel.updateComplete;
    expect(home(panel)).toMatchObject({ sessionKey: "global", agentId: "research" });
    await update(panel, { pageAgentId: "research" });
    expect(panel.assistantPanelOpen).toBe(false);
    await update(panel, { pageAgentId: "main" });
    expect(panel.assistantPanelOpen).toBe(true);
  });

  it("prepares current route and pane context when Home opens and the visible work changes", async () => {
    const { context, panel, provider, request, setGatewaySnapshot } = await mountPanel({
      global: true,
    });
    context.sessions.state.result = sessionListResult(0, [session("global", "research")]);
    panel.pageSessionKey = "global";
    panel.pageAgentId = "research";
    panel.homeAvailable = true;
    const pane = {};
    publishChatWorkContext(context, pane, {
      sessionKey: "global",
      agentId: "research",
      file: "src/parser.ts",
    });
    await panel.updateComplete;
    await openHome(panel);
    const workContext = () => home(panel)?.workContext;
    expect(workContext()?.file).toBe("src/parser.ts");
    await update(panel, { pageRouteId: "appearance" });
    expect(workContext()).toEqual({ page: "appearance" });
    panel.pageRouteId = "chat";
    publishChatWorkContext(context, pane, {
      sessionKey: "global",
      agentId: "research",
      file: "src/tokenizer.ts",
    });
    await panel.updateComplete;
    expect(workContext()?.file).toBe("src/tokenizer.ts");
    publishChatWorkContext(context, pane);
    await panel.updateComplete;
    expect(workContext()?.file).toBeUndefined();

    const agents = createAgentCapability(context.gateway);
    const refreshAgents = async (workspace: string) => {
      request.mockResolvedValueOnce({
        ...agents.state.agentsList,
        agents: researchAgents(workspace),
      });
      await agents.refreshList();
    };
    try {
      agents.state.agentsList = {
        defaultId: "research",
        mainKey: "home",
        scope: "per-sender",
        agents: researchAgents("/projects/research"),
      };
      context.sessions.state.result = {
        ...context.sessions.state.result!,
        sessions: [
          session("agent:research:home", "research"),
          session("agent:research:current", "research"),
        ],
      };
      provider.setContext({ ...context, agents });
      await update(panel, { pageSessionKey: "agent:research:main" });
      expect(workContext()?.workspace).toBe("/projects/research");

      await refreshAgents("/worktrees/research");
      await panel.updateComplete;
      expect(workContext()?.workspace).toBe("/worktrees/research");

      request.mockResolvedValue(context.sessions.state.result);
      const hello = context.gateway.snapshot.hello!;
      setGatewaySnapshot({
        hello: {
          ...hello,
          snapshot: {
            sessionDefaults: {
              defaultAgentId: "research",
              mainKey: "home",
              mainSessionKey: "agent:research:current",
            },
          },
        },
      });
      await panel.updateComplete;
      expect(workContext()?.sessionKey).toBe("agent:research:current");

      const detachedHome = home(panel);
      const disconnectedContext = detachedHome?.workContext;
      panel.remove();
      await refreshAgents("/projects/other");
      setGatewaySnapshot({ hello });
      await panel.updateComplete;
      expect(detachedHome?.workContext).toEqual(disconnectedContext);

      provider.append(panel);
      await panel.updateComplete;
      await refreshAgents("/projects/reconnected");
      await panel.updateComplete;
      expect(workContext()?.workspace).toBe("/projects/reconnected");
    } finally {
      agents.dispose();
    }
  });

  it.each(["route replacement", "context replacement", "pane detachment"] as const)(
    "restores Home after the selected transcript renders across %s, preserving dock geometry",
    async (replacement) => {
      const { panel, provider, context } = await restoreHomePanel();
      expect(panel.assistantPanelOpen).toBe(true);
      const loadingReservation = reserveRight();
      expect(loadingReservation).not.toBe("0px");
      expect(home(panel)).toBeNull();

      const render = createDeferred();
      const pane = Object.assign(document.createElement("openclaw-chat-pane"), {
        sessionKey: "agent:main:task",
        presented: true,
        transcriptReady: false,
        updateComplete: render.promise,
      });
      provider.prepend(pane);
      let primaryPane: typeof pane | undefined = pane;
      panel.getPrimaryChatPane = (sessionKey) =>
        sessionKey === primaryPane?.sessionKey ? primaryPane : undefined;
      pane.dispatchEvent(new Event(CHAT_ROUTE_READY_EVENT, { bubbles: true }));
      await panel.updateComplete;
      expect(home(panel)).toBeNull();
      pane.transcriptReady = true;
      pane.dispatchEvent(new Event(CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT, { bubbles: true }));
      await panel.updateComplete;
      expect(home(panel)).toBeNull();
      if (replacement === "route replacement") {
        await update(panel, { pageSessionKey: "agent:main:next-task" });
      } else if (replacement === "pane detachment") {
        primaryPane = undefined;
      } else {
        provider.setContext({ ...context });
        await panel.updateComplete;
        expect(home(panel)).toBeNull();
      }
      render.resolve();
      await pane.updateComplete;
      await panel.updateComplete;
      if (replacement === "route replacement") {
        expect(home(panel)).toBeNull();
        await update(panel, { pageSessionKey: "agent:main:task" });
      } else if (replacement === "pane detachment") {
        expect(home(panel)).toBeNull();
        primaryPane = pane;
        pane.dispatchEvent(new Event(CHAT_ROUTE_READY_EVENT, { bubbles: true }));
      }
      await vi.waitFor(() => expect(home(panel)).not.toBeNull());
      expect(reserveRight()).toBe(loadingReservation);

      await update(panel, { pageSessionKey: "agent:main:next-task" });
      expect(home(panel)).not.toBeNull();
    },
  );

  it.each(["explicit", "non-chat", "failed"] as const)(
    "releases restored Home without a primary transcript for %s navigation",
    async (release) => {
      const { panel } = await restoreHomePanel();
      expect(home(panel)).toBeNull();
      if (release === "explicit") {
        await toggle(panel, HOME_PANEL_TOGGLE_EVENT, { open: true });
      } else if (release === "non-chat") {
        panel.pageRouteId = "appearance";
      } else {
        panel.pageRouteFailed = true;
      }
      await panel.updateComplete;
      expect(home(panel)).not.toBeNull();
      if (release === "non-chat") {
        const restoredHome = home(panel);
        expect(restoredHome?.agentId).toBe("main");
        expect(panel.assistantPanelOpen).toBe(true);
      }
    },
  );

  it("restores both built-in sidebars on the right without replacing a plugin dock's saved layout", async () => {
    vi.stubGlobal("innerWidth", 1440);
    localStorage.setItem(
      "openclaw.custodian.panel.v1",
      JSON.stringify({ open: true, dock: "bottom", height: 350, width: 720 }),
    );
    const { panel, context, dom } = await mountPanel({ homeAvailable: true });
    expect(dom.query<HTMLElement>(".assistant-panel--right")?.style.width).toContain("400px");
    await toggle(panel, HOME_PANEL_TOGGLE_EVENT, { open: true, dock: "bottom" });
    expect(dom.query(".assistant-panel--right")).not.toBeNull();
    const divider = dom.query<HTMLElement>(".assistant-panel-resizer--right")!;
    divider.dispatchEvent(new CustomEvent("resize", { detail: { splitRatio: 0.1 } }));
    divider.dispatchEvent(new CustomEvent("resize-end"));
    await panel.updateComplete;
    expect(dom.query<HTMLElement>(".assistant-panel--right")?.style.width).toContain("480px");
    expect(document.documentElement.style.getPropertyValue("--oc-assistant-reserve-bottom")).toBe(
      "0px",
    );
    openReview(context.assistantDock);
    await panel.updateComplete;
    expect(dom.query<HTMLElement>(".assistant-panel--bottom")?.style.height).toBe("350px");
    await click(panel, ".assistant-panel-actions button:first-child");
    expect(reserveRight()).toBe("720px");
  });

  it("drags only passive header chrome in a docked session", async () => {
    const { context, panel, dom } = await mountPanel({ pageRouteId: "plugin" });
    openReview(context.assistantDock);
    await panel.updateComplete;

    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { openclawWindowDrag: { postMessage } } });
    const cases = [
      [".assistant-panel-header", true],
      [".assistant-panel-title", true],
      [".assistant-panel-actions", true],
      [".assistant-panel-actions button:first-child", false],
      [".assistant-panel-actions button:first-child svg", false],
      ["openclaw-home-session", false],
    ] as const;
    for (const [selector, draggable] of cases) {
      postMessage.mockClear();
      const target = dom.query(selector);
      expect(target, selector).not.toBeNull();
      const event = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
      });
      target!.dispatchEvent(event);
      if (draggable) {
        expect(postMessage).toHaveBeenCalledWith({ type: "window-drag" });
      } else {
        expect(postMessage).not.toHaveBeenCalled();
      }
      expect(event.defaultPrevented, selector).toBe(draggable);
    }

    await click(panel, ".assistant-panel-actions button:last-child");
    expect(panel.assistantPanelOpen).toBe(false);
  });

  it("moves dock ownership after source replacement", async () => {
    const { panel, context } = await mountPanel();
    const currentContext = { ...context, assistantDock: new AssistantDock() };
    panel.context = currentContext;
    await panel.updateComplete;
    expect(() =>
      context.assistantDock.openSession(
        { sessionKey: "stale", agentId: "main", label: "Stale" },
        {},
      ),
    ).toThrow("Couldn’t open the session dock. Reopen the Control UI and try again.");
    openReview(currentContext.assistantDock);
    await vi.waitFor(() => expect(home(panel)?.sessionKey).toBe("agent:research:review"));
  });
});
