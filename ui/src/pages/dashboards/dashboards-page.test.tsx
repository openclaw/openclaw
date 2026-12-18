/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { i18n } from "../../i18n/index.ts";
import { createAgentIdentityCapability } from "../../lib/agents/identity.ts";
import { createAgentCapability } from "../../lib/agents/index.ts";
import type { SessionListOptions, SessionListSnapshot } from "../../lib/sessions/index.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import { sessionChanged } from "../../lib/sessions/session-rpc.test-support.ts";
import { createNavigationPreferencesFixture } from "../../test-helpers/application-context-fixtures.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createSolidApplicationContextProvider,
  createApplicationGateway,
} from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { stubManualIntersectionObserver } from "../chat/components/chat-media-observer.test-support.ts";
import type { DashboardsRouteData } from "./gallery-filters.ts";
import { page as dashboardRoute } from "./route.ts";

function pageContext(
  gateway = createApplicationGateway().gateway,
  sessions: Partial<ApplicationContext["sessions"]> = createTestSessionCapability(gateway),
): ApplicationContext {
  const agents = createAgentCapability(gateway);
  const selection = createAgentSelectionCapability(gateway, agents);
  const agentSelection: ApplicationContext["agentSelection"] = selection;
  agentSelection.set("main");
  agentSelection.setScope(null);
  onTestFinished(() => selection.dispose());
  return {
    basePath: "",
    gateway,
    agentSelection,
    agents,
    agentIdentity: createAgentIdentityCapability(gateway),
    sessions,
    navigation: createNavigationPreferencesFixture(),
  } as ApplicationContext;
}

async function mountDashboard(context = pageContext(), initial?: DashboardsRouteData) {
  const [data, setData] = createSignal(initial);
  const { renderSolid: Page } = await dashboardRoute.component();
  const mounted = mountSolid(() => <Page data={data()} loaderPending={false} presented />, {
    wrapper: createSolidApplicationContextProvider(context).wrapper,
  });
  return {
    ...mounted,
    setData,
    status: () => ({
      busy: Boolean(mounted.container.querySelector('[aria-busy="true"]')),
      error: mounted.container.querySelector('[role="alert"]')?.textContent ?? null,
      empty: Boolean(mounted.container.querySelector("[data-dashboards-empty]")),
    }),
  };
}

function cardTitles(element: HTMLElement) {
  return Array.from(element.querySelectorAll("[data-dashboard-session] h2"), (heading) =>
    heading.textContent?.trim(),
  );
}

function row(
  key: string,
  displayName: string,
  extras: Partial<GatewaySessionRow> = {},
): GatewaySessionRow {
  return { key, kind: "direct", boardFace: "dashboard", displayName, updatedAt: 1, ...extras };
}

function routeData(...rows: GatewaySessionRow[]): DashboardsRouteData {
  return {
    result: sessionsResult(rows),
    error: null,
    basePath: "",
    fallbackAgentId: "main",
    agents: [],
    mainKey: "main",
    globalScope: false,
  };
}

function snapshot(
  title: string | null,
  agentId: string | null = null,
  error: string | null = null,
  key = `agent:${agentId ?? "main"}:current`,
): SessionListSnapshot {
  const result = title === null ? null : sessionsResult([row(key, title)]);
  return { result, agentId, loading: false, error };
}

function clickRetry(element: HTMLElement) {
  const retry = element.querySelector<HTMLButtonElement>('[role="alert"] button');
  expect(retry?.textContent).toBe("Retry");
  retry?.click();
}

function openSearch(element: HTMLElement) {
  element.querySelector<HTMLButtonElement>('button[aria-label="Search dashboards"]')!.click();
  flush();
  return element.querySelector<HTMLInputElement>('input[type="search"]')!;
}

function changeValue(control: HTMLInputElement | HTMLSelectElement, value: string) {
  control.value = value;
  control.dispatchEvent(
    new Event(control instanceof HTMLInputElement ? "input" : "change", { bubbles: true }),
  );
  flush();
}

function connect(readList: (params: Parameters<GatewayRequestHandler>[1]) => unknown) {
  const client = createTestGatewayClient(async (method, params) => {
    if (method === "sessions.subscribe") {
      return { subscribed: true };
    }
    if (method === "sessions.list") {
      return Reflect.get(params ?? {}, "hasBoard") ? readList(params) : sessionsResult([]);
    }
    throw new Error(`Unexpected Gateway method: ${method}`);
  });
  const source = createApplicationGateway();
  source.publish({ ...source.gateway.snapshot, client, phase: "connected" });
  return source;
}

beforeEach(async () => {
  const display = loadSettings().dashboardsDisplay;
  patchSettings({ dashboardsDisplay: undefined });
  onTestFinished(() => {
    patchSettings({ dashboardsDisplay: display });
  });
  await i18n.setLocale("en");
  stubManualIntersectionObserver(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the gallery skeleton through a held first read and an error retry", async () => {
  let pending = Promise.withResolvers<SessionsListResult>();
  const source = connect(() => pending.promise);
  const mounted = await mountDashboard(pageContext(source.gateway));
  onTestFinished(() => pending.resolve(sessionsResult([])));
  await waitForSolid(() => expect(mounted.status()).toMatchObject({ busy: true }));
  pending.reject(new Error("Dashboard service unavailable"));
  await waitForSolid(() =>
    expect(mounted.status()).toMatchObject({
      error: expect.stringContaining("Dashboard service unavailable"),
      busy: false,
    }),
  );
  pending = Promise.withResolvers<SessionsListResult>();
  clickRetry(mounted.container);
  await waitForSolid(() => expect(mounted.status()).toMatchObject({ busy: true, error: null }));
  pending.resolve(sessionsResult([]));
  await waitForSolid(() => expect(mounted.status()).toMatchObject({ empty: true, busy: false }));
});

it("preserves owner rows through agent-scope and route updates", async () => {
  const listListeners = new Map<string, (snapshot: SessionListSnapshot) => void>();
  const snapshots = new Map([
    ["all", snapshot("Before", null, null, "agent:main:before")],
    ["writer", snapshot(null)],
  ]);
  const queryKey = (options: SessionListOptions) => options.agentId ?? "all";
  const refreshList = vi.fn(async () => undefined);
  const source = connect(() => {
    throw new Error("Unexpected list request");
  });
  const context = pageContext(source.gateway, {
    listSnapshot: (query) => snapshots.get(queryKey(query))!,
    subscribeList(query, listener) {
      const key = queryKey(query);
      listListeners.set(key, listener);
      return () => listListeners.delete(key);
    },
    refreshList,
  });
  const mounted = await mountDashboard(context, routeData(row("agent:main:before", "Before")));
  const element = mounted.container;
  flush();

  const retiredListener = listListeners.get("all")!;

  context.agentSelection.setScope("writer");
  await waitForSolid(() => expect(listListeners.has("writer")).toBe(true));
  expect(element.textContent).toContain("Before");

  const publishWriter = (title: string | null, error: string | null = null) => {
    const next = snapshot(title, "writer", error);
    snapshots.set("writer", next);
    listListeners.get("writer")?.(next);
    flush();
  };
  publishWriter(null, "Writer initial load failed");
  await waitForSolid(() => expect(mounted.status().error).toContain("Writer initial load failed"));
  expect(mounted.status().busy).toBe(false);

  publishWriter("Writer dashboard");
  await waitForSolid(() => expect(element.textContent).toContain("Writer dashboard"));
  mounted.setData(routeData(row("agent:main:stale-route", "Stale route")));
  flush();
  expect(element.textContent).toContain("Writer dashboard");
  expect(element.textContent).not.toContain("Stale route");
  retiredListener(snapshot("Retired", null, "Retired scope refresh failed", "agent:main:retired"));
  flush();
  expect(element.textContent).not.toContain("Retired");

  const writerListener = listListeners.get("writer")!;
  publishWriter("Writer dashboard", "Writer refresh failed");
  expect(element.textContent).toContain("Writer dashboard");
  await waitForSolid(() => expect(mounted.status().error).toContain("Writer refresh failed"));
  clickRetry(element);
  expect(refreshList).toHaveBeenLastCalledWith(
    expect.objectContaining({ agentId: "writer", hasBoard: true, force: true }),
  );
  publishWriter("Recovered dashboard");
  await waitForSolid(() => expect(element.textContent).toContain("Recovered dashboard"));
  expect(mounted.status().error).toBeNull();

  mounted.unmount();
  writerListener(snapshot(null, "writer", "Detached refresh failed"));
  flush();
  expect(element.textContent).not.toContain("Detached refresh failed");
});

it.each([false, true])("keeps pages across row events; retires late pages: %s", async (retired) => {
  const firstRow = row("agent:main:new", "New", { sessionId: "new", hasBoard: true });
  const secondRow = row("agent:main:old", "Old", { sessionId: "old", hasBoard: true });
  const page = (rows: GatewaySessionRow[], offset: number, hasMore: boolean) => ({
    ...sessionsResult(rows),
    totalCount: 2,
    offset,
    limitApplied: 1,
    hasMore,
    nextOffset: hasMore ? 1 : null,
  });
  const pendingPage = Promise.withResolvers<SessionsListResult>();
  const requests: unknown[] = [];
  const source = connect((params) => {
    requests.push(params);
    return Reflect.get(params ?? {}, "offset")
      ? retired
        ? pendingPage.promise
        : page([secondRow], 1, false)
      : page([firstRow], 0, true);
  });
  const { container: element } = await mountDashboard(pageContext(source.gateway));
  onTestFinished(() => pendingPage.resolve(page([secondRow], 1, false)));
  await waitForSolid(() => expect(requests).toHaveLength(2));
  if (retired) {
    source.publish({ ...source.gateway.snapshot, phase: "reconnecting", client: null });
    pendingPage.resolve(page([secondRow], 1, false));
    flush();
    expect(cardTitles(element)).toEqual(["New"]);
    return;
  }
  await waitForSolid(() =>
    expect(element.querySelectorAll("[data-dashboard-session]")).toHaveLength(2),
  );
  source.publishEvent(
    sessionChanged({
      reason: "patch",
      sessionKey: firstRow.key,
      ancestorSessions: [],
      session: { ...firstRow, displayName: "Updated", updatedAt: 2 },
    }),
  );
  flush();
  expect(cardTitles(element)).toEqual(["Updated", "Old"]);
  expect(requests).toHaveLength(2);
  const search = openSearch(element);
  changeValue(search, "old");
  expect(cardTitles(element)).toEqual(["Old"]);
});

it("matches all sigma forms in the gallery and its author picker", async () => {
  const rows = Array.from({ length: 9 }, (_, index) =>
    row(`agent:main:dashboard:board-${index}`, `Board ${index}`, {
      createdActor: {
        type: "human",
        id: `user-${index}`,
        label: index === 0 ? "ΝΙΚΟΣ" : `User ${index}`,
      },
    }),
  );
  const { container } = await mountDashboard(undefined, routeData(...rows));
  flush();
  const search = openSearch(container);
  for (const query of ["Σ", "σ", "ς"]) {
    changeValue(search, query);
    expect(cardTitles(container)).toEqual(["Board 0"]);
  }
  changeValue(search, "");
  container
    .querySelector<HTMLButtonElement>('button[aria-label="Filter by session attribution"]')!
    .click();
  const picker = await waitForSolid(() => {
    const input = document.querySelector<HTMLInputElement>(".dashboards-authors__search input");
    expect(input).not.toBeNull();
    return input!;
  });
  for (const query of ["Σ", "σ", "ς"]) {
    changeValue(picker, query);
    const choices = document.querySelectorAll(".dashboards-authors__row");
    expect(choices).toHaveLength(1);
    expect(choices[0]?.textContent).toContain("ΝΙΚΟΣ");
  }
});

it("filters dashboard cards, sorts them by title, and groups them by last update", async () => {
  const today = new Date(2025, 1, 8).getTime();
  vi.spyOn(Date, "now").mockReturnValue(today);
  const data = routeData(
    row("agent:main:dashboard:zulu", "Zulu monitor", {
      updatedAt: today,
      createdActor: { type: "human", id: "peter", label: "Peter" },
      owner: { actor: { type: "agent", id: "writer", label: "Writer" } },
    }),
    row("agent:main:dashboard:alpha", "Alpha signals", {
      updatedAt: 10,
      owner: { actor: { type: "human", id: "mira", label: "Mira" } },
    }),
    row("agent:writer:dashboard:beta", "Beta metrics", {
      updatedAt: 20,
      createdActor: { type: "agent", id: "writer" },
    }),
    row("agent:main:dashboard:gamma", "Gamma metrics", { updatedAt: 15 }),
  );
  data.agents = [{ id: "writer", name: "Writer" }];
  const { container } = await mountDashboard(undefined, data);
  flush();

  const element = container.querySelector<HTMLElement>("openclaw-dashboards-page")!;
  expect(cardTitles(element)).toEqual([
    "Zulu monitor",
    "Beta metrics",
    "Gamma metrics",
    "Alpha signals",
  ]);
  expect(element.querySelector(".dashboard-preview")?.hasAttribute("inert")).toBe(true);
  expect(
    Array.from(
      element.querySelectorAll(".dashboard-card__author-name"),
      (label) => label.textContent,
    ),
  ).toEqual(["Session: Peter", "Session: Writer", "Session: main", "Session: Mira"]);

  const search = openSearch(element);
  changeValue(search, "signals");
  expect(cardTitles(element)).toEqual(["Alpha signals"]);

  changeValue(search, "");
  element
    .querySelector<HTMLButtonElement>('button[aria-label="Filter by session attribution"]')!
    .click();
  await waitForSolid(() =>
    expect(document.querySelector(".dashboards-authors__row")).not.toBeNull(),
  );
  const mira = [...document.querySelectorAll<HTMLLabelElement>(".dashboards-authors__row")].find(
    (label) => label.textContent?.includes("Mira"),
  )!;
  mira.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  flush();
  expect(cardTitles(element)).toEqual(["Alpha signals"]);
  expect(element.querySelector(".dashboard-card__author")?.textContent).toContain("Session: Mira");

  element
    .querySelector<HTMLButtonElement>('button[aria-label="Remove session attribution filter"]')!
    .click();
  flush();
  element.querySelector<HTMLButtonElement>('button[aria-label="Display"]')!.click();
  await waitForSolid(() =>
    expect(document.querySelector("#dashboards-display select")).not.toBeNull(),
  );
  const [ordering, grouping] = document.querySelectorAll<HTMLSelectElement>(
    "#dashboards-display select",
  );
  changeValue(ordering!, "title");
  expect(cardTitles(element)).toEqual([
    "Alpha signals",
    "Beta metrics",
    "Gamma metrics",
    "Zulu monitor",
  ]);
  changeValue(grouping!, "updated");
  expect(
    Array.from(element.querySelectorAll<HTMLElement>(".dashboards-group"), (section) => [
      section.querySelector("h3")?.textContent,
      cardTitles(section),
    ]),
  ).toEqual([
    ["Today", ["Zulu monitor"]],
    ["Earlier", ["Alpha signals", "Beta metrics", "Gamma metrics"]],
  ]);
});

it("pins a dashboard to the sidebar rail from its card menu and unpins it again", async () => {
  const context = pageContext();
  context.navigation.update({ sidebarEntries: ["route:usage"] });
  const key = "agent:main:dashboard:release";
  const { container } = await mountDashboard(context, routeData(row(key, "Release health")));
  flush();
  const trigger = container.querySelector<HTMLButtonElement>(
    `[data-dashboard-session="${key}"] button[aria-label="Dashboard actions"]`,
  )!;
  const choose = async (label: string) => {
    trigger.click();
    await waitForSolid(() =>
      expect(document.querySelector(`[role="menuitem"][aria-label="${label}"]`)).not.toBeNull(),
    );
    document.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${label}"]`)!.click();
    flush();
  };

  await choose("Pin to the sidebar");
  expect(context.navigation.snapshot.sidebarEntries).toEqual([
    "route:usage",
    `session-rail:${key}`,
  ]);
  await choose("Unpin from the sidebar");
  expect(context.navigation.snapshot.sidebarEntries).toEqual(["route:usage"]);
});
