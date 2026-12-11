/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../api/gateway.ts";
import type { AgentsListResult, GatewaySessionRow } from "../api/types.ts";
import { createSessionCapability } from "../lib/sessions/index.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { createGatewayHarness, mountSidebar } from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import "./app-sidebar.tsx";

const AGENTS: AgentsListResult = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender",
  agents: [
    { id: "main", name: "Harbor" },
    { id: "scout", name: "Scout" },
  ],
};

function homeRow(agentId: string, overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return {
    key: `agent:${agentId}:main`,
    agentId,
    sessionId: `session:${agentId}:main`,
    kind: "direct",
    updatedAt: 100,
    unread: false,
    ...overrides,
  };
}

function createAgentRequestMock(rowsByKey: Map<string, GatewaySessionRow>) {
  return vi.fn(async (method: string, params?: unknown) => {
    const query =
      params && typeof params === "object" ? (params as Record<string, unknown>) : undefined;
    if (method === "sessions.subscribe") {
      return { subscribed: true };
    }
    if (method === "sessions.groups.list") {
      return { names: [], groups: [], sectionOrder: [] };
    }
    if (method === "sessions.list") {
      const requestedAgent = typeof query?.agentId === "string" ? query.agentId : undefined;
      const rows = [...rowsByKey.values()].filter(
        (row) => !requestedAgent || row.agentId === requestedAgent,
      );
      return sessionsResult(rows, Date.now());
    }
    if (method === "agent.identity.get") {
      const id = typeof query?.agentId === "string" ? query.agentId : "main";
      return { agentId: id, name: id === "scout" ? "Scout" : "Harbor" };
    }
    throw new Error(`Unexpected Gateway request: ${method}`);
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("flags an inactive agent's unread Home reply on closed and open pickers after switching agents", async () => {
  const rowsByKey = new Map<string, GatewaySessionRow>([
    ["agent:main:main", homeRow("main", { updatedAt: 100, unread: false })],
    [
      "agent:scout:main",
      homeRow("scout", { updatedAt: 110, status: "running", hasActiveRun: true, unread: false }),
    ],
  ]);

  const gateway = createGatewayHarness(createTestGatewayClient(createAgentRequestMock(rowsByKey)));
  const sessions = createTestSessionCapability(gateway.gateway);
  const { sidebar, context } = await mountSidebar(gateway.gateway, sessions, "panel", AGENTS);
  const find = <T extends Element = Element>(selector: string) =>
    sidebar.querySelector<T>(selector);
  try {
    // 1. Start on Scout's Home while a reply is in flight.
    context.agentSelection.set("scout");
    sidebar.sessionKey = "agent:scout:main";
    sidebar.connected = true;
    await sessions.refresh({ agentId: "scout", force: true });
    await sidebar.updateComplete;

    // 2. Switch back to Harbor (triggers clearSessionCache on agent switch).
    context.agentSelection.set("main");
    sidebar.sessionKey = "agent:main:main";
    await sessions.refresh({ agentId: "main", force: true });
    await sidebar.updateComplete;

    expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).toBeNull();

    // 3. Scout's Home reply finishes in the background while the picker stays closed.
    const completedScoutHome = homeRow("scout", {
      updatedAt: 200,
      status: "done",
      hasActiveRun: false,
      unread: true,
      lastMessagePreview: "Background reply from Scout",
    });
    rowsByKey.set(completedScoutHome.key, completedScoutHome);
    gateway.publishEvent("sessions.changed", {
      sessionKey: completedScoutHome.key,
      agentId: "scout",
      phase: "end",
      ts: 200,
      session: completedScoutHome,
      ancestorSessions: [],
    });

    // Closed picker avatar must show the other-agent unread dot.
    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
    });

    // Active agent's flat list must stay scoped to Harbor (no Scout rows leaked into chip list).
    expect(sidebar.querySelectorAll(".sidebar-recent-session")).toHaveLength(0);

    // 4. Open the picker and verify Scout's entry shows an unread dot.
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    const scoutEntry = find<HTMLElement>('[data-value="agent:scout"]');
    const harborEntry = find<HTMLElement>('[data-value="agent:main"]');
    expect(
      scoutEntry?.querySelector(".sidebar-agent-menu__agent-status .session-unread-dot"),
    ).not.toBeNull();
    expect(
      harborEntry?.querySelector(".sidebar-agent-menu__agent-status .session-unread-dot"),
    ).toBeNull();

    // 5. Once Scout's Home is read, both open and closed picker dots clear.
    const readScoutHome = { ...completedScoutHome, updatedAt: 300, unread: false, lastReadAt: 300 };
    rowsByKey.set(readScoutHome.key, readScoutHome);
    gateway.publishEvent("sessions.changed", {
      sessionKey: readScoutHome.key,
      agentId: "scout",
      reason: "patch",
      ts: 300,
      session: readScoutHome,
      ancestorSessions: [],
    });

    await vi.waitFor(() => {
      expect(
        find<HTMLElement>('[data-value="agent:scout"]')?.querySelector(
          ".sidebar-agent-menu__agent-status .session-unread-dot",
        ),
      ).toBeNull();
    });
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).toBeNull();
  } finally {
    sessions.dispose();
  }
});

it("flags an unvisited inactive agent on background completion and clears on delete", async () => {
  const rowsByKey = new Map<string, GatewaySessionRow>([
    ["agent:main:main", homeRow("main", { updatedAt: 100, unread: false })],
  ]);

  const gateway = createGatewayHarness(createTestGatewayClient(createAgentRequestMock(rowsByKey)));
  const sessions = createTestSessionCapability(gateway.gateway);
  const { sidebar } = await mountSidebar(gateway.gateway, sessions, "panel", AGENTS);
  const find = <T extends Element = Element>(selector: string) =>
    sidebar.querySelector<T>(selector);
  try {
    sidebar.sessionKey = "agent:main:main";
    sidebar.connected = true;
    await sessions.refresh({ agentId: "main", force: true });
    await sidebar.updateComplete;

    expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).toBeNull();

    const scoutReply = homeRow("scout", {
      updatedAt: 250,
      unread: true,
      lastMessagePreview: "Unvisited Scout reply",
    });
    gateway.publishEvent("sessions.changed", {
      sessionKey: scoutReply.key,
      agentId: "scout",
      phase: "end",
      ts: 250,
      session: scoutReply,
    });

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
    });

    // Deleting the unread session clears the indicator.
    gateway.publishEvent("sessions.changed", {
      sessionKey: scoutReply.key,
      sessionId: scoutReply.sessionId,
      agentId: "scout",
      reason: "delete",
      ts: 300,
    });

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).toBeNull();
    });
  } finally {
    sessions.dispose();
  }
});

it("retains an inactive agent's already-unread session across agent switches", async () => {
  const rowsByKey = new Map<string, GatewaySessionRow>([
    ["agent:main:main", homeRow("main", { updatedAt: 100, unread: false })],
    ["agent:scout:main", homeRow("scout", { updatedAt: 110, unread: false })],
    [
      "agent:scout:work",
      {
        key: "agent:scout:work",
        agentId: "scout",
        sessionId: "session:scout:work",
        kind: "direct",
        label: "Scout task",
        updatedAt: 120,
        unread: true,
      },
    ],
  ]);

  let releaseHarborList: (() => void) | null = null;
  let holdNextHarborList = false;
  const baseRequest = createAgentRequestMock(rowsByKey);
  const requestMock = vi.fn(async (method: string, params?: unknown) => {
    const agentId = (params as { agentId?: string } | undefined)?.agentId;
    if (method === "sessions.list" && agentId === "main" && holdNextHarborList) {
      holdNextHarborList = false;
      await new Promise<void>((resolve) => {
        releaseHarborList = resolve;
      });
    }
    return await baseRequest(method, params);
  });

  const gateway = createGatewayHarness(createTestGatewayClient(requestMock));
  let selectedAgentId: string | null = "scout";
  const selectionListeners = new Set<() => void>();
  const selection = {
    get state() {
      return { selectedId: selectedAgentId };
    },
    subscribe(listener: () => void) {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
  };
  const setSelectedAgent = (nextId: string) => {
    selectedAgentId = nextId;
    for (const listener of selectionListeners) {
      listener();
    }
  };
  const sessions = createSessionCapability(gateway.gateway, selection);
  const { sidebar, context } = await mountSidebar(gateway.gateway, sessions, "panel", AGENTS);
  const find = <T extends Element = Element>(selector: string) =>
    sidebar.querySelector<T>(selector);
  try {
    context.agentSelection.set("scout");
    sidebar.sessionKey = "agent:scout:main";
    sidebar.connected = true;
    await sessions.refresh({ agentId: "scout", force: true });
    await sidebar.updateComplete;

    // Switching away synchronously retires presentation.result to null before Harbor loads.
    // Scout's already-unread session must remain flagged both during and after the switch.
    holdNextHarborList = true;
    setSelectedAgent("main");
    context.agentSelection.set("main");
    sidebar.sessionKey = "agent:main:main";
    const harborRefresh = sessions.refresh({ agentId: "main", force: true });

    await vi.waitFor(() => {
      expect(sessions.presentation.result).toBeNull();
      expect(releaseHarborList).not.toBeNull();
    });
    await sidebar.updateComplete;
    expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();

    releaseHarborList!();
    await harborRefresh;
    await sidebar.updateComplete;

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
    });

    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    expect(
      find<HTMLElement>('[data-value="agent:scout"]')?.querySelector(
        ".sidebar-agent-menu__agent-status .session-unread-dot",
      ),
    ).not.toBeNull();
  } finally {
    sessions.dispose();
  }
});

it("ignores Dock sessions when tracking inactive agent unread rows", async () => {
  const rowsByKey = new Map<string, GatewaySessionRow>([
    ["agent:main:main", homeRow("main", { updatedAt: 100, unread: false })],
  ]);

  const gateway = createGatewayHarness(createTestGatewayClient(createAgentRequestMock(rowsByKey)));
  const sessions = createTestSessionCapability(gateway.gateway);
  const { sidebar } = await mountSidebar(gateway.gateway, sessions, "panel", AGENTS);
  const find = <T extends Element = Element>(selector: string) =>
    sidebar.querySelector<T>(selector);
  try {
    sidebar.sessionKey = "agent:main:main";
    sidebar.connected = true;
    await sessions.refresh({ agentId: "main", force: true });
    await sidebar.updateComplete;

    // A Dock session for an inactive agent must not trigger closed or open picker unread dots.
    const dockScoutRow: GatewaySessionRow = {
      key: "agent:scout:dock:1",
      agentId: "scout",
      sessionId: "session:scout:dock:1",
      kind: "direct",
      isDock: true,
      updatedAt: 250,
      unread: true,
      lastMessagePreview: "Dock-only reply",
    };
    gateway.publishEvent("sessions.changed", {
      sessionKey: dockScoutRow.key,
      agentId: "scout",
      phase: "end",
      ts: 250,
      session: dockScoutRow,
      ancestorSessions: [],
    });
    await sidebar.updateComplete;

    expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).toBeNull();
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    expect(
      find<HTMLElement>('[data-value="agent:scout"]')?.querySelector(
        ".sidebar-agent-menu__agent-status .session-unread-dot",
      ),
    ).toBeNull();
  } finally {
    sessions.dispose();
  }
});

it("reconciles inactive agent unread rows after a same-client disconnect and reconnect", async () => {
  const rowsByKey = new Map<string, GatewaySessionRow>([
    ["agent:main:main", homeRow("main", { updatedAt: 100, unread: false })],
    ["agent:scout:main", homeRow("scout", { updatedAt: 110, unread: true })],
  ]);

  const gateway = createGatewayHarness(createTestGatewayClient(createAgentRequestMock(rowsByKey)));
  const sessions = createTestSessionCapability(gateway.gateway);
  const { sidebar, context } = await mountSidebar(gateway.gateway, sessions, "panel", AGENTS);
  const find = <T extends Element = Element>(selector: string) =>
    sidebar.querySelector<T>(selector);
  try {
    context.agentSelection.set("scout");
    sidebar.sessionKey = "agent:scout:main";
    sidebar.connected = true;
    await sessions.refresh({ agentId: "scout", force: true });
    await sidebar.updateComplete;

    context.agentSelection.set("main");
    sidebar.sessionKey = "agent:main:main";
    await sessions.refresh({ agentId: "main", force: true });
    await sidebar.updateComplete;

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
    });

    // 1. Reconnect while Scout is STILL unread: dot must reconcile back on closed and open pickers.
    gateway.publish({ phase: "reconnecting" });
    await sidebar.updateComplete;
    gateway.publish({ phase: "connected" });
    await sidebar.updateComplete;

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
    });
    expect(sidebar.querySelectorAll(".sidebar-recent-session")).toHaveLength(0);
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    expect(
      find<HTMLElement>('[data-value="agent:scout"]')?.querySelector(
        ".sidebar-agent-menu__agent-status .session-unread-dot",
      ),
    ).not.toBeNull();
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;

    // 2. Reconnect after Scout was read on another client while offline: dot must clear.
    rowsByKey.set("agent:scout:main", homeRow("scout", { updatedAt: 300, unread: false }));
    gateway.publish({ phase: "reconnecting" });
    await sidebar.updateComplete;
    gateway.publish({ phase: "connected" });
    await sidebar.updateComplete;

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).toBeNull();
    });
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    expect(
      find<HTMLElement>('[data-value="agent:scout"]')?.querySelector(
        ".sidebar-agent-menu__agent-status .session-unread-dot",
      ),
    ).toBeNull();
  } finally {
    sessions.dispose();
  }
});

it("recovers inactive agent unread dots when a post-reconnect read fails with a retryable error", async () => {
  const rowsByKey = new Map<string, GatewaySessionRow>([
    ["agent:main:main", homeRow("main", { updatedAt: 100, unread: false })],
    ["agent:scout:main", homeRow("scout", { updatedAt: 110, unread: true })],
  ]);
  let failNextScoutList = false;
  const baseRequest = createAgentRequestMock(rowsByKey);
  const request = vi.fn(async (method: string, params?: unknown) => {
    const query =
      params && typeof params === "object" ? (params as Record<string, unknown>) : undefined;
    if (method === "sessions.list" && query?.agentId === "scout" && failNextScoutList) {
      failNextScoutList = false;
      throw new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Agent is preparing its database",
        retryable: true,
        retryAfterMs: 25,
        details: { code: "agent-database-inspection-pending", agentId: "scout" },
      });
    }
    return baseRequest(method, params);
  });

  const gateway = createGatewayHarness(createTestGatewayClient(request));
  const sessions = createTestSessionCapability(gateway.gateway);
  const { sidebar, context } = await mountSidebar(gateway.gateway, sessions, "panel", AGENTS);
  const find = <T extends Element = Element>(selector: string) =>
    sidebar.querySelector<T>(selector);
  try {
    context.agentSelection.set("scout");
    sidebar.sessionKey = "agent:scout:main";
    sidebar.connected = true;
    await sessions.refresh({ agentId: "scout", force: true });
    await sidebar.updateComplete;

    context.agentSelection.set("main");
    sidebar.sessionKey = "agent:main:main";
    await sessions.refresh({ agentId: "main", force: true });
    await sidebar.updateComplete;

    await vi.waitFor(() => {
      expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
    });

    failNextScoutList = true;
    gateway.publish({ phase: "reconnecting" });
    await sidebar.updateComplete;
    gateway.publish({ phase: "connected" });
    await sidebar.updateComplete;

    await vi.waitFor(
      () => {
        expect(find(".sidebar-agent-card__avatar .sidebar-agent-card__menu-unread")).not.toBeNull();
      },
      { timeout: 3000 },
    );
    find<HTMLButtonElement>(".sidebar-agent-card__main")?.click();
    await sidebar.updateComplete;
    expect(
      find<HTMLElement>('[data-value="agent:scout"]')?.querySelector(
        ".sidebar-agent-menu__agent-status .session-unread-dot",
      ),
    ).not.toBeNull();
  } finally {
    sessions.dispose();
  }
});
