import { describe, expect, it } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createGateway, createSessions, mountSidebar } from "../app-sidebar.ts";
import { settleLitElement } from "../lit-settle.ts";
import "../../components/app-sidebar.tsx";

describe("AppSidebar catalog session visibility", () => {
  const mountCatalog = async (
    grouping: "project" | "none",
    sessionCount = 7,
    nextCursor?: string,
    cwd = (_index: number) => "/workspace/openclaw",
  ) => {
    const gateway = createGateway({} as GatewayBrowserClient);
    const { sidebar } = await mountSidebar(gateway, createSessions("main", ["agent:main:main"]));
    (
      sidebar as typeof sidebar & {
        catalogProjectGrouping: "project" | "none";
      }
    ).catalogProjectGrouping = grouping;
    sidebar.sessionData.sessionCatalogs = [
      {
        id: "codex",
        label: "Codex",
        capabilities: { continueSession: true, archive: false },
        hosts: [
          {
            hostId: "gateway:local",
            label: "Local Codex",
            kind: "gateway",
            connected: true,
            nextCursor,
            sessions: Array.from({ length: sessionCount }, (_, index) => ({
              threadId: `thread-${index + 1}`,
              name: `Session ${index + 1}`,
              cwd: cwd(index),
              status: "stored" as const,
              archived: false,
              canContinue: true,
              canArchive: false,
            })),
          },
        ],
      },
    ];
    sidebar.sessionData.requestSessionDataUpdate();
    await settleLitElement(sidebar);
    return sidebar;
  };

  const verifyExpansion = async (
    container: HTMLElement,
    sidebar: HTMLElement & { updateComplete: Promise<boolean> },
  ) => {
    const rows = () => container.querySelectorAll("[data-session-key]").length;
    const pagingButton = () =>
      container.querySelector<HTMLButtonElement>(".sidebar-session-pagination__button");

    expect(rows()).toBe(5);
    expect(pagingButton()?.getAttribute("aria-label")).toBe("Show more");

    pagingButton()?.click();
    await settleLitElement(sidebar);

    expect(rows()).toBe(7);
    expect(pagingButton()?.getAttribute("aria-label")).toBe("Show less");

    pagingButton()?.click();
    await settleLitElement(sidebar);

    expect(rows()).toBe(5);
    expect(pagingButton()?.getAttribute("aria-label")).toBe("Show more");
  };

  it("limits project groups until the user expands them", async () => {
    const sidebar = await mountCatalog("project");

    const project = sidebar.querySelector<HTMLElement>(
      '[data-session-catalog-project="project:/workspace/openclaw"]',
    );
    const projectGroup = project?.closest<HTMLElement>(".sidebar-session-catalog-project");
    expect(projectGroup).not.toBeNull();
    await verifyExpansion(projectGroup!, sidebar);
  });

  it("limits flat host groups until the user expands them", async () => {
    const sidebar = await mountCatalog("none");
    const host = sidebar.querySelector<HTMLElement>(".sidebar-session-catalog-host");
    expect(host).not.toBeNull();
    await verifyExpansion(host!, sidebar);
  });

  it.each(["none", "project"] as const)(
    "shows the catalog cursor after held %s rows",
    async (grouping) => {
      const sidebar = await mountCatalog(grouping, 7, "next");
      const section = sidebar.querySelector<HTMLElement>('[data-session-section="catalog:codex"]')!;
      const remote = () =>
        section.querySelector<HTMLButtonElement>("[data-session-catalog-load-more]");
      const show = () =>
        section.querySelector<HTMLButtonElement>('button[aria-label="Show more"]')!;
      expect(remote()).toBeNull();
      if (grouping === "project") {
        const heading = section.querySelector<HTMLButtonElement>(
          ".sidebar-session-catalog-project__head",
        )!;
        heading.click();
        await settleLitElement(sidebar);
        expect(remote()?.disabled).toBe(false); // A closed project must not block catalog discovery.
        heading.click();
        await settleLitElement(sidebar);
        expect(remote()).toBeNull();
      }
      show().click();
      await settleLitElement(sidebar);
      expect(section.querySelectorAll("[data-session-key]")).toHaveLength(7);
      expect(remote()?.textContent?.trim()).toBe("Show more");
    },
  );

  it("keeps catalog discovery available across project groups", async () => {
    const sidebar = await mountCatalog("project", 8, "second-page", (index) =>
      index === 7 ? "/workspace/other" : "/workspace/openclaw",
    );
    expect(sidebar.querySelectorAll(".sidebar-session-catalog-project__head")).toHaveLength(2);
    expect(sidebar.querySelectorAll("[data-catalog-session-key]")).toHaveLength(6);
    expect(
      sidebar.querySelector<HTMLButtonElement>('[data-session-catalog-load-more="codex"]')
        ?.disabled,
    ).toBe(false);
  });

  it("omits the control when a group has five sessions", async () => {
    const sidebar = await mountCatalog("none", 5);
    const host = sidebar.querySelector<HTMLElement>(".sidebar-session-catalog-host");

    expect(host?.querySelectorAll("[data-session-key]")).toHaveLength(5);
    expect(host?.querySelector(".sidebar-session-pagination__button")).toBeNull();
  });
});
