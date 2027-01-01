import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import type { SessionCatalogSession } from "../../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import {
  catalogPage,
  createGateway,
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
} from "../app-sidebar.ts";
import { closeArchiveUndoToast } from "../archive-undo-window.ts";
import { createGatewayRequestMock, createTestGatewayClient } from "../gateway-client.ts";
import { settleLitElement } from "../lit-settle.ts";
import { waitForSolid } from "../solid-settle.ts";
import "../../components/app-sidebar.tsx";

const key = "agent:main:adopted";
const seed = { threadId: "native", name: "Native session", sessionKey: key };
type Sidebar = Awaited<ReturnType<typeof mountSidebar>>["sidebar"];

async function publish(sidebar: Sidebar, catalogs: ReturnType<typeof catalogPage>["catalogs"]) {
  sidebar.sessionData.sessionCatalogs = catalogs;
  sidebar.sessionData.requestSessionDataUpdate();
  await settleLitElement(sidebar);
}

async function fixture(
  native: Partial<SessionCatalogSession> = {},
  live: Partial<GatewaySessionRow> = {},
  archive = true,
  terminalAvailable = false,
) {
  const { sessions } = createSessionsHarness("main", ["agent:main:main", key]);
  Object.assign(sessions.state.result!.sessions[1]!, live);
  const { sidebar } = await mountSidebar(createGateway({} as GatewayBrowserClient), sessions);
  sidebar.terminalAvailable = terminalAvailable;
  const catalogs = catalogPage([seed]).catalogs;
  catalogs[0]!.capabilities.archive = archive;
  const nativeRow = catalogs[0]!.hosts[0]!.sessions[0]!;
  Object.assign(nativeRow, native);
  const update = async (patch: Partial<SessionCatalogSession>) => {
    Object.assign(nativeRow, patch);
    await publish(sidebar, structuredClone(catalogs));
  };
  await update({});
  const query: Sidebar["querySelector"] = sidebar.querySelector.bind(sidebar);
  return { sidebar, sessions, query, update };
}

describe("AppSidebar catalog row lifecycle", () => {
  it("keeps an adopted catalog row archived after it leaves the active roster", async () => {
    const row: GatewaySessionRow = { key, sessionId: "adopted-id", kind: "direct", updatedAt: 1 };
    let archived = false;
    const request = createGatewayRequestMock(async (method, params) => {
      if (method === "sessions.list") {
        return sessionsResult(archived ? [] : [row], archived ? 2 : 1);
      }
      if (method === "sessions.patch") {
        expect(params).toMatchObject({ key, expectedSessionId: row.sessionId, archived: true });
        archived = isRecord(params) && params.archived === true;
        return { ok: true, key, entry: { sessionId: row.sessionId, updatedAt: 2, archivedAt: 2 } };
      }
      return {};
    });
    const gateway = createGatewayHarness(createTestGatewayClient(request));
    const sessions = createTestSessionCapability(gateway.gateway);
    await sessions.refresh({ agentId: "main", force: true });
    const { sidebar } = await mountSidebar(gateway.gateway, sessions);
    sidebar.connected = true;
    await publish(sidebar, catalogPage([seed]).catalogs);
    const archive = sidebar.querySelector<HTMLButtonElement>(
      `[data-session-key="${key}"] [data-sidebar-session-archive]`,
    );
    expect(archive?.disabled).toBe(false);
    const operation = vi.spyOn(sidebar.sessionOrganizer, "archiveSessionWithUndo");
    archive!.click();
    await operation.mock.results[0]!.value;
    await closeArchiveUndoToast();
    await vi.waitFor(() => expect(sessions.archiveVisibility(key)).toBe("archived"));
    await sidebar.updateComplete;
    expect(archived).toBe(true);
    expect(sessions.state.result?.sessions).toEqual([]);
    expect(sidebar.querySelector(`[data-session-key="${key}"]`)).toBeNull();
  });

  it.each([
    { label: undefined, expected: "Captured native title" },
    { label: "Operator chosen label", expected: "Operator chosen label" },
  ])(
    "keeps the adopted session name $expected after a native rename",
    async ({ label, expected }) => {
      const { query } = await fixture(
        { name: "Renamed upstream" },
        { label, displayName: "Captured native title", boardFace: "dashboard" },
      );
      const row = query(`[data-session-key="${key}"]`);
      expect(row?.querySelector(".sidebar-recent-session__name")?.textContent).toBe(expected);
      expect(
        row?.querySelector("[data-sidebar-session-archive]")?.getAttribute("aria-label"),
      ).toContain(expected);
      expect(row?.querySelector("a")?.getAttribute("href")).toBe("/dashboard/main/adopted");
    },
  );

  it.each([false, true])(
    "keeps the source icon mounted across same-source catalog updates (adopted: %s)",
    async (adopted) => {
      const { sessions } = createSessionsHarness("main", ["agent:main:main", key]);
      const { sidebar } = await mountSidebar(createGateway({} as GatewayBrowserClient), sessions);
      sidebar.sessionsShowSourceIcons = true;
      const [catalog] = catalogPage(
        [{ ...seed, sessionKey: adopted ? key : undefined }],
        undefined,
        "openai",
      ).catalogs;
      catalog!.label = "OpenAI";
      const refresh = () => publish(sidebar, [structuredClone(catalog!)]);
      const cue = () => sidebar.querySelector("[data-catalog-session-key] .session-source-icon");
      await refresh();
      const initial = cue();
      expect(initial?.getAttribute("aria-label")).toBe("OpenAI");
      catalog!.hosts[0]!.sessions[0]!.name = "Revised transcript";
      await refresh();
      expect(cue()).toBe(initial);
      catalog!.label = "Workspace history";
      await refresh();
      expect(cue()?.getAttribute("aria-label")).toBe("Workspace history");
    },
  );

  it("keeps one Beam source and the focused link through adoption and release", async () => {
    const continuation = "agent:main:dashboard:continued";
    const { sessions } = createSessionsHarness("main", ["agent:main:main", continuation]);
    const { sidebar } = await mountSidebar(createGateway({} as GatewayBrowserClient), sessions);
    const [catalog] = catalogPage(
      [{ threadId: "snapshot", name: "Review" }],
      undefined,
      "beam",
    ).catalogs;
    catalog!.label = "Beam";
    const snapshot = catalog!.hosts[0]!.sessions[0]!;
    snapshot.canContinue = false;
    snapshot.canArchive = false;
    const snapshotHref = "/chat/main?catalog=beam&host=gateway%3Alocal&thread=snapshot";
    await publish(sidebar, [structuredClone(catalog!)]);
    expect(sidebar.querySelector("[data-catalog-session-key] a")).not.toBeNull();
    expect(sidebar.querySelector(".session-source-icon")).toBeNull();
    sidebar.sessionsShowSourceIcons = true;
    const render = async (sessionKey?: string) => {
      snapshot.sessionKey = sessionKey;
      await publish(sidebar, [structuredClone(catalog!)]);
      const rows = sidebar.querySelectorAll("[data-catalog-session-key]");
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.getAttribute("data-catalog-session-key")).toBe(
        "catalog:beam:gateway%3Alocal:snapshot",
      );
      const link = row.querySelector<HTMLAnchorElement>(".sidebar-recent-session__link")!;
      expect(link.getAttribute("href")).toBe(
        sessionKey ? "/chat/main/dashboard/continued" : snapshotHref,
      );
      const icons = link.querySelectorAll(".session-source-icon");
      expect(icons).toHaveLength(1);
      expect(icons[0]?.getAttribute("aria-label")).toBe("Beam");
      await waitForSolid(() => {
        expect(
          icons[0]?.querySelector<HTMLElement>(".session-css-icon")?.style.maskImage,
        ).toContain("data:image/svg+xml");
      });
      expect(row.querySelector("[data-catalog-session-menu]") !== null).toBe(!sessionKey);
      expect(row.querySelector("[data-sidebar-session-archive]") !== null).toBe(
        Boolean(sessionKey),
      );
      return link;
    };
    const link = await render();
    link.focus();
    const adopted = await render(continuation);
    expect(sidebar.querySelectorAll(`[data-session-key="${continuation}"]`)).toHaveLength(1);
    expect(document.activeElement).toBe(adopted);
    const released = await render();
    expect(document.activeElement).toBe(released);
  });

  it("uses catalog colors only until the live session owns the row", async () => {
    const { query, update } = await fixture({ sessionKey: undefined, color: "cyan" });
    const row = () => query<HTMLElement>("[data-catalog-session-key]");
    expect(row()?.classList.contains("sidebar-recent-session--colored")).toBe(true);
    expect(row()?.style.getPropertyValue("--session-color")).toBe("var(--session-color-cyan)");
    await update({ sessionKey: key });
    expect(row()?.classList.contains("sidebar-recent-session--colored")).toBe(false);
    expect(row()?.style.getPropertyValue("--session-color")).toBe("");
  });

  it.each(["open", "closed"])(
    "keeps %s menu focus through row adoption and release",
    async (menuState) => {
      const { sidebar, query, update } = await fixture({ sessionKey: undefined });
      const trigger = query<HTMLButtonElement>("[data-catalog-session-menu]")!;
      trigger.focus();
      expect(document.activeElement).toBe(trigger);
      if (menuState === "open") {
        trigger.click();
      }
      await sidebar.updateComplete;
      expect(query("openclaw-catalog-session-menu") !== null).toBe(menuState === "open");
      await update({ sessionKey: key });
      await Promise.resolve();
      await sidebar.updateComplete;
      const adoptedMenu = query<HTMLAnchorElement>(
        `[data-session-key="${key}"] .sidebar-recent-session__link`,
      );
      expect(query("openclaw-catalog-session-menu")).toBeNull();
      expect(document.activeElement).toBe(adoptedMenu);

      if (menuState === "open") {
        adoptedMenu!.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 20,
            clientY: 30,
          }),
        );
        await sidebar.updateComplete;
      }
      expect(query("openclaw-session-menu") !== null).toBe(menuState === "open");
      await update({ sessionKey: undefined });
      await Promise.resolve();
      await sidebar.updateComplete;
      const releasedLink = query<HTMLAnchorElement>(
        "[data-catalog-session-key] .sidebar-recent-session__link",
      );
      expect(releasedLink).not.toBe(adoptedMenu);
      expect(query("openclaw-session-menu")).toBeNull();
      expect(query("openclaw-catalog-session-menu")).toBeNull();
      expect(document.activeElement).toBe(releasedLink);
    },
  );

  it.each([
    { catalog: false, session: true },
    { catalog: true, session: false },
    { catalog: true, session: true },
  ])(
    "keeps native actions independent of catalog archive=$catalog and source archive=$session",
    async ({ catalog, session }) => {
      const { sidebar, query } = await fixture(
        { canArchive: session, canOpenTerminal: true },
        {},
        catalog,
        true,
      );
      const row = query<HTMLElement>(`[data-session-key="${key}"]`);
      const eventOptions = { bubbles: true, cancelable: true };
      for (const event of [
        new MouseEvent("contextmenu", { ...eventOptions, clientX: 20, clientY: 30 }),
        new KeyboardEvent("keydown", { ...eventOptions, key: "ContextMenu" }),
        new KeyboardEvent("keydown", { ...eventOptions, key: "F10", shiftKey: true }),
      ]) {
        row!.dispatchEvent(event);
        await sidebar.updateComplete;
        const menu = query("openclaw-session-menu");
        expect(menu).not.toBeNull();
        expect(menu?.querySelector('[data-value="rename"]')).not.toBeNull();
        expect(menu?.querySelector('[data-value="toggle-archived"]')).not.toBeNull();
        expect(query("openclaw-catalog-session-menu")).toBeNull();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await sidebar.updateComplete;
        expect(query("openclaw-session-menu")).toBeNull();
      }
    },
  );

  it("clears marquee state when a catalog label changes", async () => {
    const { query, update } = await fixture({
      sessionKey: undefined,
      name: "A long catalog session title",
    });
    const selector = "[data-catalog-session-key] .sidebar-recent-session__name";
    const oldLabel = query<HTMLElement>(selector);
    expect(oldLabel?.textContent).toBe("A long catalog session title");
    oldLabel?.classList.add("hover-marquee--scrolling");
    oldLabel?.style.setProperty("--hover-marquee-shift", "-80px");
    await update({ name: "Short" });
    const label = query<HTMLElement>(selector);
    expect(label?.textContent).toBe("Short");
    expect(label?.classList.contains("hover-marquee--scrolling")).toBe(false);
    expect(label?.style.getPropertyValue("--hover-marquee-shift")).toBe("");
  });

  it("clears adopted marquee state when its live pull request appears", async () => {
    const { sidebar, sessions, query } = await fixture();
    const row = query<HTMLElement>(`[data-session-key="${key}"]`);
    const oldLabel = row?.querySelector<HTMLElement>(".hover-marquee");
    oldLabel?.classList.add("hover-marquee--scrolling");
    oldLabel?.style.setProperty("--hover-marquee-shift", "-80px");
    sessions.setPullRequestSummary(key, { numbers: [125820], state: "open" });
    await settleLitElement(sidebar);
    const label = row?.querySelector<HTMLElement>(".hover-marquee");
    expect(label).not.toBe(oldLabel);
    expect(label?.classList.contains("hover-marquee--scrolling")).toBe(false);
    expect(row?.querySelector(".session-row-badge--pull-request")).not.toBeNull();
  });
});
