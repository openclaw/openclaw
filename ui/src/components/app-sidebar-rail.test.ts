/* @vitest-environment jsdom */
import { createRouter, definePage } from "@openclaw/uirouter";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { isRouteId, locationForRoute, routePageSpec, type RouteId } from "../app-route-paths.ts";
import { selectShellRouteState } from "../app/app-host-route-state.ts";
import type { ApplicationContext } from "../app/context.ts";
import { setAvatarGatewayOrigin } from "../lib/identity-avatar-context.ts";
import {
  CHILD_SESSION_ROSTER_PAGE_SIZE,
  childSessionListQuery,
} from "../lib/sessions/child-session-data.ts";
import * as toast from "../lib/toast.ts";
import { normalizeSidebarEntries } from "../sidebar-entries.ts";
import { createFrameClock } from "../test-helpers/animation-frame-clock.ts";
import {
  createContext,
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
  mountSidebarContext,
  TWO_AGENTS,
} from "../test-helpers/app-sidebar.ts";
import "../test-helpers/app-sidebar-suite.ts";
import { domProbe } from "../test-helpers/dom-probe.ts";
import { createDataTransferStub } from "../test-helpers/drag-data.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import { createMediaQueryList } from "../test-helpers/media-query.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";
import { restoreSnapshotSession } from "./sidebar-snapshot-model.ts";
import { installTitleTooltips } from "./tooltip-title.ts";
import { dispatchMousePointer, settleTooltip } from "./tooltip.test-support.ts";

async function fixture(
  properties: Partial<Sidebar> = {},
  agents?: typeof TWO_AGENTS,
  kind: GatewaySessionRow["kind"] = "direct",
) {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  gateway.publish({ selfUser: { id: "self", name: "Self" } });
  const sessions = createSessionsHarness("main", [
    "agent:main:main",
    "agent:main:mine",
    "agent:main:other",
  ]);
  const result = sessions.sessions.state.result!;
  result.owners = [
    { type: "human", id: "self", label: "Self" },
    { type: "human", id: "other", label: "Other" },
  ];
  for (const row of result.sessions) {
    if (row.key === "agent:main:mine") {
      row.kind = kind;
    }
    row.owner = {
      actor: { type: "human", id: row.key.endsWith(":mine") ? "self" : "other" },
    };
  }
  const mounted = await mountSidebar(gateway.gateway, sessions.sessions, "panel", agents);
  const { sidebar } = mounted;
  sidebar.connected = true;
  sidebar.sidebarEntries = [];
  sidebar.onUpdateSidebarEntries = (entries) => {
    sidebar.sidebarEntries = entries;
  };
  Object.assign(sidebar, properties);
  await sidebar.updateComplete;
  const publishRows = (rows: GatewaySessionRow[]) =>
    sessions.publishList({ agentId: "main", result: { ...result, sessions: rows } });
  const publish = (patch: Partial<GatewaySessionRow>, key = "agent:main:mine") =>
    publishRows(result.sessions.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const append = (patch: Partial<GatewaySessionRow>) =>
    publishRows([...result.sessions, { ...result.sessions[1]!, ...patch }]);
  return { ...mounted, sessions, gateway, result, publish, append, dom: domProbe(sidebar) };
}

type Sidebar = Awaited<ReturnType<typeof mountSidebar>>["sidebar"];
async function click(sidebar: Sidebar, selector: string) {
  sidebar.querySelector<HTMLElement>(selector)!.click();
  await sidebar.updateComplete;
}

function mockMobile(matches: (query: string) => boolean) {
  vi.spyOn(globalThis, "matchMedia").mockImplementation((media) =>
    createMediaQueryList(media, matches(media)),
  );
}

function rail(sidebar: Sidebar, entry: string) {
  return sidebar.querySelector(`.sidebar-rail [data-sidebar-entry="${entry}"]`);
}
function link(sidebar: Sidebar, entry: string) {
  return rail(sidebar, entry)!.querySelector<HTMLAnchorElement>("a")!;
}
function tooltip() {
  return document.body.querySelector<HTMLElementTagNameMap["openclaw-tooltip"]>(
    ":scope > openclaw-tooltip",
  )!;
}
function railOrder(sidebar: Sidebar) {
  return Array.from(
    sidebar.querySelectorAll<HTMLElement>(".sidebar-rail__pin, .sidebar-rail [data-rail-more]"),
    (element) => element.dataset.sidebarEntry ?? "more",
  );
}
async function openAgentMenu(sidebar: Sidebar) {
  await click(sidebar, ".sidebar-agent-card__main");
  await vi.dynamicImportSettled();
  await sidebar.updateComplete;
}
function openPinMenu(sidebar: Sidebar, pin: Element) {
  pin.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  return sidebar.updateComplete;
}
async function removePin(sidebar: Sidebar) {
  expect(sidebar.querySelector(".sidebar-rail-pin-menu")).not.toBeNull();
  await click(sidebar, '.sidebar-rail-pin-menu [data-value="remove"]');
}

async function update(sidebar: Sidebar, properties: Partial<Sidebar>) {
  Object.assign(sidebar, properties);
  await sidebar.updateComplete;
}
async function seed(sidebar: Sidebar, rows: Parameters<Sidebar["pinnedSessions"]["seed"]>[0]) {
  sidebar.pinnedSessions.seed(rows);
  sidebar.invalidate();
  await sidebar.updateComplete;
}
function cachedPin(key: string, label = "Saved title") {
  return restoreSnapshotSession({ key, label, pinned: true, isChild: false, children: [] });
}
async function pinLookup(key = "agent:other:unloaded", fallback = false) {
  const base = await fixture();
  const pending = createDeferred<Awaited<ReturnType<typeof base.sessions.sessions.describe>>>();
  const read = vi.spyOn(base.sessions.sessions, "describe").mockReturnValueOnce(pending.promise);
  if (fallback) {
    read.mockResolvedValue({ session: null });
  } else {
    read.mockReturnValue(pending.promise);
  }
  const navigate = vi.fn();
  base.sidebar.onNavigate = navigate;
  return { ...base, key, pending, read, navigate };
}
function outbox(key: string, total = 2) {
  return {
    total,
    attentionCountForSession: (candidate: string) => (candidate === key ? total : 0),
    hasSessionDraft: (candidate: string) => total > 0 && candidate === key,
  };
}
function drag(
  target: Element,
  type: string,
  transfer: ReturnType<typeof createDataTransferStub>,
  clientY = 0,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: transfer },
    clientY: { value: clientY },
  });
  target.dispatchEvent(event);
  return event;
}

describe("personal navigation rail", () => {
  it("moves keyboard focus into Pages when the links are still loading", async () => {
    const { sidebar } = await fixture();
    const button = sidebar.querySelector<HTMLButtonElement>("[data-rail-more]")!;
    button.focus();
    button.click();
    expect(document.activeElement).toBe(sidebar.querySelector("#sidebar-pages-menu"));
  });

  it("shows only running or unread on rail Home, even with a draft and held inputs", async () => {
    const key = "agent:main:main";
    const { sidebar, publish, dom } = await fixture({
      storedOutboxes: outbox(key),
      navigationCollapsed: true,
    });
    const home = dom.query(".sidebar-footer-bar__home")!;
    for (const [status, unread, labels] of [
      ["queued", false, []],
      ["queued", true, ["Unread"]],
      ["running", true, ["Active run"]],
      ["done", true, ["Unread"]],
      ["done", false, []],
    ] as const) {
      publish({ status, unread, hasActiveRun: status === "queued" || status === "running" }, key);
      await sidebar.updateComplete;
      expect(
        [...home.querySelectorAll('[role="img"]')].map((el) => el.getAttribute("aria-label")),
      ).toEqual(labels);
    }
  });

  it("marks rail Home as the current page while the chat page shows Home", async () => {
    const { sidebar, dom } = await fixture();
    sidebar.setSessionOwnerFilter("self");
    const current = () =>
      dom.query(".sidebar-footer-bar__home")!.getAttribute("aria-current") ?? "none";
    for (const [activeRouteId, sessionKey, expected] of [
      ["chat", "agent:main:main", "page"],
      ["chat", "main", "page"],
      ["chat", "agent:main:mine", "none"],
      ["usage", "agent:main:main", "none"],
    ] as const) {
      await update(sidebar, { activeRouteId, sessionKey });
      expect(current(), `${activeRouteId} ${sessionKey}`).toBe(expected);
    }
  });

  it("presses rail Home while the Home dock is open", async () => {
    const { context, dom } = await fixture();
    const pressed = () => dom.query(".sidebar-footer-bar__home")!.getAttribute("aria-pressed");
    let homeOpen = true;
    context.assistantDock.attach({
      get homeOpen() {
        return homeOpen;
      },
      openSessionKey: null,
      openSession: vi.fn(),
      closeSession: vi.fn(),
      openHomePage: vi.fn(),
    });
    await waitForSolid(() => expect(pressed()).toBe("true"));
    homeOpen = false;
    context.assistantDock.notify();
    await waitForSolid(() => expect(pressed()).toBe("false"));
  });

  it("spins rail Home only after a child is confirmed running", async () => {
    const { sidebar, sessions, result, dom } = await fixture();
    const key = "agent:main:main";
    const childKey = "agent:main:subagent:worker";
    const childWindow = {
      ...childSessionListQuery(key, CHILD_SESSION_ROSTER_PAGE_SIZE),
      source: "sidebar" as const,
    };
    const firstRead = createDeferred<typeof result>();
    let children = { ...result, count: 0, sessions: [] as GatewaySessionRow[] };
    sessions.list.mockImplementation(async (query) => {
      if (query?.spawnedBy !== key) {
        return sessions.result;
      }
      await firstRead.promise;
      return children;
    });
    const running = () => dom.query(".sidebar-footer-bar__home .session-glyph__ring") !== null;
    sessions.publishList({
      agentId: "main",
      result: {
        ...result,
        sessions: [{ key, kind: "direct", childSessions: [childKey], hasActiveSubagentRun: true }],
      },
    });
    await sidebar.updateComplete;
    expect(running()).toBe(false);

    for (const status of ["queued", "running", "done"] as const) {
      const ts = children.ts + 1;
      children = {
        ...result,
        ts,
        count: 1,
        sessions: [
          {
            key: childKey,
            sessionId: childKey,
            kind: "direct",
            spawnedBy: key,
            status,
            updatedAt: ts,
          },
        ],
      };
      firstRead.resolve(result);
      await sessions.sessions.refreshList({ ...childWindow, force: true });
      await sidebar.sessionData.loadChildSessions(key);
      await sidebar.updateComplete;
      expect(sidebar.sessionData.childSessionRowsByParent[key]?.[0]?.status).toBe(status);
      expect(running(), status).toBe(status === "running");
    }
  });

  it("pins and unpins sessions personally without sessions.patch", async () => {
    const { sidebar, sessions, dom } = await fixture();
    const pin = dom.query<HTMLButtonElement>(
      '[data-session-key="agent:main:mine"] [data-sidebar-session-pin]',
    );
    expect(pin).not.toBeNull();
    for (const pinned of [true, false]) {
      sidebar
        .querySelector<HTMLButtonElement>(
          '[data-session-key="agent:main:mine"] [data-sidebar-session-pin]',
        )!
        .click();
      await sidebar.updateComplete;
      expect(sidebar.sidebarEntries).toEqual(pinned ? ["session:agent:main:mine"] : []);
      expect(
        sidebar
          .querySelector('[data-session-key="agent:main:mine"]')
          ?.closest(".session-row-host")
          ?.classList.contains("session-row-host--pinned"),
      ).toBe(pinned);
      if (pinned) {
        expect(rail(sidebar, "session:agent:main:mine")).toBeNull();
        expect(
          sidebar.querySelector(
            '[data-session-section="pinned"] [data-session-key="agent:main:mine"]',
          ),
        ).not.toBeNull();
      }
      expect(sessions.sessions.patch).not.toHaveBeenCalled();
    }
  });

  it("adds a session to an empty rail and shows the drop affordance only during its drag", async () => {
    const { sidebar, sessions, publish, dom } = await fixture();
    publish({ label: "Release Notes" });
    await sidebar.updateComplete;
    const pins = dom.query(".sidebar-rail__pins")!;
    expect(pins.querySelectorAll(".sidebar-rail__pin, .sidebar-rail__separator")).toHaveLength(0);
    expect(pins.classList.contains("sidebar-rail__pins--drag-active")).toBe(false);
    const unrelated = createDataTransferStub();
    unrelated.setData("text/plain", "not a sidebar item");
    expect(drag(pins, "dragover", unrelated).defaultPrevented).toBe(false);
    await sidebar.updateComplete;
    expect(pins.classList.contains("sidebar-rail__pins--drag-active")).toBe(false);

    const source = dom.query('[data-session-key="agent:main:mine"]')!;
    const transfer = createDataTransferStub();
    drag(source, "dragstart", transfer);
    await sidebar.updateComplete;
    expect(pins.classList.contains("sidebar-rail__pins--drag-active")).toBe(true);
    expect(drag(pins, "dragover", transfer).defaultPrevented).toBe(true);
    drag(pins, "drop", transfer);
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual(["session-rail:agent:main:mine"]);
    expect(
      pins.querySelector('[aria-label="Release Notes"] .sidebar-rail__monogram')?.textContent,
    ).toBe("RN");
    expect(pins.classList.contains("sidebar-rail__pins--drag-active")).toBe(false);
    expect(sessions.sessions.patch).not.toHaveBeenCalled();
    const pin = pins.querySelector(".sidebar-rail__pin")!;
    drag(pin, "dragstart", transfer);
    await sidebar.updateComplete;
    expect(pins.classList.contains("sidebar-rail__pins--drag-active")).toBe(true);
    drag(pin, "dragend", transfer);
    await sidebar.updateComplete;
    expect(pins.classList.contains("sidebar-rail__pins--drag-active")).toBe(false);
  });

  it.each([
    { label: "Résumé", icon: undefined, monogram: "R" },
    {
      label: "Architecture",
      icon: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>')}`,
      monogram: undefined,
    },
  ])("uses the session artwork or title initials for $label", async ({ label, icon, monogram }) => {
    const { sidebar, publish } = await fixture();
    publish({ label, icon });
    await update(sidebar, { sidebarEntries: ["session-rail:agent:main:mine"] });
    const pin = rail(sidebar, "session-rail:agent:main:mine")!;
    const artwork = domProbe(pin);
    expect({ label: artwork.attr("a", "aria-label"), title: pin.getAttribute("title") }).toEqual({
      label,
      title: label,
    });
    expect(artwork.text(".sidebar-rail__monogram")).toBe(monogram);
    if (icon?.startsWith("data:")) {
      expect(artwork.attr(".session-glyph__icon img", "src")).toBe(icon);
    } else {
      expect(artwork.text(".session-glyph__emoji")).toBe(icon);
    }
    expect(artwork.present("svg", ".session-owner-chip")).toEqual([false, false]);
  });

  it("keeps persistent child background work off a shortcut's leading ring", async () => {
    const { sidebar, append } = await fixture({ sidebarEntries: ["session-rail:agent:main:mine"] });
    append({
      key: "agent:main:check",
      parentSessionKey: "agent:main:mine",
      backgroundProcessCount: 1,
    });
    await sidebar.updateComplete;
    expect(
      rail(sidebar, "session-rail:agent:main:mine")!.querySelector(".session-glyph__ring"),
    ).toBeNull();
  });

  it("marks a shortcut unread only once nothing is due to wake its agent", async () => {
    const key = "agent:main:mine";
    const { sidebar, publish } = await fixture({ sidebarEntries: [`session-rail:${key}`] });
    for (const [yieldWaitReasons, labels] of [
      [["background-command"], ["Waiting for a background command"]],
      [["children"], ["Waiting for subagents"]],
      [["message"], ["Waiting for a message", "Unread"]],
      [undefined, ["Unread"]],
    ] as const) {
      publish(
        {
          status: "done",
          unread: true,
          hasActiveRun: false,
          yieldWaitReasons: yieldWaitReasons && [...yieldWaitReasons],
        },
        key,
      );
      await sidebar.updateComplete;
      expect(
        [...rail(sidebar, `session-rail:${key}`)!.querySelectorAll('[role="img"]')].map((element) =>
          element.getAttribute("aria-label"),
        ),
      ).toEqual(labels);
    }
  });

  it("marks only a shortcut's yielded wait with the waiting ring", async () => {
    const { sidebar, publish } = await fixture({
      sidebarEntries: ["session-rail:agent:main:mine"],
    });
    const show = async (patch: Partial<GatewaySessionRow>) => {
      publish({ yieldWaitReasons: ["background-command"], ...patch });
      await sidebar.updateComplete;
      const ring = rail(sidebar, "session-rail:agent:main:mine")!.querySelector(
        ".session-glyph__ring",
      );
      return [
        ring?.getAttribute("aria-label"),
        ring?.classList.contains("session-glyph__ring--waiting"),
      ];
    };
    expect(await show({})).toEqual(["Waiting for a background command", true]);
    expect(await show({ hasActiveRun: true, status: "running" })).toEqual(["Active run", false]);
    expect(await show({ hasActiveRun: true, status: "queued" })).toEqual(["Queued", false]);
  });

  it("supports native page drop, direct pin reordering, and context-menu unpin with unloaded refs retained", async () => {
    const retained = ["person:offline", "session-rail:agent:other:unloaded"];
    const { sidebar, dom } = await fixture({ sidebarEntries: retained });
    await click(sidebar, "[data-rail-more]");
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(dom.query('.sidebar-pages-menu [data-sidebar-entry="route:usage"]')).not.toBeNull(),
    );
    const transfer = createDataTransferStub();
    drag(
      dom.query('.sidebar-pages-menu [data-sidebar-entry="route:usage"]')!,
      "dragstart",
      transfer,
    );
    drag(dom.query(".sidebar-rail__pins")!, "drop", transfer);
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual([...retained, "route:usage"]);
    const pin = rail(sidebar, "route:usage")!;
    const person = rail(sidebar, "person:offline");
    const pinLink = pin.querySelector<HTMLAnchorElement>("a")!;
    const reorder = createDataTransferStub();
    drag(pinLink, "dragstart", reorder);
    drag(rail(sidebar, "person:offline")!, "drop", reorder);
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual(["route:usage", ...retained]);
    expect(rail(sidebar, "route:usage")).toBe(pin);
    expect(rail(sidebar, "person:offline")).toBe(person);
    expect(pin.querySelector("a")).toBe(pinLink);
    await sidebar.sidebarMenus.preloadMenuRenderer();
    await openPinMenu(sidebar, pin);
    await removePin(sidebar);
    expect(sidebar.sidebarEntries).toEqual(retained);
  });

  const notesPortal = {
    id: "p8080",
    title: "Notes app",
    port: 8080,
    listenPort: 41_000,
    publicUrl: "http://127.0.0.1:41000/",
    permanent: { name: "notes" },
    createdAtMs: 1,
  };

  it.each([false, true])(
    "opens a pinned portal expanded, marks it current, and unpins it like any rail pin (mobile: %s)",
    async (mobile) => {
      mockMobile((query) => query.includes("max-width") && mobile);
      const originalLocation = window.location.href;
      onTestFinished(() => window.history.replaceState(null, "", originalLocation));
      const { sidebar, gateway } = await fixture({
        sidebarEntries: ["route:cron", "portal:notes"],
      });
      const navigate = vi.fn();
      sidebar.onNavigate = navigate;
      await vi.dynamicImportSettled();
      await waitForSolid(() =>
        expect(rail(sidebar, "portal:notes")?.querySelector("a")).not.toBeNull(),
      );
      gateway.publishEvent("portal.changed", { portals: [notesPortal] });
      await sidebar.updateComplete;
      await waitForSolid(() =>
        expect(link(sidebar, "portal:notes").textContent).toContain("Notes app"),
      );
      expect(link(sidebar, "portal:notes").getAttribute("href")).toBe(
        "/portals?portal=notes&view=expanded",
      );
      expect(railOrder(sidebar)).toEqual(["route:cron", "portal:notes", "more"]);
      link(sidebar, "portal:notes").click();
      expect(navigate).toHaveBeenCalledWith("portals", { search: "?portal=notes&view=expanded" });
      window.history.replaceState(null, "", "/portals?portal=notes&view=expanded");
      await update(sidebar, { activeRouteId: "portals" });
      await waitForSolid(() =>
        expect(link(sidebar, "portal:notes").getAttribute("aria-current")).toBe("page"),
      );
      expect(sidebar.querySelector("[data-rail-more]")?.getAttribute("aria-pressed")).not.toBe(
        "true",
      );
      await sidebar.sidebarMenus.preloadMenuRenderer();
      await openPinMenu(sidebar, rail(sidebar, "portal:notes")!);
      await removePin(sidebar);
      expect(sidebar.sidebarEntries).toEqual(["route:cron"]);
      expect(rail(sidebar, "portal:notes")).toBeNull();
    },
  );

  it("orders portal pins among page pins by menu and drag, keeps the order, and re-pins at the end", async () => {
    const { sidebar, gateway } = await fixture({
      sidebarEntries: ["route:cron", "route:plugins", "route:usage", "portal:notes"],
    });
    await vi.dynamicImportSettled();
    gateway.publishEvent("portal.changed", { portals: [notesPortal] });
    await sidebar.updateComplete;
    expect(railOrder(sidebar)).toEqual([
      "route:cron",
      "route:plugins",
      "route:usage",
      "portal:notes",
      "more",
    ]);
    await sidebar.sidebarMenus.preloadMenuRenderer();
    for (let step = 0; step < 2; step += 1) {
      await openPinMenu(sidebar, rail(sidebar, "portal:notes")!);
      await click(sidebar, '.sidebar-rail-pin-menu [data-value="before"]');
    }
    expect(sidebar.sidebarEntries).toEqual([
      "route:cron",
      "portal:notes",
      "route:plugins",
      "route:usage",
    ]);
    expect(railOrder(sidebar)).toEqual([
      "route:cron",
      "portal:notes",
      "route:plugins",
      "route:usage",
      "more",
    ]);
    const transfer = createDataTransferStub();
    drag(link(sidebar, "route:cron"), "dragstart", transfer);
    const target = rail(sidebar, "route:plugins")!;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 40, 40));
    drag(target, "dragover", transfer, 30);
    drag(target, "drop", transfer, 30);
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual([
      "portal:notes",
      "route:plugins",
      "route:cron",
      "route:usage",
    ]);
    const reloaded = await fixture({ sidebarEntries: [...sidebar.sidebarEntries] });
    expect(railOrder(reloaded.sidebar)).toEqual([
      "portal:notes",
      "route:plugins",
      "route:cron",
      "route:usage",
      "more",
    ]);
    await openPinMenu(sidebar, rail(sidebar, "portal:notes")!);
    await removePin(sidebar);
    await click(sidebar, "[data-rail-more]");
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(
        sidebar.querySelector('.sidebar-pages-menu [data-sidebar-entry="portal:notes"]'),
      ).not.toBeNull(),
    );
    sidebar
      .querySelector('.sidebar-pages-menu [data-sidebar-entry="portal:notes"]')!
      .parentElement!.querySelector<HTMLButtonElement>(".sidebar-pages__pin")!
      .click();
    await sidebar.updateComplete;
    expect(railOrder(sidebar)).toEqual([
      "route:plugins",
      "route:cron",
      "route:usage",
      "portal:notes",
      "more",
    ]);
  });

  it("keeps a pin whose portal is closed and pins open portals from More", async () => {
    const { sidebar, gateway, dom } = await fixture({ sidebarEntries: ["portal:gone"] });
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(link(sidebar, "portal:gone").textContent).toContain("gone"));
    gateway.publishEvent("portal.changed", {
      portals: [{ ...notesPortal, id: "p3000", title: "Scratch app", permanent: undefined }],
    });
    await click(sidebar, "[data-rail-more]");
    await vi.dynamicImportSettled();
    const row = () => dom.query('.sidebar-pages-menu [data-sidebar-entry="portal:p3000"]');
    await waitForSolid(() => expect(row()?.textContent).toContain("Scratch app"));
    row()!.parentElement!.querySelector<HTMLButtonElement>(".sidebar-pages__pin")!.click();
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual(["portal:gone", "portal:p3000"]);
    expect(
      row()!.parentElement!.querySelector(".sidebar-pages__pin")?.getAttribute("aria-label"),
    ).toBe("Unpin");
  });

  it("retires pending pin hints while a context menu owns keyboard focus", async () => {
    const { sidebar, dom } = await fixture({
      sidebarEntries: ["session-rail:agent:main:mine", "session-rail:agent:main:other"],
    });
    await sidebar.sidebarMenus.preloadMenuRenderer();
    const source = link(sidebar, "session-rail:agent:main:mine");
    const hovered = link(sidebar, "session-rail:agent:main:other");
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    source.focus();
    onTestFinished(installTitleTooltips(document));
    dispatchMousePointer(hovered, "pointerover");
    const hint = tooltip();
    hint.delay = 100;
    await hint.updateComplete;
    expect(hint.content).not.toBe("");
    expect(hint.hasAttribute("open")).toBe(false);
    source.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "F10",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await sidebar.updateComplete;
    await hint.updateComplete;
    expect(dom.query(".sidebar-rail-pin-menu")).not.toBeNull();
    vi.advanceTimersByTime(100);
    expect(hint.hasAttribute("open")).toBe(false);

    await removePin(sidebar);
    await hint.updateComplete;
    dispatchMousePointer(hovered.closest(".sidebar-rail__pin")!, "pointerleave");
    dispatchMousePointer(hovered, "pointerover");
    const reopened = tooltip();
    vi.advanceTimersByTime(150);
    await settleTooltip(reopened);
    expect(reopened.hasAttribute("open")).toBe(true);
  });

  it("toggles the panel from the active view and expands it when switching views", async () => {
    const { sidebar } = await fixture();
    const toggle = vi.fn(() => {
      sidebar.navigationCollapsed = !sidebar.navigationCollapsed;
    });
    sidebar.onToggleSidebar = toggle;
    for (const [view, collapsed] of [
      ["online", false],
      ["online", false],
      ["sessions", false],
    ] as const) {
      await click(sidebar, `[data-navigation-view="${view}"]`);
      expect(sidebar).toMatchObject({ navigationView: view, navigationCollapsed: collapsed });
      expect(sidebar.activeNavigationViewElement()).toBe(
        collapsed ? undefined : sidebar.querySelector(`[data-navigation-view="${view}"]`),
      );
    }
    expect(toggle).not.toHaveBeenCalled();
    await update(sidebar, { navigationCollapsed: true });
    await click(sidebar, '[data-navigation-view="online"]');
    expect(sidebar).toMatchObject({ navigationView: "online", navigationCollapsed: false });
    expect(toggle).toHaveBeenCalledOnce();
    await update(sidebar, { navigationVisible: false });
    expect(sidebar.activeNavigationViewElement()).toBeUndefined();
    await update(sidebar, { navigationVisible: true });
    expect(sidebar.activeNavigationViewElement()).toBe(
      sidebar.querySelector('[data-navigation-view="online"]'),
    );
    sidebar.hostElement.remove();
    expect(sidebar.activeNavigationViewElement()).toBeUndefined();
  });

  it("returns to Chat when Sessions is clicked while Activity is still loading", async () => {
    const page = { renderSolid: () => null };
    const activity = createDeferred<typeof page>();
    const router = createRouter<RouteId, ApplicationContext, typeof page>({
      routes: [
        definePage({ ...routePageSpec("chat"), component: () => page }),
        definePage({ ...routePageSpec("activity"), component: () => activity.promise }),
      ],
    });
    onTestFinished(() => {
      router.stop();
      activity.resolve(page);
    });
    const sessionKey = "agent:main:main";
    const { gateway } = createGatewayHarness({} as GatewayBrowserClient);
    const { sessions } = createSessionsHarness("main", [sessionKey]);
    const context = { ...createContext(gateway, sessions), router };
    await router.navigate("chat", context);
    const { sidebar } = await mountSidebarContext(context, "panel", "chat");
    let navigation: Promise<void> | undefined;
    sidebar.router = router;
    sidebar.sessionKey = sessionKey;
    sidebar.onNavigate = (route, options) => {
      if (isRouteId(route)) {
        navigation = router.navigate(route, context, undefined, {
          ...locationForRoute(route, context.basePath),
          ...options,
        });
      }
    };
    const unsubscribe = router.subscribe((state) => {
      sidebar.activeRouteId = selectShellRouteState(state).routeId;
    });
    onTestFinished(() => {
      unsubscribe();
    });
    await sidebar.updateComplete;

    await click(sidebar, '[data-navigation-view="online"]');
    const activityNavigation = navigation;
    expect(router.getState().pendingMatches[0]?.routeId).toBe("activity");
    expect(sidebar.activeRouteId).toBe("chat");
    await click(sidebar, '[data-navigation-view="sessions"]');
    activity.resolve(page);
    await activityNavigation;
    await navigation;
    expect(router.getState()).toMatchObject({
      status: "success",
      matches: [{ routeId: "chat" }],
      pendingMatches: [],
    });
  });

  it("preserves a mobile drawer when a stored desktop preference is collapsed", async () => {
    const { sidebar } = await fixture();
    mockMobile(() => true);
    sidebar.navigationCollapsed = true;
    const toggle = vi.fn();
    await update(sidebar, { onToggleSidebar: toggle });
    for (const view of ["sessions", "online"]) {
      await click(sidebar, `[data-navigation-view="${view}"]`);
    }
    expect(sidebar.navigationView).toBe("online");
    expect(toggle).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "leaves shortcut pages their own sidebar and collapses only for Home on desktop (mobile: %s)",
    async (mobile) => {
      mockMobile((query) => query.includes("max-width") && mobile);
      const { sidebar, gateway, dom } = await fixture();
      gateway.publish({
        hello: {
          ...gatewayHelloForMethods(["chat.history", "chat.send"]),
          controlUiTabs: [
            {
              group: "control",
              id: "logbook",
              label: "Logbook",
              pluginId: "logbook",
              slug: "logbook",
            },
          ],
        },
      });
      sidebar.sidebarEntries = [
        "session-rail:agent:main:mine",
        "route:usage",
        "person:other",
        "plugin:logbook/logbook",
      ];
      const toggle = vi.fn(() => {
        sidebar.navigationCollapsed = !sidebar.navigationCollapsed;
      });
      await update(sidebar, { onToggleSidebar: toggle });
      for (const selector of [
        '[data-sidebar-entry="session-rail:agent:main:mine"] a',
        '[data-sidebar-entry="route:usage"] a',
        '[data-sidebar-entry="person:other"] a',
        '[data-sidebar-entry="plugin:logbook/logbook"] a',
        ".sidebar-footer-bar__home",
      ]) {
        await update(sidebar, { navigationCollapsed: false });
        const shortcut = dom.query<HTMLElement>(`.sidebar-rail ${selector}`);
        expect(shortcut).not.toBeNull();
        shortcut!.click();
        await sidebar.updateComplete;
        const home = selector === ".sidebar-footer-bar__home";
        expect(sidebar.navigationCollapsed, selector).toBe(home && !mobile);
      }
      expect(toggle).toHaveBeenCalledTimes(mobile ? 0 : 1);
    },
  );

  it("opens the existing agent menu from the named avatar at the top of the rail", async () => {
    const { sidebar, dom } = await fixture({}, TWO_AGENTS);
    const agent = dom.query<HTMLButtonElement>(".sidebar-rail .sidebar-agent-card__main");
    expect(agent).not.toBeNull();
    expect(agent?.getAttribute("aria-label")).toContain("Molty");
    await openAgentMenu(sidebar);
    expect(
      dom.present(".sidebar-agent-menu", '[data-value="agent:research"]', ".sidebar-brand"),
    ).toEqual([true, true, false]);
  });

  it("settles retained menu avatars through a sidebar view-root replacement", async () => {
    setAvatarGatewayOrigin(globalThis.location.origin, ["avatar-token"]);
    onTestFinished(() => setAvatarGatewayOrigin(null));
    const response = createDeferred<Response>();
    onTestFinished(() => response.resolve(new Response(null, { status: 404 })));
    const nativeFetch = globalThis.fetch;
    const fetchAvatar = vi.fn<typeof fetch>().mockReturnValue(response.promise);
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      return url.pathname === "/avatar/research"
        ? fetchAvatar(input, init)
        : nativeFetch(input, init);
    });
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = vi.fn(() => "blob:retained-menu-avatar");
        static override revokeObjectURL = vi.fn();
      },
    );
    const agents = {
      ...TWO_AGENTS,
      agents: TWO_AGENTS.agents.map((agent) =>
        agent.id === "research"
          ? Object.assign({}, agent, { identity: { avatar: "/avatar/research?v=1" } })
          : agent,
      ),
    };
    const { sidebar, provider, context, dom } = await fixture({}, agents);
    await openAgentMenu(sidebar);
    await waitForSolid(() => expect(fetchAvatar).toHaveBeenCalledOnce());
    provider.setContext({ ...context, basePath: "/control" });
    await sidebar.updateComplete;
    await vi.dynamicImportSettled();
    response.resolve(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      }),
    );
    await waitForSolid(() =>
      expect(dom.attr('[data-value="agent:research"] img', "src")).toBe(
        "blob:retained-menu-avatar",
      ),
    );
    expect(fetchAvatar).toHaveBeenCalledOnce();
  });

  it("updates the avatar of a retained pinned person when owner metadata changes", async () => {
    const { sidebar, sessions, result } = await fixture({ sidebarEntries: ["person:other"] });
    const pin = rail(sidebar, "person:other");
    const person = link(sidebar, "person:other");
    const avatar = person.querySelector(".viewer-avatar")!;
    expect(avatar.getAttribute("aria-label")).toBe("Other");
    expect(avatar.querySelector(".viewer-avatar__initials")?.textContent).toBe("O");

    sessions.publishList({
      agentId: "main",
      result: {
        ...result,
        owners: result.owners!.map((owner) =>
          owner.id === "other" ? Object.assign({}, owner, { label: "Updated Person" }) : owner,
        ),
      },
    });
    await settleLitElement(sidebar);
    expect(rail(sidebar, "person:other")).toBe(pin);
    expect(link(sidebar, "person:other")).toBe(person);
    expect(person.getAttribute("aria-label")).toBe("Updated Person");
    expect(person.querySelector(".viewer-avatar")).toBe(avatar);
    expect(avatar.getAttribute("aria-label")).toBe("Updated Person");
    expect(avatar.querySelector(".viewer-avatar__initials")?.textContent).toBe("UP");
  });

  it("pins a person with native drag and retains a safe destination after they go offline", async () => {
    const { sidebar, dom } = await fixture();
    dom.query<HTMLButtonElement>('[data-navigation-view="online"]')!.click();
    sidebar.sessionData.presencePayload = {
      presence: [
        {
          ts: Date.now(),
          user: { id: "other", name: "Other", identity: { type: "profile", id: "other" } },
        },
      ],
    };
    await sidebar.updateComplete;
    const transfer = createDataTransferStub();
    drag(dom.query(".sidebar-online__row")!, "dragstart", transfer);
    drag(dom.query(".sidebar-rail__pins")!, "drop", transfer);
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual(["person:other"]);
    sidebar.sessionData.presencePayload = { presence: [] };
    sidebar.invalidate();
    await sidebar.updateComplete;
    const person = link(sidebar, "person:other");
    expect(person).not.toBeNull();
    const navigate = vi.fn();
    sidebar.onNavigate = navigate;
    person.click();
    expect(navigate).toHaveBeenCalledWith(
      "activity",
      expect.objectContaining({ pathname: expect.stringContaining("activity") }),
    );
  });

  it("opens a pinned dashboard on its saved face instead of forcing chat", async () => {
    const { sidebar, publish } = await fixture();
    publish({ boardFace: "dashboard" });
    sidebar.sidebarEntries = ["session-rail:agent:main:mine"];
    sidebar.invalidate();
    await sidebar.updateComplete;
    const navigate = vi.fn();
    sidebar.onNavigate = navigate;
    const shortcut = link(sidebar, "session-rail:agent:main:mine");
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const init = { bubbles: true, cancelable: true };
    expect(shortcut.dispatchEvent(new MouseEvent("click", { ...init, metaKey: true }))).toBe(true);
    expect(shortcut.dispatchEvent(new MouseEvent("click", { ...init, ctrlKey: true }))).toBe(false);
    await sidebar.updateComplete;
    expect(sidebar.querySelector(".sidebar-rail-pin-menu")).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    shortcut.click();
    expect(navigate).toHaveBeenCalledWith(
      "dashboard",
      expect.objectContaining({ pathname: expect.stringContaining("dashboard") }),
    );
  });

  it("resolves an unloaded pinned session once and uses its real label, icon, and navigation", async () => {
    const {
      sidebar,
      append,
      result,
      key,
      pending,
      read: describeRead,
      navigate,
      dom,
    } = await pinLookup();
    await update(sidebar, { sidebarEntries: [`session-rail:${key}`] });
    expect(dom.query(`.sidebar-rail [data-sidebar-entry="session-rail:${key}"]`)).toBeNull();
    expect(describeRead).toHaveBeenCalledExactlyOnceWith({ key });
    const cached = cachedPin(key);
    await seed(sidebar, [cached]);
    expect(dom.query('.sidebar-rail a[aria-label="Saved title"]')).not.toBeNull();
    expect(describeRead).toHaveBeenCalledTimes(1);
    pending.resolve({
      session: { ...result.sessions[1]!, key, label: "Release notes", icon: "📝" },
    });
    await pending.promise;
    await settleLitElement(sidebar);
    const loaded = link(sidebar, `session-rail:${key}`);
    expect(loaded.getAttribute("aria-label")).toBe("Release notes");
    expect(loaded.querySelector(".session-glyph__emoji")?.textContent).toBe("📝");
    expect(loaded.getAttribute("href")).toContain("unloaded");
    expect(navigate).not.toHaveBeenCalled();
    loaded.click();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(describeRead).toHaveBeenCalledTimes(1);
    await seed(sidebar, [cached]);
    expect(loaded.getAttribute("aria-label")).toBe("Release notes");
    append({ key, label: "Current title", icon: "🚀" });
    await settleLitElement(sidebar);
    expect(link(sidebar, `session-rail:${key}`).getAttribute("aria-label")).toBe("Current title");
  });

  it("keeps the personal pin until a group drop is confirmed, including after a rejected move", async () => {
    const key = "agent:main:mine";
    const pin = `session:${key}`;
    const shortcut = `session-rail:${key}`;
    const { sidebar, sessions, publish, dom } = await fixture({ sidebarEntries: [pin, shortcut] });
    publish({ category: "Research" }, "agent:main:other");
    await sidebar.updateComplete;
    const target = dom.query('[data-session-section="category:Research"]')!;
    const assignCategory = vi.spyOn(sidebar.sessionOrganizer, "assignSessionCategory");
    const drop = () => {
      const source = dom.query(`[data-session-section="pinned"] [data-session-key="${key}"]`)!;
      const transfer = createDataTransferStub();
      drag(source, "dragstart", transfer);
      drag(target, "dragover", transfer);
      drag(target, "drop", transfer);
      return assignCategory.mock.results.findLast((result) => result.type === "return")!.value;
    };
    const patch = vi.spyOn(sessions.sessions, "patch");
    patch.mockRejectedValueOnce(new Error("Move rejected"));
    await drop();
    expect(sidebar.sessionData.sessionMutationError).toContain("Move rejected");
    expect(sidebar.sidebarEntries).toEqual([pin, shortcut]);
    const receipt = {
      ok: true as const,
      key,
      path: "",
      entry: { sessionId: `session:${key}`, category: "Research" },
    };
    const requested = createDeferred();
    const confirmation = createDeferred();
    patch.mockImplementationOnce(async (_key, _patch, options) => {
      requested.resolve();
      await confirmation.promise;
      publish({ category: "Research" }, key);
      options?.onConfirmed?.(receipt);
      return receipt;
    });
    const move = drop();
    await requested.promise;
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.lastCall?.[1]).toEqual({ category: "Research" });
    expect(sidebar.sidebarEntries).toEqual([pin, shortcut]);
    confirmation.resolve();
    await move;
    expect(sidebar.sidebarEntries).toEqual([shortcut]);
    await sidebar.updateComplete;
    expect(target.querySelector(`[data-session-key="${key}"]`)).not.toBeNull();
  });

  it.each([
    ["ungrouped", false],
    ["ungrouped", true],
    ["groups", false],
    ["groups", true],
  ] as const)(
    "unpins back into the current %s section without a shared write (read-only: %s)",
    async (section, readOnly) => {
      const key = "agent:main:mine";
      const { sidebar, sessions, gateway, dom } = await fixture(
        { sidebarEntries: [`session:${key}`] },
        undefined,
        section === "groups" ? "group" : "direct",
      );
      if (section === "groups") {
        sidebar.setSessionsEmptyGroupsMode("never");
      }
      if (readOnly) {
        gateway.publish({ hello: gatewayHelloForMethods(["sessions.list"], ["operator.read"]) });
      }
      await sidebar.updateComplete;
      const transfer = createDataTransferStub();
      const target = dom.query(`[data-session-section="${section}"]`)!;
      expect(target).not.toBeNull();
      const row = `[data-session-key="${key}"]`;
      drag(dom.query(`[data-session-section="pinned"] ${row}`)!, "dragstart", transfer);
      expect(drag(target, "dragover", transfer).defaultPrevented).toBe(true);
      drag(target, "drop", transfer);
      await vi.waitFor(() => expect(sidebar.sidebarEntries).toEqual([]));
      await sidebar.updateComplete;
      expect(target.querySelector(row)).not.toBeNull();
      expect(sessions.patch).not.toHaveBeenCalled();
    },
  );

  it("rejects nesting in either direction for visible cron rows", async () => {
    const { sidebar, gateway, sessions, result, dom } = await fixture({ sessionsShowCron: true });
    gateway.publish({
      hello: gatewayHelloForMethods(["sessions.list", "sessions.patch"], ["operator.admin"]),
    });
    const cron = "agent:main:cron:daily",
      first = "agent:main:dashboard:first",
      second = "agent:main:dashboard:second";
    sessions.publishList({
      agentId: "main",
      result: {
        ...result,
        sessions: [first, second, cron].map((key) =>
          Object.assign({}, result.sessions[1]!, {
            key,
            sessionId: key,
            sharingRole: "owner" as const,
          }),
        ),
      },
    });
    await sidebar.updateComplete;
    const row = (key: string) => dom.query(`.sidebar-recent-session[data-session-key="${key}"]`)!;
    const over = (from: string, to: string) => {
      const transfer = createDataTransferStub();
      drag(row(from), "dragstart", transfer);
      const allowed = drag(row(to), "dragover", transfer).defaultPrevented;
      if (!allowed) {
        drag(row(to), "drop", transfer);
      }
      drag(row(from), "dragend", transfer);
      return allowed;
    };
    expect(over(first, second)).toBe(true);
    expect(over(first, cron)).toBe(false);
    expect(over(cron, first)).toBe(false);
    expect(sessions.patch).not.toHaveBeenCalled();
  });

  it("reorders a descriptor-only personal pin without requiring a loaded roster row", async () => {
    const { sidebar, gateway, sessions, result, key, pending, read, dom } =
      await pinLookup("agent:main:unloaded");
    gateway.publish({
      hello: gatewayHelloForMethods(["sessions.describe"], ["operator.sessions.read"]),
    });
    const mine = "session:agent:main:mine";
    const unloaded = `session:${key}`;
    const shortcut = `session-rail:${key}`;
    await update(sidebar, { sidebarEntries: [mine, unloaded, shortcut] });
    pending.resolve({
      session: { ...result.sessions[1]!, key, label: "Off-page pin" },
    });
    await pending.promise;
    await settleLitElement(sidebar);
    const pins = () =>
      [...dom.all('[data-session-section="pinned"] .sidebar-recent-session')].map((row) =>
        row.getAttribute("data-session-key"),
      );
    expect(pins()).toEqual(["agent:main:mine", key]);
    const source = dom.query(`[data-session-section="pinned"] [data-session-key="${key}"]`)!;
    const target = dom.query(
      '[data-session-section="pinned"] [data-session-key="agent:main:mine"]',
    )!;
    expect(source.getAttribute("draggable")).toBe("true");
    const transfer = createDataTransferStub();
    drag(source, "dragstart", transfer);
    drag(target, "dragover", transfer, -1);
    drag(target, "drop", transfer);
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual([unloaded, mine, shortcut]);
    expect(pins()).toEqual([key, "agent:main:mine"]);
    expect(read).toHaveBeenCalledExactlyOnceWith({ key });
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(sessions.groupsPut).not.toHaveBeenCalled();
  });

  it("retires cached pin descriptors when the source changes without reading pins", async () => {
    const { sidebar, sessions, gateway, result, context, provider, dom } = await fixture();
    const key = "agent:other:unloaded";
    const read = vi
      .spyOn(sessions.sessions, "describe")
      .mockResolvedValueOnce({ session: { ...result.sessions[1]!, key, label: "Old source" } })
      .mockResolvedValueOnce({ session: { ...result.sessions[1]!, key, label: "Fresh source" } });
    sidebar.sidebarEntries = [`session-rail:${key}`];
    await settleLitElement(sidebar);
    expect(dom.query('.sidebar-rail a[aria-label="Old source"]')).not.toBeNull();

    sidebar.sidebarEntries = [];
    await sidebar.updateComplete;
    const otherSessions = createSessionsHarness("main", ["agent:main:main"]);
    provider.setContext(createContext(gateway.gateway, otherSessions.sessions));
    await sidebar.updateComplete;
    provider.setContext(context);
    await sidebar.updateComplete;
    sidebar.sidebarEntries = [`session-rail:${key}`];
    await settleLitElement(sidebar);

    expect(read).toHaveBeenCalledTimes(2);
    expect(dom.query('.sidebar-rail a[aria-label="Fresh source"]')).not.toBeNull();
    expect(dom.query('.sidebar-rail a[aria-label="Old source"]')).toBeNull();
  });

  it("retains a lookup across a synchronous host move within the same connection", async () => {
    const { sidebar, result, pending, read, dom } = await pinLookup();
    await update(sidebar, { sidebarEntries: ["session-rail:agent:other:unloaded"] });
    const parent = sidebar.parentElement!;
    sidebar.remove();
    parent.append(sidebar.hostElement);
    pending.resolve({
      session: { ...result.sessions[1]!, key: "agent:other:unloaded", label: "Detached result" },
    });
    await pending.promise;
    await sidebar.updateComplete;
    expect(read).toHaveBeenCalledTimes(1);
    expect(dom.query('.sidebar-rail a[aria-label="Detached result"]')).not.toBeNull();
  });

  it("keeps cached pins while chat loads and skips queued reads after the sidebar is removed", async () => {
    const { sidebar, sessions, result, dom } = await fixture();
    const key = "agent:other:unloaded";
    const bootstrap = sidebar.sessionDataContext!.connectionBootstrap;
    bootstrap.setForegroundRoute("agent:main:selected");
    const read = vi.spyOn(sessions.sessions, "describe").mockResolvedValue({
      session: { ...result.sessions[1]!, key, label: "Current title" },
    });
    sidebar.sidebarEntries = [`session-rail:${key}`];
    sidebar.pinnedSessions.seed([cachedPin(key)]);
    await sidebar.updateComplete;
    expect(dom.query('.sidebar-rail a[aria-label="Saved title"]')).not.toBeNull();
    expect(read).not.toHaveBeenCalled();

    const parent = sidebar.parentElement!;
    sidebar.remove();
    bootstrap.setForegroundRoute(null);
    await bootstrap.run({}, async () => {});
    expect(read).not.toHaveBeenCalled();

    parent.append(sidebar.hostElement);
    await settleLitElement(sidebar);
    expect(read).toHaveBeenCalledExactlyOnceWith({ key });
    expect(dom.query('.sidebar-rail a[aria-label="Current title"]')).not.toBeNull();
  });

  it("uses rows loaded during bootstrap instead of describing queued pins", async () => {
    const { sidebar, sessions, result, dom, append } = await fixture();
    const loadedKey = "agent:main:loaded-during-bootstrap";
    const outsideKey = "agent:other:outside-window";
    const bootstrap = sidebar.sessionDataContext!.connectionBootstrap;
    bootstrap.setForegroundRoute("agent:main:selected");
    const read = vi.spyOn(sessions.sessions, "describe").mockResolvedValue({
      session: { ...result.sessions[1]!, key: outsideKey, label: "Outside window" },
    });
    sidebar.sidebarEntries = [loadedKey, outsideKey].map((key) => `session-rail:${key}`);
    await sidebar.updateComplete;
    expect(read).not.toHaveBeenCalled();

    append({ key: loadedKey, label: "Live row", boardFace: "dashboard" });
    await sidebar.updateComplete;
    bootstrap.setForegroundRoute(null);
    await bootstrap.run({}, async () => {});
    await settleLitElement(sidebar);

    expect(read).toHaveBeenCalledExactlyOnceWith({ key: outsideKey });
    expect(link(sidebar, `session-rail:${loadedKey}`).getAttribute("aria-label")).toBe("Live row");
    expect(link(sidebar, `session-rail:${loadedKey}`).getAttribute("href")).toContain("dashboard");
    expect(dom.query('.sidebar-rail a[aria-label="Outside window"]')).not.toBeNull();
  });

  it("paints a burst of unloaded pins together without changing their saved order", async () => {
    const { sidebar, sessions, result, dom } = await fixture();
    const framesClock = createFrameClock();
    const frames = framesClock.frames;

    vi.stubGlobal("requestAnimationFrame", framesClock.request);
    vi.stubGlobal("cancelAnimationFrame", framesClock.cancel);
    const keys = Array.from({ length: 30 }, (_, index) => `agent:other:pin-${index}`);
    const reads = keys.map(() =>
      createDeferred<Awaited<ReturnType<typeof sessions.sessions.describe>>>(),
    );
    vi.spyOn(sessions.sessions, "describe").mockImplementation(
      ({ key }) => reads[keys.indexOf(key)]!.promise,
    );
    await update(sidebar, { sidebarEntries: keys.map((key) => `session-rail:${key}`) });
    const render = vi.spyOn(getAppSidebarOwner(sidebar.hostElement)!, "commitRender");
    for (const [index, pending] of reads.entries()) {
      pending.resolve({
        session: { ...result.sessions[1]!, key: keys[index]!, label: `Pinned ${index}` },
      });
      await pending.promise;
      await sidebar.updateComplete;
    }
    expect(render).not.toHaveBeenCalled();
    for (const callback of frames.values()) {
      callback(0);
    }
    frames.clear();
    await sidebar.updateComplete;
    expect(render).toHaveBeenCalledTimes(1);
    expect(
      [...dom.all(".sidebar-rail [data-sidebar-entry]")].map((row) =>
        row.getAttribute("data-sidebar-entry"),
      ),
    ).toEqual(keys.map((key) => `session-rail:${key}`));
  });

  it.each(["not-found", "failure"] as const)(
    "hides %s sessions and unavailable destinations without pruning or retrying",
    async (outcome) => {
      const { sidebar, pending, read, navigate, dom } = await pinLookup("agent:other:missing");
      const showToast = vi.spyOn(toast, "showToast");
      sidebar.enabledRouteIds = ["chat"];
      const entries = [
        "session-rail:agent:other:missing",
        "route:usage",
        "plugin:missing/navigation",
      ];
      await update(sidebar, { sidebarEntries: entries });
      const cached = cachedPin("agent:other:missing");
      await seed(sidebar, [cached]);
      expect(dom.query('.sidebar-rail a[aria-label="Saved title"]')).not.toBeNull();
      if (outcome === "failure") {
        pending.reject(new Error("Unavailable"));
      } else {
        pending.resolve({ session: null });
      }
      await pending.promise.catch(() => undefined);
      await settleLitElement(sidebar);
      await seed(sidebar, [cached]);
      expect(dom.all(".sidebar-rail__pin")).toHaveLength(0);
      expect(sidebar.sidebarEntries).toEqual(entries);
      expect(read).toHaveBeenCalledTimes(1);
      expect(showToast).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each(["success", "failure"] as const)(
    "does not publish a superseded connection lookup (%s)",
    async (outcome) => {
      const { sidebar, gateway, result, pending, read, navigate, dom } = await pinLookup(
        undefined,
        true,
      );
      const showToast = vi.spyOn(toast, "showToast");
      await update(sidebar, { sidebarEntries: ["session-rail:agent:other:unloaded"] });
      expect(read).toHaveBeenCalledTimes(1);
      gateway.publish({ phase: "reconnecting" });
      await sidebar.updateComplete;
      gateway.publish({ phase: "connected" });
      await sidebar.updateComplete;
      if (outcome === "success") {
        pending.resolve({
          session: { ...result.sessions[1]!, key: "agent:other:unloaded", label: "Old connection" },
        });
      } else {
        pending.reject(new Error("Old connection"));
      }
      await pending.promise.catch(() => undefined);
      await sidebar.updateComplete;
      expect(read).toHaveBeenCalledTimes(2);
      expect(dom.all(".sidebar-rail__pin")).toHaveLength(0);
      expect(navigate).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
    },
  );

  it("stores only stable person references", () => {
    expect(
      normalizeSidebarEntries(["person:self", "person:self", "person:  ", "person:display name"]),
    ).toEqual(["person:self"]);
  });
});
