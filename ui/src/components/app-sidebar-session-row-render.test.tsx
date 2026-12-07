/* @vitest-environment jsdom */

import type { JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { createTestSessionCapability } from "../lib/sessions/session-capability.test-support.ts";
import {
  createContext,
  createGatewayHarness,
  createSessions,
  mountSidebarContext,
} from "../test-helpers/app-sidebar.ts";
import "../test-helpers/app-sidebar-suite.ts";
import { domProbe } from "../test-helpers/dom-probe.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { sidebarBootSnapshot } from "../test-helpers/sidebar-boot-snapshot.test-support.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { AppSidebarOnline } from "./app-sidebar-online.tsx";
import { renderSidebarAgentCard, SidebarNewSessionAction } from "./app-sidebar-render.tsx";
import { projectSidebarSession } from "./app-sidebar-session-navigation.test-support.ts";
import { renderSessionTree as SessionTree } from "./app-sidebar-session-row-render.tsx";
import { projectSessionTree } from "./app-sidebar-session-tree.ts";
import { AppSidebarOwner, type AppSidebarElement } from "./app-sidebar.tsx";
import { resolveSidebarSessionRowSubtitle } from "./session-row-subtitle.ts";
import {
  parseSidebarSnapshot,
  restoreSnapshotSession,
  snapshotSessions,
  type SidebarSnapshotModel,
} from "./sidebar-snapshot-model.ts";
import { installTitleTooltips } from "./tooltip-title.ts";

const emptySnapshot: SidebarSnapshotModel = {
  ...sidebarBootSnapshot(null),
  mode: "chip",
  brand: { name: "Harbor", avatar: null, icon: "claw", environment: null },
};

function createHost(mode: "chip" | "roster" = "roster", snapshot?: Partial<SidebarSnapshotModel>) {
  const gateway = createGatewayHarness(createTestGatewayClient(async () => ({})));
  const context = createContext(gateway.gateway, createSessions("main", []));
  const container = document.createElement("div");
  const props = document.createElement("openclaw-app-sidebar") as AppSidebarElement;
  props.sidebarAgentsMode = mode;
  const host = new AppSidebarOwner(context, props);
  host.sessionPullRequests = {
    summary: (_sessionKey, _worktreeId, initial) => initial,
    count: () => undefined,
  };
  host.sessionOwnershipVisibility = { filters: true, avatars: true };
  document.body.append(container);
  if (snapshot) {
    host.restoreSidebarSnapshot({ ...emptySnapshot, ...snapshot });
  }
  return { host, container, context, gateway, dom: domProbe(container) };
}

function mountRow(
  fields: Partial<GatewaySessionRow>,
  presentation: Partial<ReturnType<typeof projectSidebarSession>> = {},
  options: Pick<Parameters<typeof SessionTree>[0], "icon"> = {},
) {
  const fixture = createHost("chip");
  const session = {
    ...projectSidebarSession({ key: "agent:main:thread", ...fields }),
    ...presentation,
  };
  const [current, setCurrent] = createSignal(session);
  mountSolid(() => <SessionTree host={fixture.host} session={current()} {...options} />, {
    container: fixture.container,
  });
  return { ...fixture, session, current, setCurrent };
}

async function createCachedHost() {
  const gateway = createGatewayHarness(createTestGatewayClient(async () => ({})));
  gateway.publish({ client: null, phase: "connecting", hello: null });
  const context = createContext(gateway.gateway, createSessions("main", []));
  const { sidebar: host } = await mountSidebarContext(context);
  return { host, context, dom: domProbe(host) };
}

function observeHost(host: AppSidebarOwner) {
  const [revision, setRevision] = createSignal(0);
  const observedHost = new Proxy(host, {
    get(target, key, receiver) {
      revision();
      return Reflect.get(target, key, receiver);
    },
  });
  return {
    host: observedHost,
    track: () => {
      revision();
    },
    update: () => {
      setRevision((value) => value + 1);
      flush();
    },
  };
}

function mountObservedHost(
  host: AppSidebarOwner,
  container: HTMLElement,
  view: (host: AppSidebarOwner) => JSX.Element,
) {
  const observed = observeHost(host);
  mountSolid(() => view(observed.host), { container });
  return observed.update;
}

it("keeps ordinary child-load retries for folded children when expanded", async () => {
  const key = "agent:main:thread";
  const folded = "agent:main:subagent:research";
  const child = {
    ...projectSidebarSession({ key: "agent:main:notes", label: "Research notes" }),
    isChild: true,
  };
  const { host, container, current, setCurrent } = mountRow(
    { key },
    {
      children: [child],
      childSessionKeys: [child.key],
      childLoadParentKeys: [key, folded],
    },
  );
  host.sessionData.childSessionErrorsByParent = new Map([
    [key, "Could not load child chats"],
    [folded, "Could not load child chats"],
  ]);
  const retry = vi.spyOn(host.sessionData, "retryChildSessions").mockImplementation(() => {});
  const button = (parentKey: string) =>
    container.querySelector<HTMLButtonElement>(`[data-retry-child-sessions="${parentKey}"]`);
  await waitForSolid(() => expect(button(key)).toBeNull());
  expect(button(folded)).toBeNull();
  host.sessionProjection.children.toggle(key);
  setCurrent({ ...current() });
  await waitForSolid(() => expect(button(folded)).not.toBeNull());
  expect(button(key)).not.toBeNull();
  button(folded)!.click();
  expect(retry).toHaveBeenCalledWith(folded);
});

it("reports a collapsed failed child load only when it could hide a visible child", async () => {
  const key = "agent:main:thread";
  const { host, container } = createHost("chip");
  host.sessionData.childSessionErrorsByParent = new Map([[key, "Could not load child chats"]]);
  // Every child is a folded subagent, so the row has nothing to disclose.
  const folded = {
    ...projectSidebarSession({ key }),
    children: [],
    childSessionKeys: [],
    childLoadParentKeys: [key],
  };
  const [current, setCurrent] = createSignal<ReturnType<typeof projectSidebarSession>>(folded);
  mountSolid(() => <SessionTree host={host} session={current()} />, { container });
  const error = () => container.querySelector(`[data-child-session-error="${key}"]`);
  await waitForSolid(() => expect(container.querySelector(".sidebar-session-tree")).not.toBeNull());
  expect(error()).toBeNull();
  setCurrent({ ...folded, involvementParentKeys: [key] });
  await waitForSolid(() => expect(error()).not.toBeNull());
});

it("paints the restored roster and workspace before live data arrives", async () => {
  const { host, dom } = await createCachedHost();
  host.sidebarAgentsMode = "roster";
  host.sidebarLiveActivity = false;

  host.restoreSidebarSnapshot({
    ...emptySnapshot,
    mode: "roster",
    cards: [{ id: "main", name: "Harbor", mainKey: "agent:main:main", textAvatar: "⚓" }],
  });
  host.invalidate();
  await host.updateComplete;
  await import("./sidebar-agent-roster.tsx");
  await waitForSolid(() =>
    expect(
      dom.present('aside[data-snapshot-state="cached"]', "openclaw-sidebar-agent-roster"),
    ).toEqual([true, true]),
  );
  await waitForSolid(() => expect(dom.text('[data-agent-group="main"]')).toContain("Harbor"));
  expect(dom.query('[data-avatar="⚓"]')).not.toBeNull();
});

it("keeps cached agent rows while the live roster settles", async () => {
  const key = "agent:main:dashboard:cedar";
  const list = createDeferred<SessionsListResult>();
  const requested = createDeferred();
  const gateway = createGatewayHarness(
    createTestGatewayClient(async (method, params) => {
      if (method === "sessions.list") {
        if ((params as { archived?: string }).archived === "all") {
          requested.resolve();
          return list.promise;
        }
        return { ts: 1, path: "", count: 0, defaults: {}, sessions: [] };
      }
      if (method === "sessions.groups.list") {
        return { groups: [], sectionOrder: [] };
      }
      if (method === "sessions.subscribe") {
        return { subscribed: true };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }),
  );
  const sessions = createTestSessionCapability(gateway.gateway);
  await sessions.refresh({ agentId: "main" });
  const context = createContext(
    gateway.gateway,
    sessions,
    makeBootRoster({
      agents: [{ id: "main", name: "Harbor", identity: { emoji: "⚓" } }],
    }),
  );
  const store = rosterActivityStore(context);
  const { sidebar: host } = await mountSidebarContext(context);
  host.sidebarAgentsMode = "roster";
  host.connected = true;
  host.sidebarLiveActivity = false;
  await requested.promise;
  await host.updateComplete;
  const saved = snapshotSessions([projectSidebarSession({ key, label: "Cedar" })]);
  host.restoreSidebarSnapshot({
    ...emptySnapshot,
    mode: "roster",
    sections: [
      {
        id: "agent:main:recent",
        rows: saved,
        totalRowCount: 1,
        visibleRowCount: 1,
        visibleLimit: 10,
        collapsedVisibleRowCount: 1,
        renderHeader: false,
      },
    ],
    cards: [{ id: "main", name: "Harbor", mainKey: "agent:main:main", textAvatar: "⚓" }],
  });
  host.invalidate();
  await host.updateComplete;
  const agentIds = () =>
    [...host.querySelectorAll(".sidebar-agent-roster__row[data-agent-id]")].map((row) =>
      row.getAttribute("data-agent-id"),
    );
  const sessionRows = () =>
    host.querySelectorAll(`[data-agent-group="main"] [data-session-key="${key}"]`);
  await waitForSolid(() => expect(agentIds()).toEqual(["main"]));
  expect(sessionRows()).toHaveLength(1);
  const samples: Array<Array<string | null>> = [];
  const sample = () => samples.push(agentIds());
  const observer = new MutationObserver(sample);
  observer.observe(host.hostElement, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  sample();
  list.resolve({
    ts: 1,
    path: "",
    count: 1,
    defaults: { model: null, modelProvider: null, contextTokens: null },
    sessions: [{ key, kind: "direct", label: "Cedar", updatedAt: 1 }],
  });
  await store.refresh();
  await waitForSolid(() =>
    expect(host.querySelector('aside[data-snapshot-state="live"]')).not.toBeNull(),
  );
  observer.disconnect();
  sample();
  expect(host.querySelector('aside[data-snapshot-state="live"]')).not.toBeNull();
  for (const agents of samples) {
    expect(agents).toEqual(["main"]);
  }
  expect(sessionRows()).toHaveLength(1);
});

it("keeps a session with only background processes idle", () => {
  const { dom, session, setCurrent } = mountRow({ backgroundProcessCount: 1, icon: "book" });
  const indicator = () => dom.query('.session-glyph__ring[role="img"]');
  expect(indicator()).toBeNull();
  setCurrent({ ...session, hasActiveRun: true, isRunVisuallyActive: true });
  flush();
  expect(indicator()?.getAttribute("aria-label")).toBe("Active run");
});

it.each([undefined, 1])(
  "preserves the Subagents working leading ring with background count %s",
  (backgroundProcessCount) => {
    const { dom, session, setCurrent } = mountRow(
      { icon: "book", unread: true, backgroundProcessCount },
      { runningChildCount: 1 },
    );
    const ring = () => dom.query('.sidebar-session-indicator [role="img"]');
    expect(ring()?.getAttribute("aria-label")).toBe("Subagents working");
    expect(dom.query('.session-row-aside [aria-label="Subagents working"]')).toBeNull();
    expect(dom.all('[aria-label="Unread"]')).toHaveLength(0);
    expect(dom.query(".sidebar-recent-session__link")?.getAttribute("aria-describedby")).toContain(
      "state",
    );

    setCurrent({ ...session, hasActiveRun: true, isRunVisuallyActive: true, status: "running" });
    flush();
    expect(ring()?.getAttribute("aria-label")).toBe("Active run");

    setCurrent({ ...session, hasActiveRun: true, isRunVisuallyActive: true, status: "queued" });
    flush();
    expect(ring()?.getAttribute("aria-label")).toBe("Subagents working");
    expect(ring()?.classList.contains("session-glyph__ring--queued")).toBe(false);
  },
);

it("adds a ring for accepted child waits, not just busy visible descendants", () => {
  const { dom, session, setCurrent } = mountRow(
    { icon: "book", unread: true },
    {
      runningChildCount: 1,
      childSessionKeys: ["agent:main:child"],
      subagentSummary: { runningChildCount: 0, attention: { kind: "none" } },
    },
  );
  expect(dom.query(".sidebar-session-indicator .session-glyph__ring")).toBeNull();
  expect(dom.query(".sidebar-child-session-toggle .session-run-spinner")).toBeNull();
  expect(dom.all('[aria-label="Unread"]')).toHaveLength(1);
  expect(dom.query(".sidebar-recent-session__link")?.getAttribute("aria-describedby")).toBeNull();

  const ring = () => dom.query(".sidebar-session-indicator .session-glyph__ring");
  setCurrent({ ...session, yieldWaitReasons: ["children", "background-command"] });
  flush();
  expect(ring()?.getAttribute("aria-label")).toBe("Waiting for subagents");
  expect(dom.all(".sidebar-session-indicator .session-glyph__ring")).toHaveLength(1);
  setCurrent({ ...session, yieldWaitReasons: ["background-command"] });
  flush();
  expect(ring()?.getAttribute("aria-label")).toBe("Waiting for a background command");
  setCurrent({ ...session, yieldWaitReasons: ["message"] });
  flush();
  expect(ring()).toBeNull();
  expect(dom.query('[aria-label="Waiting for a message"]')).not.toBeNull();
  setCurrent({ ...session, hasActiveRun: true, isRunVisuallyActive: true, status: "running" });
  flush();
  expect(ring()?.getAttribute("aria-label")).toBe("Active run");
  expect(dom.query('[aria-label="Waiting for a message"]')).toBeNull();
});

const unreadBranch = {
  lead: "agent:main:dashboard:lead",
  helper: "agent:main:dashboard:helper",
  run: "agent:main:subagent:worker",
  helperRun: "agent:main:subagent:helper-worker",
};

function projectUnreadBranch(fields: Record<string, Partial<GatewaySessionRow>>) {
  const { lead, helper, run, helperRun } = unreadBranch;
  const row = (key: string, spawnedBy?: string, childSessions?: string[]): GatewaySessionRow =>
    Object.assign({ key, kind: "direct", updatedAt: 1, spawnedBy, childSessions }, fields[key]);
  const parent = { ...row(lead, undefined, [helper, run]), label: "Lead" };
  const rows = [parent, row(helper, lead, [helperRun]), row(run, lead), row(helperRun, helper)];
  const [root] = projectSessionTree({
    roots: [parent],
    rowsByKey: new Map(rows.map((entry) => [entry.key, entry])),
    loadingChildKeys: new Set(),
    resolveAttention: () => ({ kind: "none" }),
    toSidebarSession: (entry) => projectSidebarSession(entry),
  });
  return root!;
}

it("marks a collapsed parent when a finished visible child is unread", () => {
  const { lead, helper, run } = unreadBranch;
  const tree = projectUnreadBranch;
  const { host, container, dom } = createHost("chip");
  const [current, setCurrent] = createSignal(tree({ [run]: { unread: true, status: "done" } }));
  const update = mountObservedHost(host, container, (observed) => (
    <SessionTree host={observed} session={current()} />
  ));
  const toggle = () => dom.query<HTMLButtonElement>(`[data-child-session-toggle="${lead}"]`)!;
  const dot = () => toggle().querySelector(".session-unread-dot");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(dot()).toBeNull();

  setCurrent(tree({ [helper]: { unread: true, status: "done" } }));
  flush();
  expect(dot()).not.toBeNull();
  expect(toggle().getAttribute("aria-label")).toBe("Show 1 child sessions for Lead, 1 unread");

  toggle().click();
  update();
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(dot()).toBeNull();
  expect(dom.query(`[data-session-key="${helper}"] .session-unread-dot`)).not.toBeNull();
});

it.each<[string, Record<string, Partial<GatewaySessionRow>>]>([
  ["running hidden work", { [unreadBranch.helperRun]: { hasActiveRun: true, status: "running" } }],
  ["an accepted child wait", { [unreadBranch.helper]: { yieldWaitReasons: ["children"] } }],
  [
    "an accepted background-command wait",
    { [unreadBranch.helper]: { yieldWaitReasons: ["background-command"] } },
  ],
])("leaves a collapsed parent unmarked while its unread child shows %s", (_state, fields) => {
  const { lead, helper } = unreadBranch;
  const unreadHelper = { unread: true, status: "done" as const };
  const session = projectUnreadBranch({
    ...fields,
    [helper]: { ...unreadHelper, ...fields[helper] },
  });
  const { host, container, dom } = createHost("chip");
  const update = mountObservedHost(host, container, (observed) => (
    <SessionTree host={observed} session={session} />
  ));
  const toggle = () => dom.query<HTMLButtonElement>(`[data-child-session-toggle="${lead}"]`)!;
  expect(toggle().querySelector(".session-unread-dot")).toBeNull();
  expect(toggle().getAttribute("aria-label")).toBe("Show 1 child sessions for Lead");

  toggle().click();
  update();
  expect(dom.query(`[data-session-key="${helper}"] .session-unread-dot`)).toBeNull();
});

it.each(["owner", "icon"] as const)(
  "retains %s artwork and actions when live rows republish unchanged presentation",
  (kind) => {
    const { dom, session, current, setCurrent } = mountRow({
      label: "Research",
      color: "blue",
      unread: true,
      icon: kind === "icon" ? "book" : undefined,
      owner: { actor: { type: "human", id: "ada", label: "Ada" } },
    });
    const chip = dom.query("openclaw-session-owner-chip");
    flush();
    const content = dom.query(".session-glyph__content")!;
    const artwork = content.firstElementChild;
    const graphic = content.querySelector<HTMLElement>(".session-css-icon");
    const initialGraphic = graphic?.style.maskImage;
    const archive = dom.query("[data-sidebar-session-archive]")!;
    const archiveIcon = archive.querySelector("svg");
    const pin = dom.query<HTMLButtonElement>("[data-sidebar-session-pin]")!;
    expect(pin.disabled).toBe(false);
    const row = dom.query(".sidebar-recent-session")!;
    const observer = new MutationObserver(() => {});
    observer.observe(content, { childList: true });
    observer.observe(dom.query(".session-row-actions")!, {
      childList: true,
      subtree: true,
      attributes: true,
    });
    observer.observe(row, { attributes: true, attributeFilter: ["style"] });
    onTestFinished(() => observer.disconnect());

    setCurrent({ ...session, updatedAt: 2, owner: { ...session.owner! } });
    flush();
    expect(observer.takeRecords()).toHaveLength(0);
    expect(dom.query(".session-glyph__content")).toBe(content);
    expect(content.firstElementChild).toBe(artwork);
    expect(archive.querySelector("svg")).toBe(archiveIcon);

    setCurrent({
      ...current(),
      archived: true,
      icon: kind === "icon" ? "bot" : undefined,
      owner: { actor: { type: "human", id: "ada", label: "Ada renamed" } },
    });
    flush();
    expect(pin.disabled).toBe(true);
    expect(archive.getAttribute("aria-label")).toBe("Restore session: Research");
    expect(archive.querySelector("svg")).toBe(archiveIcon);
    expect(content.firstElementChild).toBe(artwork);
    if (kind === "owner") {
      expect(chip?.querySelector(".session-owner-chip")?.getAttribute("aria-label")).toContain(
        "Ada renamed",
      );
    } else {
      expect(content.querySelector(".session-css-icon")).toBe(graphic);
      expect(graphic?.style.maskImage).not.toBe(initialGraphic);
    }
  },
);

it("materializes the archive hint on hover without changing the action name", () => {
  vi.useFakeTimers();
  onTestFinished(installTitleTooltips(document));
  const { host, container, dom } = createHost();
  const session = projectSidebarSession({ key: "agent:main:thread", label: "Research" });
  mountSolid(() => <SessionTree host={host} session={session} />, { container });
  const archive = dom.query<HTMLButtonElement>("[data-sidebar-session-archive]")!;
  const name = archive.getAttribute("aria-label");
  const hint = archive.title;
  expect(hint).not.toBe("");
  expect(dom.query("openclaw-tooltip")).toBeNull();

  archive.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  const tooltip = document.querySelector("openclaw-tooltip");
  expect(tooltip?.content).toBe(hint);
  expect(archive.getAttribute("aria-label")).toBe(name);
});

it("renders the saved chip identity before agent discovery without reviving another agent's chip", async () => {
  const { host, container, context, dom } = createHost("chip");
  host.sessionKey = "agent:main:thread";
  expect(host.activeChipAgent().agent).toBeUndefined();
  host.restoreSidebarSnapshot({
    ...emptySnapshot,
    brand: { ...emptySnapshot.brand, agentId: "main", name: "Harbor", textAvatar: "⚓" },
  });
  const update = mountObservedHost(host, container, renderSidebarAgentCard);
  const card = dom.query("openclaw-sidebar-agent-card");
  expect(card).not.toBeNull();
  await waitForSolid(() => {
    expect(dom.query(".sidebar-workspace-header")).toBeNull();
    expect(card!.querySelector(".sidebar-agent-card__main")?.getAttribute("aria-label")).toContain(
      "Harbor",
    );
    expect(card!.querySelector("[data-avatar='⚓']")).not.toBeNull();
  });
  expect(dom.query("openclaw-tooltip")).toBeNull();
  host.sessionKey = "agent:other:thread";
  context.agentSelection.set("other");
  update();
  expect(dom.query("openclaw-sidebar-agent-card")).toBeNull();
  expect(dom.query(".sidebar-workspace-header")).not.toBeNull();
  expect(dom.query("openclaw-tooltip")).toBeNull();
});

it("keeps the rendered preview slot after caching without restoring live run authority", () => {
  const { host, container, dom } = createHost("chip");
  host.sessionsShowPreview = true;
  const session = projectSidebarSession({
    key: "agent:main:thread",
    lastMessagePreview: "The report is ready for review.",
  });
  const [current, setCurrent] = createSignal(session);
  const update = mountObservedHost(host, container, (observedHost) => (
    <SessionTree host={observedHost} session={current()} />
  ));
  expect(dom.text(".sidebar-recent-session__subtitle")).toBe("The report is ready for review.");
  const [cached] = snapshotSessions([session], (row) => ({
    snapshotSubtitle: resolveSidebarSessionRowSubtitle(host, row),
  }));
  host.sidebarSnapshot = parseSidebarSnapshot({ ...emptySnapshot, pinnedSessions: [cached] });
  expect(host.sidebarSnapshot).not.toBeNull();
  const restored = restoreSnapshotSession(host.sidebarSnapshot!.pinnedSessions[0]!);
  setCurrent(restored);
  update();
  expect(dom.text(".sidebar-recent-session__subtitle")).toBe("The report is ready for review.");
  expect(dom.query(".sidebar-recent-session--single-line")).toBeNull();
  host.releaseSidebarSnapshot();
  update();
  expect(dom.text(".sidebar-recent-session__subtitle")).toBe("The report is ready for review.");
  expect([restored.hasActiveRun, restored.attention]).toEqual([false, { kind: "none" }]);
  expect(
    dom.all("[data-sidebar-session-pin]:enabled, [data-sidebar-session-archive]:enabled"),
  ).toHaveLength(0);
});

it.each([
  { name: "a cached preview", savedPreview: "Saved preview" },
  { name: "a cached row without a preview", savedPreview: undefined },
])("replaces $name with the live preview when the session list arrives", ({ savedPreview }) => {
  const { host, container, dom } = createHost("chip");
  host.sessionsShowPreview = true;
  const key = "agent:main:thread";
  const saved = projectSidebarSession({ key, lastMessagePreview: savedPreview });
  const [cached] = snapshotSessions([saved], (row) => ({
    snapshotSubtitle: resolveSidebarSessionRowSubtitle(host, row),
  }));
  const [current, setCurrent] = createSignal(restoreSnapshotSession(cached!));
  const update = mountObservedHost(host, container, (observedHost) => (
    <SessionTree host={observedHost} session={current()} />
  ));
  expect(dom.query(".sidebar-recent-session__subtitle")?.textContent?.trim()).toBe(savedPreview);
  setCurrent(projectSidebarSession({ key, lastMessagePreview: "Live preview" }));
  update();
  expect(dom.text(".sidebar-recent-session__subtitle")).toBe("Live preview");
});

it.each([
  {
    name: "connected with creation access",
    connected: true,
    methods: ["sessions.create"],
    scopes: ["operator.sessions.write"],
    allowed: true,
  },
  {
    name: "disconnected",
    connected: false,
    methods: ["sessions.create"],
    scopes: ["operator.sessions.write"],
    allowed: false,
  },
  {
    name: "read-only",
    connected: true,
    methods: ["sessions.create"],
    scopes: ["operator.read"],
    allowed: false,
  },
  {
    name: "creation unavailable",
    connected: true,
    methods: [],
    scopes: ["operator.sessions.write"],
    allowed: false,
  },
])(
  "uses live New session access while cached row actions stay disabled: $name",
  ({ connected, methods, scopes, allowed }) => {
    const { host, container, gateway, dom } = createHost("chip", {});
    host.connected = connected;
    gateway.publish({
      phase: connected ? "connected" : "reconnecting",
      hello: gatewayHelloForMethods([...methods, "sessions.patch"], scopes),
    });
    const open = vi.fn();
    host.onOpenNewSession = open;
    const row = restoreSnapshotSession({
      key: "agent:main:cached",
      label: "Cached session",
      pinned: false,
      isChild: false,
      children: [],
    });
    mountObservedHost(host, container, (observedHost) => (
      <>
        <SidebarNewSessionAction host={observedHost} class="sidebar-new-session" />
        <SessionTree host={observedHost} session={row} />
      </>
    ));
    const create = dom.query<HTMLAnchorElement>(".sidebar-new-session")!;
    expect(create.getAttribute("href")).toBe(allowed ? "/new?agent=main" : null);
    expect(create.getAttribute("aria-disabled")).toBe(allowed ? null : "true");
    create.click();
    expect(open).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) {
      expect(open).toHaveBeenCalledWith("main");
    }
    const actions = dom.all<HTMLButtonElement>(
      "[data-sidebar-session-pin], [data-sidebar-session-archive]",
    );
    expect(actions).toHaveLength(2);
    for (const action of actions) {
      expect(action.disabled).toBe(true);
    }
  },
);

it("keeps a restored pin's badges after roster handoff until its own descriptor replaces it", () => {
  const { host, container, dom } = createHost("chip");
  const saved = {
    key: "agent:main:pin",
    label: "Saved pin",
    pinned: true,
    isChild: false,
    children: [],
    state: {
      hasApproval: true,
      pullRequestCount: 3,
      pullRequest: { numbers: [17], state: "open" as const },
    },
  };
  host.restoreSidebarSnapshot({ ...emptySnapshot, pinnedSessions: [saved] });
  const [current, setCurrent] = createSignal(restoreSnapshotSession(saved));
  const update = mountObservedHost(host, container, (observedHost) => (
    <SessionTree host={observedHost} session={current()} />
  ));
  host.releaseSidebarSnapshot();
  update();
  expect(host.sidebarSnapshot).toBeNull();
  expect(dom.all(".session-row-badge--approval")).toHaveLength(1);
  expect(dom.all(".session-row-badge--pull-request")).toHaveLength(1);
  setCurrent(projectSidebarSession({ key: saved.key, label: "Current pin", pinned: true }));
  update();
  expect(dom.all(".session-row-badge")).toHaveLength(0);
});

it("keeps Users visible despite a cached legacy collapse preference", () => {
  const { host, container, dom } = createHost("chip", {
    collapsedSections: ["online"],
    onlineUsers: [{ id: "ada", name: "Ada", watchedSessions: [] }],
  });
  host.sessionData.presencePayload = { presence: [{ ts: 1, user: { id: "ada", name: "Ada" } }] };
  const update = mountObservedHost(host, container, (current) => (
    <AppSidebarOnline host={current} />
  ));
  expect(dom.text(".sidebar-online__person-name")).toBe("Ada");
  host.releaseSidebarSnapshot();
  update();
  expect(dom.text(".sidebar-online__person-name")).toBe("Ada");
});

it("shows unavailable counts after a failed live summary instead of retaining saved totals", () => {
  const { host, container, dom } = createHost("roster", {
    mode: "roster",
    onlineUsers: [
      { id: "ada", name: "Ada", identity: { type: "profile", id: "ada" }, watchedSessions: [] },
    ],
    onlineCounts: [["ada", { open: 2, running: 1 }]],
  });
  const update = mountObservedHost(host, container, (current) => (
    <AppSidebarOnline host={current} />
  ));
  expect(dom.query(".sidebar-online__counts")).not.toBeNull();
  host.releaseSidebarSnapshot();
  host.sessionData.ownerCounts.error = "Synthetic count failure";
  update();
  expect(dom.present(".sidebar-online__counts", ".sidebar-online__retry")).toEqual([false, true]);
});

it("updates a pinned session's resolved avatar without replacing its row", () => {
  const { host, container, dom } = createHost();
  const session = projectSidebarSession({ key: "agent:main:pinned" });
  const [avatar, setAvatar] = createSignal("Loading avatar");
  const icon = () => {
    const label = avatar();
    return <span data-pinned-avatar>{label}</span>;
  };
  mountSolid(() => <SessionTree host={host} session={session} icon={icon()} />, { container });
  const row = dom.query(".sidebar-recent-session");
  expect(dom.text("[data-pinned-avatar]")).toBe("Loading avatar");

  setAvatar("Ada");
  flush();

  expect(dom.text("[data-pinned-avatar]")).toBe("Ada");
  expect(dom.query(".sidebar-recent-session")).toBe(row);
});
