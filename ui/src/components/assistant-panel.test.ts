import type { SystemAgentChatHistoryResult } from "@openclaw/gateway-protocol";
/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { AssistantDock } from "../app/assistant-dock.ts";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import { createSessionCapability } from "../lib/sessions/index.ts";
import {
  SESSION_NAVIGATION_INTENT_EVENT,
  type SessionNavigationIntent,
} from "../lib/sessions/navigation-handoff.ts";
import {
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
  CHAT_ROUTE_READY_EVENT,
  CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import { registerUnboundPane, type ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";
import { publishChatWorkContext } from "../pages/chat/chat-work-context.ts";
import { CHAT_SPLIT_NARROW_QUERY } from "../pages/chat/split-layout-persistence.ts";
import { createContext } from "../pages/custodian/custodian-page.test-harness.ts";
import { CustodianSessionStore } from "../pages/custodian/custodian-session-store.ts";
import {
  publishPluginHelpContext,
  createPluginHelpRequest,
} from "../pages/custodian/plugin-help.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { sessionListResult } from "../test-helpers/chat-model.ts";
import { domProbe } from "../test-helpers/dom-probe.ts";
import { preserveDocumentStyle } from "../test-helpers/preserve-document-style.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { CUSTODIAN_PANEL_TOGGLE_EVENT, HOME_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import "./assistant-panel-solid.tsx";
import "./assistant-panel-content-solid.tsx";

type HomeProps = Parameters<typeof import("./home-session-solid.tsx").HomeSession>[0];
type TestHome = HTMLElement & HomeProps;

// mock-isolation: The parent panel owns orchestration; Home is an opaque renderer.
vi.mock("./home-session-solid.tsx", () => ({
  HomeSession(props: HomeProps) {
    const host = document.createElement("openclaw-home-session");
    for (const key of [
      "active",
      "sessionKey",
      "agentId",
      "workContext",
      "workContextAttachment",
    ] as const) {
      Object.defineProperty(host, key, { get: () => props[key] });
    }
    return host;
  },
}));

type TestAssistantPanel = HTMLElementTagNameMap["openclaw-assistant-panel"];

async function mountPanel({
  global,
  history,
  ...options
}: Partial<TestAssistantPanel> & {
  global?: boolean;
  history?: SystemAgentChatHistoryResult;
} = {}) {
  const reply = { sessionId: "panel-session", reply: "Ready.", action: "none" };
  const request = vi.fn().mockResolvedValue(reply);
  if (history) {
    request.mockImplementation(async (method: string) =>
      method === "openclaw.chat.history" ? history : reply,
    );
  }
  const { context: baseContext, setGatewaySnapshot } = createContext(
    request,
    ["openclaw.chat", "chat.history", "chat.send", ...(history ? ["openclaw.chat.history"] : [])],
    {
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
  );
  const context = {
    ...baseContext,
    assistantDock: new AssistantDock(),
    sessions: createSessionCapability(baseContext.gateway, baseContext.agentSelection),
  };
  onTestFinished(() => context.sessions.dispose());
  const provider = createApplicationContextProvider(context);
  const store = new CustodianSessionStore();
  const panel = document.createElement("openclaw-assistant-panel");
  Object.assign(panel, { store, custodianAvailable: true, custodianSuppressed: true });
  provider.append(panel);
  document.body.append(provider);
  await panel.updateComplete;
  await update(panel, options);
  return { context, panel, provider, request, setGatewaySnapshot, store, dom: domProbe(panel) };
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
function expectHomeHidden(panel: ParentNode) {
  expect(home(panel)).not.toBeNull();
  expect(home(panel)?.active).toBe(false);
  expect(panel.querySelector<HTMLElement>(".assistant-panel")?.hidden).toBe(true);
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
function plugin(id: string) {
  return { id, name: id[0]!.toUpperCase() + id.slice(1) };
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
const activePane = "chat-pane-cache__pane--active";
function splitPane(sessionKey: string, agentId = "main", conversationHidden = false) {
  return Object.assign(document.createElement("openclaw-chat-pane"), {
    sessionKey,
    agentId,
    conversationHidden,
    visuallyPresented: true,
    className: "chat-split-view__pane",
  });
}
async function showPanes(
  { context, panel }: Pick<Awaited<ReturnType<typeof mountPanel>>, "context" | "panel">,
  ...panes: ReturnType<typeof splitPane>[]
) {
  Object.assign(context, { routeOutlet: { renderedElements: () => panes } });
  document.body.dispatchEvent(new Event(CHAT_PANE_LIFECYCLE_CHANGED_EVENT));
  await panel.updateComplete;
}
const homeSplit = {
  activePaneId: "p1",
  columnWeights: [0.5, 0.5],
  columns: [
    { id: "c1", paneWeights: [1], panes: [{ id: "p1", sessionKey: "agent:main:task" }] },
    { id: "c2", paneWeights: [1], panes: [{ id: "p2", sessionKey: "agent:main:home" }] },
  ],
};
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
    const { context, panel, store, dom } = await mountPanel();
    const refresh = vi.spyOn(store, "refreshTranscriptIfIdle");
    await update(panel, {
      homeAvailable: true,
      custodianAvailable: false,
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
    expect(refresh).not.toHaveBeenCalled();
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
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
    expect(home(panel)?.agentId).toBe("research");
    panel.remove();
    expect(chatInputOwnerForContext(context).current).toBe("page");
  });

  it("hides only Home while another split pane shows its conversation", async () => {
    const work = splitPane("agent:main:task");
    const main = splitPane("agent:main:home");
    const review = splitPane("agent:research:review", "research");
    const mounted = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: work.sessionKey,
      pageAgentId: "main",
    });
    const { context, panel } = mounted;
    const show = (...panes: (typeof work)[]) => showPanes(mounted, ...panes);
    await openHome(panel);
    expect(home(panel)?.sessionKey).toBe(main.sessionKey);

    await show(work, main);
    expectHomeHidden(panel);
    expect(reserveRight()).toBe("0px");
    expect(chatInputOwnerForContext(context).current).toBe("page");
    for (const pane of [main, work]) {
      await update(panel, { pageSessionKey: pane.sessionKey });
      expectHomeHidden(panel);
    }

    await update(panel, { pageRouteId: "appearance" });
    expect(home(panel)?.sessionKey).toBe(main.sessionKey);
    await update(panel, { pageRouteId: "chat" });
    expectHomeHidden(panel);

    await update(panel, { pageSessionKey: main.sessionKey });
    await show(work);
    expect(home(panel)?.sessionKey).toBe(main.sessionKey);

    main.conversationHidden = true;
    for (const [pane, ...others] of [[main, work], [main], [work, main]]) {
      await update(panel, { pageSessionKey: pane!.sessionKey });
      await show(pane!, ...others);
      expect(home(panel)?.sessionKey).toBe(main.sessionKey);
    }
    main.conversationHidden = false;
    await show(work, main);
    expectHomeHidden(panel);
    await show(work, splitPane("agent:care:home", "care"));
    expect(home(panel)?.sessionKey).toBe(main.sessionKey);

    await show(work, review);
    openReview(context.assistantDock);
    await panel.updateComplete;
    expect(home(panel)?.sessionKey).toBe(review.sessionKey);
    expect(context.assistantDock.openSessionKey).toBe(review.sessionKey);
  });

  it("does not flash Home on reload before its split pane mounts", async () => {
    const { panel, context } = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: "agent:main:task",
      pageAgentId: "main",
    });
    await openHome(panel);
    expect(panel.assistantPanelOpen).toBe(true);
    Object.assign(context, { theme: { settings: { chatSplitLayout: homeSplit } } });
    await showPanes({ context, panel });
    expect(panel.assistantPanelOpen).toBe(false);
    await showPanes({ context, panel }, splitPane("agent:main:task"));
    expect(panel.assistantPanelOpen).toBe(true);
    await showPanes({ context, panel });
    expect(panel.assistantPanelOpen).toBe(true);
  });

  it("retires hidden conversations when their target or connection changes", async () => {
    const { panel, context, setGatewaySnapshot } = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: "agent:main:task",
      pageAgentId: "main",
    });
    await openHome(panel);
    const firstHome = home(panel);
    await toggle(panel, HOME_PANEL_TOGGLE_EVENT, { open: false });
    expectHomeHidden(panel);
    context.agentSelection.state.selectedId = "research";
    await update(panel, { pageSessionKey: "agent:research:task" });
    expect(home(panel)).toBeNull();

    const activation = {};
    context.assistantDock.openSession(
      { sessionKey: "agent:research:review", agentId: "research", label: "Review" },
      activation,
    );
    await panel.updateComplete;
    expect(home(panel)).toMatchObject({ active: true, sessionKey: "agent:research:review" });
    context.assistantDock.close(activation);
    await panel.updateComplete;
    expect(home(panel)).toBeNull();
    expect(panel.assistantPanelOpen).toBe(false);

    await openHome(panel);
    expect(home(panel)).not.toBe(firstHome);
    await toggle(panel, HOME_PANEL_TOGGLE_EVENT, { open: false });
    expectHomeHidden(panel);
    setGatewaySnapshot({ phase: "offline", client: null, hello: null });
    await panel.updateComplete;
    expect(home(panel)).toBeNull();
  });

  it("restores Home when only a pane without a session remains", async () => {
    const mounted = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: "agent:main:task",
      pageAgentId: "main",
    });
    const { panel } = mounted;
    await openHome(panel);
    await update(panel, { pageSessionKey: "agent:main:home" });
    await showPanes(mounted, splitPane("agent:main:home"));
    expectHomeHidden(panel);
    const chooser = document.createElement("div");
    document.body.append(chooser);
    onTestFinished(registerUnboundPane(chooser));
    await showPanes(mounted);
    expect(home(panel)?.sessionKey).toBe("agent:main:home");
  });

  it("restores Home when the window widens into a split whose Main pane hides its chat", async () => {
    const narrow = Object.assign(new EventTarget(), { matches: true });
    const wide = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", (query: string) =>
      query === CHAT_SPLIT_NARROW_QUERY ? narrow : wide,
    );
    const { context, panel } = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: "agent:main:task",
      pageAgentId: "main",
    });
    await openHome(panel);
    const main = splitPane("agent:main:home", "main", true);
    await update(panel, { pageSessionKey: main.sessionKey });
    await showPanes({ context, panel }, main);
    expectHomeHidden(panel);
    narrow.matches = false;
    narrow.dispatchEvent(new Event("change"));
    await panel.updateComplete;
    expect(home(panel)?.sessionKey).toBe(main.sessionKey);
  });

  it("opens the focused mobile Dashboard's own chat and keeps its identity for a worker", async () => {
    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "ios", formFactor: "phone" });
    const { context, panel } = await mountPanel({
      pageRouteId: "dashboard",
      pageSessionKey: "agent:research:review",
      pageAgentId: "research",
    });
    openReview(context.assistantDock);
    await vi.dynamicImportSettled();
    await panel.updateComplete;
    expect(home(panel)?.sessionKey).toBe("agent:research:review");
    openReview(context.assistantDock, "main");
    await panel.updateComplete;
    expect(home(panel)?.workContext).toMatchObject({
      page: "dashboard",
      agentId: "research",
      sessionKey: "agent:research:review",
    });
  });

  it("replaces the custodian with an activation-owned session and follows navigation without restoring closed docks", async () => {
    const { context, panel, store, dom } = await mountPanel();
    const refresh = vi.spyOn(store, "refreshTranscriptIfIdle");
    await update(panel, {
      homeAvailable: true,
      custodianSuppressed: false,
      pageRouteId: "plugin",
    });
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
    expect(panel.assistantPanelOpen).toBe(true);
    expect(refresh).toHaveBeenCalled();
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
    expect(dom.query("openclaw-custodian-surface")).toBeNull();
    expect(context.assistantDock.openSessionKey).toBe("agent:research:review");
    expect(context.assistantDock.homeOpen).toBe(false);
    await update(panel, { pageRouteId: "appearance" });
    expect(home(panel)).not.toBeNull();
    panel.pageSessionKey = "agent:research:review";
    panel.pageAgentId = "research";
    for (const route of ["chat", "dashboard"] as const) {
      await update(panel, { pageRouteId: route });
      expectHomeHidden(panel);
      expect(context.assistantDock.openSessionKey).toBeNull();
      await update(panel, { pageRouteId: "plugin" });
      expect(home(panel)?.sessionKey).toBe("agent:research:review");
    }
    context.assistantDock.close({});
    expect(panel.assistantPanelOpen).toBe(true);
    context.assistantDock.close(activation);
    await panel.updateComplete;
    expect(panel.assistantPanelOpen).toBe(false);
    const storedTargets = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index),
    )
      .filter((key) => key?.startsWith("openclaw.assistant.panel.target.v1:"))
      .map((key) => JSON.parse(localStorage.getItem(key ?? "") ?? "null")?.destination);
    expect(storedTargets).toEqual(["custodian"]);
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
    expect(panel.assistantPanelOpen).toBe(true);
    expect(context.assistantDock.openSessionKey).toBeNull();
    expect(dom.query("openclaw-custodian-surface")).not.toBeNull();
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
    expect(panel.assistantPanelOpen).toBe(false);
    await update(panel, { pageRouteId: "appearance" });
    expect(panel.assistantPanelOpen).toBe(false);
  });

  it("attaches plugin context to the visible chat without opening a duplicate dock", async () => {
    const sessionKey = "agent:research:review";
    const chatPane = (key: string, presented = true, className = activePane): ChatPaneElement =>
      Object.assign(document.createElement("openclaw-chat-pane"), {
        sessionKey: key,
        presented,
        className,
      });
    const pane = chatPane(sessionKey);
    const others = [
      chatPane("agent:main:review"),
      chatPane(sessionKey, false),
      chatPane(sessionKey, true, ""),
    ];
    const { context, panel } = await mountPanel({
      homeAvailable: true,
      pageRouteId: "chat",
      pageSessionKey: sessionKey,
      pageAgentId: "research",
    });
    Object.assign(context, { routeOutlet: { renderedElements: () => [...others, pane] } });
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
    expect(others.map((other) => other.workContextAttachment)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(home(panel)).toBeNull();
    expect(context.assistantDock.openSessionKey).toBeNull();
    expect(chatInputOwnerForContext(context).current).toBe("page");
  });

  it("retains plugin intent across context replacement and retires it on element removal", async () => {
    const { context, panel, provider } = await mountPanel({
      custodianSuppressed: false,
      pageRouteId: "plugin",
    });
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
    window.dispatchEvent(new CustomEvent(CUSTODIAN_PANEL_TOGGLE_EVENT));
    await panel.updateComplete;
    expect(panel.assistantPanelOpen).toBe(true);
    expect(assistantDock.openSessionKey).toBeNull();
    window.dispatchEvent(new CustomEvent(CUSTODIAN_PANEL_TOGGLE_EVENT));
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
      custodianAvailable: false,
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
        className: activePane,
        transcriptReady: false,
        updateComplete: render.promise,
      });
      provider.prepend(pane);
      let panes = [pane];
      Object.assign(context, { routeOutlet: { renderedElements: () => panes } });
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
        panes = [];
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
        panes = [pane];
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
      const { panel, dom } = await restoreHomePanel();
      expect(home(panel)).toBeNull();
      if (release === "explicit") {
        await toggle(panel, HOME_PANEL_TOGGLE_EVENT, { open: true });
      } else if (release === "non-chat") {
        panel.pageRouteId = "appearance";
        panel.custodianSuppressed = false;
      } else {
        panel.pageRouteFailed = true;
      }
      await panel.updateComplete;
      expect(home(panel)).not.toBeNull();
      if (release === "non-chat") {
        const restoredHome = home(panel);
        expect(restoredHome?.agentId).toBe("main");
        expect(panel.assistantPanelOpen).toBe(true);
        await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
        expect(home(panel)).toBeNull();
        expect(dom.query("openclaw-custodian-surface")).not.toBeNull();
        expect(dom.all(".assistant-panel")).toHaveLength(1);
      }
    },
  );

  it("minimizes the existing onboarding conversation when available", async () => {
    const userText = "Continue setup";
    const { context, panel, request, store, dom } = await mountPanel({
      history: {
        turns: [
          { role: "assistant", text: "Set up your system", at: 1 },
          { role: "user", text: userText, at: 2 },
        ],
      },
    });
    store.connect(context, "onboarding");
    const chatRequests = () => request.mock.calls.filter(([method]) => method === "openclaw.chat");
    await vi.waitFor(() => expect(chatRequests()).toHaveLength(1));
    await update(panel, {
      custodianAvailable: true,
      custodianSuppressed: false,
      minimizeRequestId: 1,
    });
    expect(panel.assistantPanelOpen).toBe(true);
    const surface = dom.query<HTMLElement & { updateComplete: Promise<boolean> }>(
      "openclaw-custodian-surface",
    );
    await surface?.updateComplete;
    expect(panel.assistantPanelOpen).toBe(true);
    expect(store.activeVariant).toBe("onboarding");
    expect(chatRequests()).toHaveLength(1);
    expect(panel.textContent).toContain(userText);
    expect(reserveRight()).toContain("400px");
    await click(panel, ".assistant-panel-actions .assistant-panel-icon:last-child");
    expect(panel.assistantPanelOpen).toBe(false);
    await update(panel, { custodianSuppressed: true });
    await update(panel, { custodianSuppressed: false, minimizeRequestId: 2 });
    expect(panel.assistantPanelOpen).toBe(true);
  });

  it("opens installed plugin help on desktop only when requested", async () => {
    vi.stubGlobal("innerWidth", 1342);
    const { context, panel, request } = await mountPanel({
      custodianSuppressed: false,
      pageRouteId: "plugin-settings",
    });
    publishPluginHelpContext(context, {}, plugin("first"), { installed: true });
    await panel.updateComplete;
    expect(panel.assistantPanelOpen).toBe(false);
    await createPluginHelpRequest(context, plugin("first"))();
    await panel.updateComplete;
    expect(panel.assistantPanelOpen).toBe(true);
    expect(request.mock.calls.every((call) => call[1]?.message === undefined)).toBe(true);
  });

  it("suppresses automatic Ask OpenClaw restores in Settings while keeping explicit opens usable", async () => {
    const { panel } = await mountPanel({ custodianSuppressed: false });
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
    expect(panel.assistantPanelOpen).toBe(true);

    await update(panel, { pageRouteId: "updates" });
    expect(panel.assistantPanelOpen).toBe(false);
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT);
    expect(panel.assistantPanelOpen).toBe(true);

    panel.remove();
    const { panel: restored, provider, context } = await mountPanel();
    await update(restored, { custodianSuppressed: false, pageRouteId: "updates" });
    expect(restored.assistantPanelOpen).toBe(false);
    provider.setContext({ ...context });
    await restored.updateComplete;
    expect(restored.assistantPanelOpen).toBe(false);
    window.dispatchEvent(new CustomEvent(CUSTODIAN_PANEL_TOGGLE_EVENT));
    await restored.updateComplete;
    expect(restored.assistantPanelOpen).toBe(true);
    provider.setContext({ ...context });
    await restored.updateComplete;
    expect(restored.assistantPanelOpen).toBe(true);
    await update(restored, { pageRouteId: "sessions" });
    expect(restored.assistantPanelOpen).toBe(true);
  });

  it("leaves a remembered sidebar closed on phone load and rotation without clearing it", async () => {
    vi.stubGlobal("innerWidth", 393);
    const key = "openclaw.custodian.panel.v1";
    const saved = JSON.stringify({ open: true });
    localStorage.setItem(key, saved);
    const { panel } = await mountPanel({ custodianSuppressed: false });
    expect(panel.assistantPanelOpen).toBe(false);
    vi.stubGlobal("innerWidth", 852);
    window.dispatchEvent(new Event("resize"));
    await update(panel, { pageRouteId: "sessions" });
    expect(panel.assistantPanelOpen).toBe(false);
    expect(localStorage.getItem(key)).toBe(saved);
  });

  it("restores both built-in sidebars on the right without replacing a plugin dock's saved layout", async () => {
    vi.stubGlobal("innerWidth", 1440);
    localStorage.setItem(
      "openclaw.custodian.panel.v1",
      JSON.stringify({ open: true, dock: "bottom", height: 350, width: 720 }),
    );
    const { panel, context, dom } = await mountPanel({ homeAvailable: true });
    expect(dom.query<HTMLElement>(".assistant-panel--right")?.style.width).toContain("400px");
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT, { open: true, dock: "bottom" });
    expect(dom.query(".assistant-panel--bottom")).toBeNull();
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

  it("drags only passive header chrome in Ask OpenClaw", async () => {
    const { panel, dom } = await mountPanel({ custodianSuppressed: false });
    await toggle(panel, CUSTODIAN_PANEL_TOGGLE_EVENT, { open: true });

    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { openclawWindowDrag: { postMessage } } });
    const cases = [
      [".assistant-panel-header", true],
      [".assistant-panel-title", true],
      [".assistant-panel-actions", true],
      [".assistant-panel-actions button:first-child", false],
      [".assistant-panel-actions button:first-child svg", false],
      ["openclaw-custodian-surface", false],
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

  it("updates mascot and dock ownership after source replacement", async () => {
    const { panel, context } = await mountPanel();
    const currentStore = new CustodianSessionStore();
    const currentContext = { ...context, assistantDock: new AssistantDock() };
    panel.context = currentContext;
    panel.store = currentStore;
    currentStore.messages = [
      { id: 1, role: "user", text: "Check this system", at: 1, question: null, step: null },
    ];
    panel.custodianSuppressed = false;
    panel.minimizeRequestId = 1;
    await panel.updateComplete;

    currentStore.sending = true;
    currentStore.setInput("status");
    await panel.updateComplete;

    expect(
      panel.querySelector<HTMLElement & { mood: string }>(".assistant-panel-title openclaw-mascot")
        ?.mood,
    ).toBe("thinking");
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
