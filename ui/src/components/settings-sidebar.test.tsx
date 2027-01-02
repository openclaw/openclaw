/* @vitest-environment jsdom */

import { createSignal, type Setter } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentityResult } from "../api/types.ts";
import { currentThemeBranding, setCurrentThemeBranding } from "../app/theme-branding.ts";
import { i18n, t } from "../i18n/index.ts";
import { pt_BR } from "../i18n/locales/pt-BR.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import type { AgentSelectElement } from "./agent-select.tsx";
import { saveIndicatorProps as saveIndicator } from "./settings-save-indicator.test-support.ts";
import { renderSettingsSidebar as SettingsSidebar } from "./settings-sidebar.tsx";
import "./tooltip.ts";

let container: HTMLDivElement;
type SidebarProps = Parameters<typeof SettingsSidebar>[0];
let updateSidebar: Setter<SidebarProps> | undefined;

function sidebarProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    ...sidebarAgentProps(),
    basePath: "",
    activeRouteId: "appearance",
    connectionStatus: null,
    lastError: null,
    gatewayVersion: "",
    searchQuery: "",
    onExit: vi.fn(),
    onRetryConnect: vi.fn(),
    onNavigate: vi.fn(),
    onSearchQueryChange: vi.fn(),
    saveIndicator: saveIndicator(),
    ...overrides,
  };
}

function render(overrides: Partial<SidebarProps> = {}): void {
  const props = sidebarProps(overrides);
  if (!updateSidebar) {
    const [value, setValue] = createSignal(props);
    updateSidebar = setValue;
    mountSolid(() => <SettingsSidebar {...value()} />, { container });
  } else {
    updateSidebar(props);
  }
  flush();
}

function labels(selector = ".settings-sidebar__item-label") {
  return [...container.querySelectorAll(selector)].map((item) => item.textContent?.trim());
}

function requestedIdentityIds(ensure: SidebarProps["agentIdentity"]["ensure"]) {
  return [...new Set(vi.mocked(ensure).mock.calls.flatMap(([ids]) => ids))].toSorted((a, b) =>
    (a ?? "").localeCompare(b ?? ""),
  );
}

function searchHarness(initialQuery: string, overrides: Partial<SidebarProps> = {}) {
  let searchQuery = initialQuery;
  const rerender = () =>
    render({
      ...overrides,
      searchQuery,
      onSearchQueryChange: (next) => {
        searchQuery = next;
        rerender();
      },
    });
  rerender();
  const input = container.querySelector<HTMLInputElement>(".settings-sidebar__search-input")!;
  return {
    input,
    get value() {
      return searchQuery;
    },
    enter: (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
  };
}

type SearchBlock = NonNullable<SidebarProps["searchBlockMatches"]>[number];
function block(
  routeId: SearchBlock["routeId"],
  label: string,
  hash: string,
  options: Partial<Pick<SearchBlock, "search" | "pathname">> = {},
): SearchBlock {
  return { routeId, label, hash, ...options };
}

const sidebarAgentProps = () => ({
  agents: [
    { id: "main", name: "Main" },
    { id: "research", name: "Research" },
  ],
  agentIdentity: {
    get: () => null,
    entries: () => [],
    ensure: vi.fn(async () => {}),
    invalidate: () => {},
    subscribe: () => () => {},
  },
  settingsAgentSelection: {
    state: { selectedId: "main", scopeId: "main" },
    intentRevision: 0,
    set: vi.fn(),
    setScope: vi.fn(),
    subscribe: () => () => {},
  },
});

beforeEach(async () => {
  updateSidebar = undefined;
  await i18n.setLocale("en");
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  i18n.registerTranslation("pt-BR", pt_BR);
  await i18n.setLocale("en");
  container.remove();
});

describe("settings sidebar search", () => {
  it("keeps Usage and Logs copy narrow until the first search without replacing the input", async () => {
    for (const activeRouteId of ["usage", "logs"] as const) {
      render({ activeRouteId });
      expect(labels()).toContain("Appearance");
      expect(t("configView.chatPrefs.title")).toBe("configView.chatPrefs.title");
    }
    const search = searchHarness("", {
      activeRouteId: "logs",
      searchParams: { query: "collapse task progress", schema: null, value: null, uiHints: {} },
    });
    search.input.focus();
    search.enter("collapse task progress");
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(labels(".settings-sidebar__subitem-label")).toContain("Chat"));
    expect(container.querySelector(".settings-sidebar__search-input")).toBe(search.input);
    expect(document.activeElement).toBe(search.input);
    expect(search.input.value).toBe("collapse task progress");
  });

  it("keeps save recovery available in the embedded page header", async () => {
    const onRetry = vi.fn();
    render({
      presentation: "embed-page",
      saveIndicator: {
        ...saveIndicator(),
        status: "error",
        lastError: "Couldn’t save settings. Try again.",
        onRetry,
      },
    });
    expect(container.querySelector<HTMLElement>(".settings-sidebar")).toBeNull();
    await vi.waitFor(() => {
      const retry = container.querySelector<HTMLButtonElement>(
        ".native-embed-header .settings-save-indicator__action",
      );
      expect(retry?.textContent?.trim()).toBe("Retry");
    });
    container.querySelector<HTMLButtonElement>(".settings-save-indicator__action")!.click();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("leaves the agent choice to the Usage page inside the Android app", () => {
    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "android", formFactor: "phone" });
    try {
      render({ presentation: "embed-page", activeRouteId: "devices" });
      expect(container.querySelector("openclaw-agent-select")).not.toBeNull();
      render({ presentation: "embed-page", activeRouteId: "usage" });
      expect(container.querySelector("openclaw-agent-select")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps Models selected while its setup flow is open", () => {
    render({
      activeRouteId: "model-setup",
    });

    const active = container.querySelector<HTMLAnchorElement>(
      '.settings-sidebar__item[href="/settings/model-providers"]',
    );
    expect(active?.classList.contains("settings-sidebar__item--active")).toBe(true);
    expect(active?.getAttribute("aria-current")).toBe("page");
    expect(active?.textContent?.trim()).toBe("Models");
  });

  it.each(["OpenClaw", "Moonbase"])(
    "links Ask %s and follows branding publications",
    (brandName) => {
      const original = currentThemeBranding();
      const onNavigate = vi.fn();
      render({ onNavigate });
      try {
        if (brandName === "Moonbase") {
          setCurrentThemeBranding({ ...original, brandName });
          flush();
        }
        const link = container.querySelector<HTMLAnchorElement>(
          '.settings-sidebar__item[href="/custodian"]',
        );
        expect(link?.textContent?.trim()).toBe(`Ask ${brandName}`);
        link?.click();
        expect(onNavigate).toHaveBeenCalledWith("custodian");
      } finally {
        setCurrentThemeBranding(original);
        flush();
      }
    },
  );

  it("does not match the middle of a word for a short query", () => {
    render({
      searchQuery: "cp",
      searchBlockMatches: [block("connection", "This computer", "#settings-connection-host")],
    });

    const resultLabels = labels(".settings-sidebar__item-label, .settings-sidebar__subitem-label");
    expect(resultLabels).toEqual(["This computer"]);
    expect(labels(".settings-sidebar__subitem-page")).toEqual(["Gateway"]);
  });

  it("shows only name matches when a page or section name matches", () => {
    render({
      searchQuery: "mcp",
      searchBlockMatches: [
        block("appearance", "Language", "#settings-language", {
          search: "?section=__appearance__",
        }),
        block("mcp", "MCP", "#config-section-mcp", { search: "?section=mcp" }),
      ],
    });

    expect(labels(".settings-sidebar__item-label, .settings-sidebar__subitem-label")).toEqual([
      "MCP",
    ]);
  });

  it("navigates to a matching section from a row that names its page", () => {
    const onNavigate = vi.fn();
    render({
      searchQuery: "language",
      searchBlockMatches: [
        block("appearance", "Language", "#settings-language", {
          search: "?section=__appearance__",
        }),
      ],
      onNavigate,
    });

    expect(labels(".settings-sidebar__item-label")).toEqual([]);
    const language = container.querySelector<HTMLAnchorElement>(
      '.settings-sidebar__item[href="/settings/appearance?section=__appearance__#settings-language"]',
    );
    expect(language?.querySelector(".settings-sidebar__item-icon svg")).not.toBeNull();
    expect(language?.querySelector(".settings-sidebar__subitem-page")?.textContent).toBe(
      "Appearance",
    );
    language?.click();
    expect(onNavigate).toHaveBeenCalledWith("appearance", {
      search: "?section=__appearance__",
      hash: "#settings-language",
    });
  });

  it("gives section rows the embedded list's chevron", () => {
    render({
      presentation: "embed-list",
      searchQuery: "language",
      searchBlockMatches: [block("appearance", "Language", "#settings-language")],
    });

    expect(
      container.querySelector(".settings-sidebar__subitem .settings-row__chevron"),
    ).not.toBeNull();
  });

  it("falls back to description and keyword matches only when no name matches", () => {
    render({
      searchQuery: "chromium",
      searchBlockMatches: [
        block("infrastructure", "Browser", "#config-section-browser", {
          search: "?section=browser",
        }),
      ],
    });
    expect(labels(".settings-sidebar__subitem-label")).toEqual(["Browser"]);

    render({
      searchQuery: "infrastructure",
      searchBlockMatches: [
        block("infrastructure", "Browser", "#config-section-browser", {
          search: "?section=browser",
        }),
      ],
    });
    expect(labels(".settings-sidebar__item-label, .settings-sidebar__subitem-label")).toEqual([
      "Infrastructure",
    ]);
  });

  it("finds Agent defaults by page name after its sidebar demotion", () => {
    render({
      activeRouteId: "agents",
      searchQuery: "agent defaults",
    });

    const result = container.querySelector<HTMLAnchorElement>(
      '.settings-sidebar__item[href="/settings/ai-agents"]',
    );
    expect(result?.textContent?.trim()).toBe("Agent defaults");
  });

  it("excludes admin-only pages and config blocks from non-admin search", () => {
    render({
      canAdmin: false,
      searchQuery: "security",
      searchBlockMatches: [block("security", "Security policy", "#config-section-security")],
    });

    expect(container.querySelector<HTMLElement>('a[href="/settings/security"]')).toBeNull();
    expect(container.querySelector<HTMLElement>('a[href$="#config-section-security"]')).toBeNull();
    expect(container.querySelector<HTMLElement>('a[href="/settings/approvals"]')).not.toBeNull();
  });

  it("keeps Memory search results on the canonical Settings tab path", () => {
    const onNavigate = vi.fn();
    render({
      basePath: "/ui",
      activeRouteId: "memory",
      activePathname: "/ui/settings/memory/settings",
      activeHash: "#memory-backend",
      searchQuery: "backend",
      searchBlockMatches: [
        block("memory", "Memory", "#memory-backend", { pathname: "/ui/settings/memory/settings" }),
      ],
      onNavigate,
    });

    const link = container.querySelector<HTMLAnchorElement>(
      '.settings-sidebar__subitem[href="/ui/settings/memory/settings#memory-backend"]',
    );
    expect(link).not.toBeNull();
    expect(link?.getAttribute("aria-current")).toBe("location");
    link?.click();
    expect(onNavigate).toHaveBeenCalledWith("memory", {
      pathname: "/ui/settings/memory/settings",
      hash: "#memory-backend",
    });
  });

  it("filters localized routes and groups while preserving navigation", () => {
    const onNavigate = vi.fn();
    const { input, enter: enterQuery } = searchHarness("", { onNavigate });
    const allLabels = labels();
    expect(input).toMatchObject({ ariaLabel: "Search settings", placeholder: "Search" });
    expect(allLabels).not.toContain("Activity");
    expect(allLabels).not.toContain("Sessions");
    expect(allLabels).toContain("Privacy & security");
    expect(allLabels.indexOf("Updates")).toBe(allLabels.indexOf("Logs") + 1);
    expect(allLabels.indexOf("About")).toBe(allLabels.indexOf("Updates") + 1);

    enterQuery("  ThEmE  ");
    expect(labels()).toEqual(["Appearance"]);

    enterQuery("connections");
    expect(labels()).toEqual([
      "Gateway",
      "Channels",
      "Communications",
      "Talk",
      "Devices",
      "Cloud environments",
    ]);

    enterQuery("does-not-exist");
    expect(labels()).toEqual([]);
    expect(container.querySelector<HTMLElement>('[role="status"]')?.textContent?.trim()).toBe(
      "No settings match your search.",
    );

    container.querySelector<HTMLButtonElement>(".settings-sidebar__search-clear")?.click();
    expect(labels()).toEqual(allLabels);
    expect(document.activeElement).toBe(input);

    enterQuery("channel");
    container
      .querySelector<HTMLAnchorElement>('.settings-sidebar__item[href="/settings/channels"]')
      ?.click();
    expect(onNavigate).toHaveBeenCalledWith("channels");
  });

  it("clears a focused search before Escape exits Settings", () => {
    const onExit = vi.fn();
    const search = searchHarness("gateway", { onExit });
    const { input } = search;
    expect(input).not.toBeNull();
    input?.focus();

    input?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(onExit).not.toHaveBeenCalled();

    input?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(onExit).toHaveBeenCalledOnce();
  });

  it("clears native search text while asynchronous results hold the previous query", async () => {
    const prepared = Promise.withResolvers<void>();
    const prepareLocale = vi.spyOn(i18n, "prepareLocale").mockReturnValue(prepared.promise);
    const onExit = vi.fn();
    const search = searchHarness("", {
      onExit,
      searchParams: { query: "appearance", schema: null, value: null, uiHints: {} },
    });
    search.input.focus();
    try {
      search.enter("appearance");
      await vi.waitFor(() => expect(prepareLocale).toHaveBeenCalled());
      expect(search.input.value).toBe("appearance");
      search.input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(onExit).not.toHaveBeenCalled();
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search.input);
    } finally {
      prepared.resolve();
      prepareLocale.mockRestore();
      await prepared.promise;
      flush();
    }
    await waitForSolid(() => expect(search.input.value).toBe(""));
    expect(container.querySelector(".settings-sidebar__search-input")).toBe(search.input);
  });

  it("lists a group's pages after name matches when the query is its exact name", () => {
    render({
      searchQuery: "connections",
      searchBlockMatches: [block("profile", "GitHub connections", "#profile-github")],
    });

    expect(labels(".settings-sidebar__item-label, .settings-sidebar__subitem-label")).toEqual([
      "GitHub connections",
      "Gateway",
      "Channels",
      "Communications",
      "Talk",
      "Devices",
      "Cloud environments",
    ]);
  });

  it("lists only title and section names, without repeating a listed page", () => {
    render({
      searchQuery: "agent",
      searchBlockMatches: [
        block("ai-agents", "Agents", "#config-section-agents", { search: "?section=agents" }),
        block("profile", "Personal instructions", "#profile-instructions"),
        block("security", "Agent sandbox", "#agent-sandbox"),
      ],
    });

    expect(labels(".settings-sidebar__item-label, .settings-sidebar__subitem-label")).toEqual([
      "Agents",
      "Agent defaults",
      "Agent sandbox",
    ]);
  });

  it("clears an empty search from its own empty state", () => {
    const search = searchHarness("zzzz", { searchBlockMatches: [] });
    const clear = container.querySelector<HTMLButtonElement>(
      ".settings-sidebar__empty--search button",
    )!;
    expect(clear.textContent).toBe("Clear settings search");
    clear.click();
    flush();
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search.input);
    expect(container.querySelector(".settings-sidebar__empty")).toBeNull();
  });

  it("searches from the embedded settings list", () => {
    const search = searchHarness("", { presentation: "embed-list", searchBlockMatches: [] });
    search.enter("appearance");
    flush();
    expect(labels()).toEqual(["Appearance"]);
  });

  it("sends Escape from an empty search up a level", () => {
    const onExit = vi.fn();
    const onEscape = vi.fn();
    render({ activeRouteId: "lobsterdex", onExit, onEscape });
    expect(
      container.querySelector('.settings-sidebar__item[href="/settings/appearance"]')?.className,
    ).toContain("settings-sidebar__item--active");

    container
      .querySelector<HTMLInputElement>(".settings-sidebar__search-input")
      ?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    expect(onEscape).toHaveBeenCalledOnce();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("clears the visible search before its projected query commits", () => {
    const onExit = vi.fn();
    const onSearchQueryChange = vi.fn((searchQuery: string) => {
      setProps((current) => ({ ...current, searchQuery }));
    });
    const [props, setProps] = createSignal(sidebarProps({ onExit, onSearchQueryChange }));
    mountSolid(() => <SettingsSidebar {...props()} />, { container });
    flush();
    const input = container.querySelector<HTMLInputElement>(".settings-sidebar__search-input")!;
    input.focus();
    input.value = "appearance";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(onSearchQueryChange).toHaveBeenLastCalledWith("");
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(onExit).not.toHaveBeenCalled();

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(onExit).toHaveBeenCalledOnce();
  });

  it("renders refreshed settings route titles from the active locale", async () => {
    render({});

    i18n.registerTranslation("pt-BR", {
      routeTitles: {
        notifications: "Notificacoes",
        modelProviders: "Provedores de modelos",
        advanced: "Avancado",
      },
    });
    await i18n.setLocale("pt-BR");

    flush();

    expect(labels()).toEqual(
      expect.arrayContaining(["Notificacoes", "Provedores de modelos", "Avancado"]),
    );
  });

  it.each(["sidebar", "embed-list", "embed-page"] as const)(
    "keeps save feedback in the native header and connection recovery in %s",
    async (presentation) => {
      const onRetryConnect = vi.fn();
      const renderSidebar = (
        connectionStatus: Parameters<typeof SettingsSidebar>[0]["connectionStatus"],
        lastError: string | null = null,
      ) =>
        render({
          presentation,
          connectionStatus,
          footerStatus:
            presentation === "sidebar" && connectionStatus
              ? { kind: connectionStatus, lastError, queuedCount: 2, onRetry: onRetryConnect }
              : null,
          lastError,
          gatewayVersion: "1.0.0",
          onRetryConnect,
          saveIndicator: {
            ...saveIndicator(),
            status: "error",
            lastError: "Couldn’t save settings. Try again.",
          },
        });

      renderSidebar(null);
      if (presentation !== "sidebar") {
        await vi.waitFor(() => {
          expect(
            container.querySelector<HTMLElement>(".settings-save-indicator")?.textContent,
          ).toContain(t("configView.autoSaveFailed"));
        });
      }

      renderSidebar(null);
      expect(container.querySelector<HTMLElement>(".gateway-status")).toBeNull();
      expect(
        container.querySelector<HTMLElement>("openclaw-settings-save-indicator") !== null,
      ).toBe(presentation !== "sidebar");

      for (const kind of [
        "connecting",
        "starting",
        "restarting",
        "suspending",
        "reconnecting",
        "restoring",
      ] as const) {
        renderSidebar(kind);
        expect(
          container.querySelector(".gateway-status__icon .session-run-spinner"),
        ).not.toBeNull();
        expect(container.querySelector(".gateway-status__retry")).toBeNull();
      }
      renderSidebar("reload-required");
      expect(container.querySelector(".gateway-status__icon .session-run-spinner")).toBeNull();

      renderSidebar("suspended", "connection refused?token=settings-secret");
      const suspended = container.querySelector<HTMLElement>(".gateway-status--suspended");
      expect(suspended?.textContent).toContain(t("connection.suspended"));
      expect(suspended?.textContent).not.toContain("in outbox");
      expect(container.querySelector<HTMLElement>(".gateway-status__retry")).toBeNull();
      if (presentation === "sidebar") {
        expect(
          container.querySelector<HTMLElement>(".sidebar-shell__footer")?.textContent,
        ).toContain("2 queued");
        expect(suspended?.hasAttribute("role")).toBe(false);
      }

      renderSidebar("offline", "connection refused?token=settings-secret");
      const button = container.querySelector<HTMLButtonElement>(".gateway-status__retry");
      expect(button?.hasAttribute("title")).toBe(false);
      expect(
        (button?.closest("openclaw-tooltip") as (HTMLElement & { content?: string }) | null)
          ?.content,
      ).toBe("connection refused?[redacted-credential]");
      expect(button?.textContent).not.toContain("in outbox");
      expect(button?.getAttribute("aria-label")).toBe(
        presentation === "sidebar"
          ? "Disconnected · 2 queued — Retry now"
          : "Disconnected — Retry now",
      );
      button?.click();
      expect(onRetryConnect).toHaveBeenCalledOnce();

      renderSidebar("restarting");
      const restarting = container.querySelector<HTMLElement>(".gateway-status--restarting");
      expect(restarting?.textContent).toContain(t("connection.restarting"));
      expect(restarting?.textContent).not.toContain("in outbox");
      expect(container.querySelector<HTMLElement>(".gateway-status__retry")).toBeNull();
    },
  );
});

describe("Settings agent selector", () => {
  const renderSidebar = (overrides: Partial<SidebarProps> = {}) => {
    const props = sidebarProps({ activeRouteId: "model-providers", ...overrides });
    render(props);
    return props;
  };

  it.each(["sidebar", "embed-list", "embed-page"] as const)(
    "uses the shared selection in the %s presentation",
    async (presentation) => {
      const props = renderSidebar({ presentation });
      expect(container.querySelectorAll("openclaw-agent-select")).toHaveLength(1);
      const selector = container.querySelector<AgentSelectElement>("openclaw-agent-select")!;
      await selector.updateComplete;
      expect(props.agentIdentity.ensure).toHaveBeenCalledWith(["main"]);
      expect(
        selector.querySelector(".agent-select__trigger")?.getAttribute("aria-label"),
      ).toContain("Main");
      const trigger = selector.querySelector<HTMLButtonElement>(".agent-select__trigger")!;
      trigger.click();
      await waitForSolid(() => {
        expect(trigger.getAttribute("aria-expanded")).toBe("true");
        expect(requestedIdentityIds(props.agentIdentity.ensure)).toEqual(["main", "research"]);
      });
      const research = selector.querySelector<HTMLElement>('[aria-label="Research"]')!;
      research.click();
      await waitForSolid(() =>
        expect(props.settingsAgentSelection.set).toHaveBeenCalledWith("research"),
      );
      expect(props.onNavigate).not.toHaveBeenCalled();
      render({
        ...props,
        settingsAgentSelection: {
          ...props.settingsAgentSelection,
          state: { selectedId: "research", scopeId: "research" },
        },
      });
      await waitForSolid(() =>
        expect(props.agentIdentity.ensure).toHaveBeenLastCalledWith(["research"]),
      );
    },
  );

  it.each([0, 1])(
    "keeps a disabled shared selector visible with %i selectable agents",
    async (count) => {
      renderSidebar({
        agents: [
          ...[{ id: "main", name: "Main" }].slice(0, count),
          { id: "system", name: "System", kind: "system" },
        ],
        settingsAgentSelection: {
          ...sidebarAgentProps().settingsAgentSelection,
          state: { selectedId: count ? "main" : null, scopeId: count ? "main" : null },
        },
      });
      const selector = container.querySelector<AgentSelectElement>("openclaw-agent-select")!;
      await selector.updateComplete;
      expect(selector.querySelector<HTMLButtonElement>(".agent-select__trigger")?.disabled).toBe(
        true,
      );
      expect(selector.options).toHaveLength(count);
      expect(selector.querySelectorAll("[data-agent-option]")).toHaveLength(0);
      expect(selector.options.some((option) => option.value === "system")).toBe(false);
    },
  );

  it("preserves creator grouping without hiding dangling or cyclic agents", async () => {
    renderSidebar({
      agents: [
        { id: "main", name: "Main" },
        { id: "orphan", name: "Orphan", creatorAgentId: "deleted" },
        { id: "research", name: "Research", creatorAgentId: "main" },
        { id: "cycle-a", creatorAgentId: "cycle-b" },
        { id: "cycle-b", creatorAgentId: "cycle-a" },
        { id: "system", kind: "system" },
      ],
    });
    const selector = container.querySelector<AgentSelectElement>("openclaw-agent-select")!;
    await selector.updateComplete;
    expect(selector.options.map((option) => option.value)).toEqual([
      "main",
      "research",
      "orphan",
      "cycle-a",
      "cycle-b",
    ]);
    selector.querySelector<HTMLButtonElement>(".agent-select__trigger")!.click();
    await waitForSolid(() =>
      expect(selector.querySelectorAll("[data-agent-option]")).toHaveLength(5),
    );
    const rows = selector.querySelectorAll("[data-agent-option]");
    expect(rows[1]?.querySelector(".agent-select__option-description")?.textContent?.trim()).toBe(
      t("agents.createdBy", { id: "Main" }),
    );
    expect(rows[2]?.querySelector(".agent-select__option-description")).toBeNull();
    expect(rows[4]?.querySelector(".agent-select__option-description")?.textContent).toBe(
      t("agents.createdBy", { id: "cycle-a" }),
    );
  });

  it("distinguishes same-named creators without changing the selected child", async () => {
    const props = renderSidebar({
      agents: [
        { id: "ops-east", name: "Operations" },
        { id: "ops-west", identity: { name: "Operations" } },
        { id: "notes", name: "Field Notes", creatorAgentId: "ops-west" },
      ],
    });
    const selector = container.querySelector<AgentSelectElement>("openclaw-agent-select")!;
    await selector.updateComplete;
    selector.querySelector<HTMLButtonElement>(".agent-select__trigger")!.click();
    const label = t("agents.createdBy", { id: "Operations (ops-west)" });
    const row = () => selector.querySelector<HTMLElement>(`[data-agent-option][value="notes"]`);
    await waitForSolid(() => expect(row()?.textContent).toContain(label));
    const operations = (id: string) =>
      selector.querySelector<HTMLElement>(`[role=option][aria-label="Operations, ${id}"]`);
    expect(operations("ops-east")?.textContent).toContain("ops-east");
    expect(operations("ops-west")?.textContent).toContain("ops-west");
    operations("ops-west")!.click();
    expect(props.settingsAgentSelection.set).toHaveBeenCalledExactlyOnceWith("ops-west");
  });
});

it("preserves search drafts, navigation focus, and instance-local scroll shadows", () => {
  const props = sidebarProps();
  render(props);
  const input = container.querySelector<HTMLInputElement>(".settings-sidebar__search-input")!;
  input.focus();
  input.value = "composing search";
  render({ ...props, connectionStatus: "reconnecting" });
  expect(container.querySelector<HTMLElement>(".settings-sidebar__search-input")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("composing search");
  const link = container.querySelector<HTMLAnchorElement>(".settings-sidebar__item")!;
  link.focus();
  render({ ...props, connectionStatus: "offline" });
  expect(container.querySelector<HTMLElement>(".settings-sidebar__item")).toBe(link);
  expect(document.activeElement).toBe(link);
  render({ ...props, searchQuery: "gateway" });
  expect(input.value).toBe("gateway");
  const other = mountSolid(() => <SettingsSidebar {...props} />);
  flush();
  const nav = container.querySelector<HTMLElement>(".settings-sidebar__nav")!;
  const search = container.querySelector<HTMLElement>(".settings-sidebar__search")!;
  const otherSearch = other.container.querySelector<HTMLElement>(".settings-sidebar__search")!;
  nav.scrollTop = 12;
  nav.dispatchEvent(new Event("scroll"));
  expect(search.classList.contains("settings-sidebar__search--scrolled")).toBe(true);
  expect(otherSearch.classList.contains("settings-sidebar__search--scrolled")).toBe(false);
  nav.scrollTop = 0;
  nav.dispatchEvent(new Event("scroll"));
  expect(search.classList.contains("settings-sidebar__search--scrolled")).toBe(false);
  other.unmount();
});

it("follows agent owner replacement and publications without remounting", async () => {
  const agents = sidebarAgentProps();
  type SelectionListener = Parameters<SidebarProps["settingsAgentSelection"]["subscribe"]>[0];
  const createOwners = () => {
    const selectionListeners = new Set<SelectionListener>();
    const identityListeners = new Set<() => void>();
    let identities: AgentIdentityResult[] = [];
    const settingsAgentSelection = {
      ...agents.settingsAgentSelection,
      state: { selectedId: "main", scopeId: "main" },
      subscribe(listener: SelectionListener) {
        selectionListeners.add(listener);
        return () => void selectionListeners.delete(listener);
      },
    };
    const agentIdentity = {
      ...agents.agentIdentity,
      ensure: vi.fn(async () => {}),
      invalidate(agentIds: readonly (string | null | undefined)[]) {
        identities = identities.filter((identity) => !agentIds.includes(identity.agentId));
        identityListeners.forEach((notify) => notify());
      },
      get: (agentId: string | null | undefined) =>
        identities.find((identity) => identity.agentId === agentId) ?? null,
      entries: () => identities,
      subscribe(listener: () => void) {
        identityListeners.add(listener);
        return () => void identityListeners.delete(listener);
      },
    };
    return {
      settingsAgentSelection,
      agentIdentity,
      selectionListeners,
      identityListeners,
      publishIdentity(emoji: string) {
        identities = [{ agentId: settingsAgentSelection.state.selectedId, emoji }];
        identityListeners.forEach((notify) => notify());
      },
    };
  };
  const original = createOwners();
  const props = sidebarProps({
    ...agents,
    ...original,
  });
  render(props);
  const selector = container.querySelector<AgentSelectElement>("openclaw-agent-select")!;
  await selector.updateComplete;
  const label = () => selector.querySelector(".agent-select__trigger")?.getAttribute("aria-label");
  const avatar = () =>
    selector
      .querySelector(".agent-select__trigger .identity-avatar__text")
      ?.getAttribute("data-avatar");
  const { settingsAgentSelection, selectionListeners, identityListeners } = original;
  const selectionSubscriptions = [...selectionListeners];
  const identitySubscriptions = [...identityListeners];
  const subscriptions = [selectionSubscriptions, identitySubscriptions];
  selector.querySelector<HTMLButtonElement>(".agent-select__trigger")!.click();
  await waitForSolid(() =>
    expect(selector.querySelector(".agent-select__option-copy")).not.toBeNull(),
  );
  const optionCopy = selector.querySelector(".agent-select__option-copy");
  expect(optionCopy).not.toBeNull();
  render({ ...props, gatewayVersion: "test" });
  await selector.updateComplete;
  expect(selector.querySelector(".agent-select__option-copy")).toBe(optionCopy);
  expect([[...selectionListeners], [...identityListeners]]).toEqual(subscriptions);
  settingsAgentSelection.state.selectedId = "research";
  settingsAgentSelection.state.scopeId = "research";
  selectionListeners.forEach((notify) => notify(settingsAgentSelection.state));
  await waitForSolid(() => expect(label()).toContain("Research"));
  original.publishIdentity("🦉");
  await waitForSolid(() => expect(avatar()).toBe("🦉"));
  const replacement = createOwners();
  render({ ...props, ...replacement });
  await waitForSolid(() => expect(label()).toContain("Main"));
  expect(selectionListeners.size).toBe(0);
  expect(identityListeners.size).toBe(0);
  await waitForSolid(() =>
    expect(requestedIdentityIds(replacement.agentIdentity.ensure)).toEqual(["main", "research"]),
  );
  const originalRequests = original.agentIdentity.ensure.mock.calls.length;
  const replacementRequests = replacement.agentIdentity.ensure.mock.calls.length;
  settingsAgentSelection.state.selectedId = "main";
  settingsAgentSelection.state.scopeId = "main";
  selectionSubscriptions.forEach((notify) => notify(settingsAgentSelection.state));
  identitySubscriptions.forEach((notify) => notify());
  await waitForSolid(() => {
    expect(original.agentIdentity.ensure).toHaveBeenCalledTimes(originalRequests);
    expect(replacement.agentIdentity.ensure).toHaveBeenCalledTimes(replacementRequests);
    expect(label()).toContain("Main");
  });
  replacement.agentIdentity.ensure.mockClear();
  replacement.agentIdentity.invalidate(["research"]);
  await waitForSolid(() =>
    expect(requestedIdentityIds(replacement.agentIdentity.ensure)).toEqual(["main", "research"]),
  );
  replacement.settingsAgentSelection.state.selectedId = "research";
  replacement.selectionListeners.forEach((notify) =>
    notify(replacement.settingsAgentSelection.state),
  );
  replacement.publishIdentity("🦊");
  await waitForSolid(() => {
    expect(requestedIdentityIds(replacement.agentIdentity.ensure)).toEqual(["main", "research"]);
    expect(avatar()).toBe("🦊");
  });
  selector.querySelector<HTMLButtonElement>(".agent-select__trigger")!.click();
  await waitForSolid(() => expect(selector.querySelector("[data-agent-option]")).toBeNull());
  replacement.agentIdentity.ensure.mockClear();
  replacement.agentIdentity.invalidate(["research"]);
  await waitForSolid(() =>
    expect(requestedIdentityIds(replacement.agentIdentity.ensure)).toEqual(["research"]),
  );
  render({
    ...props,
    ...replacement,
    agents: props.agents.map((agent) =>
      agent.id === "research" ? Object.assign({}, agent, { name: "Research renamed" }) : agent,
    ),
  });
  await waitForSolid(() => expect(label()).toContain("Research renamed"));
  expect(container.querySelector<HTMLElement>("openclaw-agent-select")).toBe(selector);
});
