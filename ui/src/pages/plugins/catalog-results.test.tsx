/* @vitest-environment jsdom */

import { flush, createSignal, onSettled } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Icon } from "../../components/solid/icon.tsx";
import { i18n } from "../../i18n/index.ts";
import type {
  PluginCatalogItem,
  PluginDiscoveryCategory,
  PluginDiscoveryResult,
} from "../../lib/plugins/index.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { mountSolid, cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { baseProps, plugin, catalogProbe } from "./catalog-results.test-support.ts";
import {
  formatCompactCount,
  renderPluginCatalogResults as PluginCatalogResults,
  type PluginCatalogResultsProps,
} from "./catalog-results.tsx";
import { createPluginDiscovery } from "./plugin-discovery.ts";

const updates = new WeakMap<HTMLElement, (props: PluginCatalogResultsProps) => void>();
async function mount(props: PluginCatalogResultsProps) {
  const [current, setCurrent] = createSignal(props);
  const view = mountSolid(() => <PluginCatalogResults {...current()} />);
  updates.set(view.container, (next) => {
    setCurrent(next);
    flush();
  });
  flush();
  await waitForSolid(() => {
    if (!props.reads.browse) {
      expect(view.container.querySelector(".plugin-catalog-grid--skeleton")).toBeNull();
    }
    if (!props.reads.categories) {
      expect(view.container.querySelector(".plugin-catalog-chip--skeleton")).toBeNull();
    }
  });
  return { container: view.container, ui: catalogProbe(view.container) };
}
function update(container: HTMLElement, props: PluginCatalogResultsProps) {
  updates.get(container)!(props);
}
const cardIds = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>(".plugin-catalog-card")].map(
    (card) => card.dataset.pluginId,
  );

describe("renderPluginCatalogResults", () => {
  beforeEach(async () => {
    await i18n.setLocale("en");
  });

  afterEach(() => {
    cleanupSolid();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it.each(["", "tool"])("replaces results while disconnected (query: %j)", async (query) => {
    const props = baseProps({ query });
    const { container, ui } = await mount(props);
    const search = container.querySelector<HTMLInputElement>('input[type="search"]');
    ui.node('[data-plugin-id="tool"]').not.toBeNull();

    update(container, { ...props, connected: false, remoteError: "ClawHub unavailable" });
    await waitForSolid(() => {
      ui.content('[role="status"]').toContain("Plugin catalog unavailable");
      ui.all(".plugin-catalog-card").toHaveLength(0);
      ui.node('[role="alert"]').toBeNull();
    });
    expect(container.querySelector('input[type="search"]')).toBe(search);
    expect(search?.value).toBe(query);

    update(container, props);
    await waitForSolid(() => {
      ui.node('[data-plugin-id="tool"]').not.toBeNull();
      ui.node('[role="status"]').toBeNull();
    });
  });

  it("offers a continuation instead of an empty state after a bounded sparse read", async () => {
    const props = baseProps({
      capabilities: "web-fetch",
      result: { items: [], nextCursor: "sparse", manualContinuation: true },
    });
    const { container } = await mount(props);
    const more = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Show more",
    );
    expect(more).toBeDefined();
    expect(container.textContent).not.toContain(i18n.t("pluginsPage.noDiscoveryResults"));
    more?.click();
    expect(props.onLoadMore).toHaveBeenCalledOnce();
  });

  it("shows filters only through results and offers to clear them when nothing matches", async () => {
    const installed = {
      ...plugin("installed"),
      local: {
        present: true,
        installed: true,
        enabled: true,
        state: "enabled" as const,
        pluginId: "installed",
        action: "manage" as const,
      },
    };
    const props = baseProps({
      intent: "official",
      capabilities: "web-fetch",
      result: { items: [installed] },
      inventory: [
        {
          id: "installed",
          name: "Installed plugin",
          catalogId: "installed",
          kind: ["tool"],
          origin: "global",
          installed: true,
          enabled: true,
          state: "enabled",
        },
      ],
    });
    const { container, ui } = await mount(props);
    const pressed = () =>
      [...container.querySelectorAll('button[aria-pressed="true"]')].map((chip) =>
        chip.textContent?.trim(),
      );
    expect(pressed()).toEqual(["All"]);
    expect(container.textContent).not.toContain("web-fetch");
    ui.node('[data-plugin-id="installed"]').not.toBeNull();

    const browse = { ...props, capabilities: undefined };
    update(container, browse);
    await waitForSolid(() => {
      expect(cardIds(container)).toEqual([]);
      expect(container.textContent).toContain(i18n.t("pluginsPage.allDiscoveryInstalled"));
    });
    const clearInstalled = container.querySelector<HTMLButtonElement>(".empty-state button");
    expect(clearInstalled?.textContent).toBe("Clear filters");
    clearInstalled?.click();
    expect(props.onClearFilters).toHaveBeenCalledOnce();

    const pinned = plugin("pin", {
      catalog: { categoryRanks: { web: 0 }, categories: ["web"] },
      local: installed.local,
    });
    update(container, { ...browse, category: "web", result: { items: [pinned, installed] } });
    await waitForSolid(() => expect(cardIds(container)).toEqual([pinned.id]));
    expect(container.querySelector("[data-plugin-state]")?.textContent).toBe("Installed");

    update(container, { ...browse, query: "installed" });
    await waitForSolid(() => expect(cardIds(container)).toEqual([installed.id]));

    update(container, { ...props, result: { items: [] } });
    await waitForSolid(() =>
      expect(container.textContent).toContain(i18n.t("pluginsPage.noDiscoveryResults")),
    );
    const clear = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Clear filters",
    );
    clear?.click();
    expect(props.onClearFilters).toHaveBeenCalledTimes(2);

    update(container, { ...props, intent: "all", capabilities: undefined, result: { items: [] } });
    await waitForSolid(() =>
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (button) => button.textContent === "Clear filters",
        ),
      ).toBe(false),
    );
  });

  it("keeps first installed catalog matches current without replacing their cards", async () => {
    const installed: PluginCatalogItem = {
      id: "installed",
      name: "Installed plugin",
      catalogId: "catalog",
      kind: ["tool"],
      origin: "global",
      installed: true,
      enabled: false,
      state: "disabled",
    };
    const props = baseProps({
      query: "catalog",
      result: { items: [plugin("catalog")] },
      inventory: [
        { ...installed, installed: false, state: "not-installed" },
        installed,
        { ...installed, id: "second", enabled: true, state: "enabled" },
      ],
    });
    const { container } = await mount(props);
    const card = container.querySelector('[data-plugin-id="catalog"]');
    expect(card?.querySelector("[data-plugin-state]")?.getAttribute("data-plugin-state")).toBe(
      "disabled",
    );

    update(container, { ...props, inventory: [{ ...installed, state: "needs-setup" }] });
    await waitForSolid(() =>
      expect(card?.querySelector(".settings-status--warn")?.textContent).toBe("Needs setup"),
    );

    update(container, { ...props, inventory: [{ ...installed, enabled: true, state: "enabled" }] });
    await waitForSolid(() =>
      expect(card?.querySelector("[data-plugin-state]")?.getAttribute("data-plugin-state")).toBe(
        "enabled",
      ),
    );
    expect(container.querySelector('[data-plugin-id="catalog"]')).toBe(card);

    update(container, { ...props, inventory: [] });
    await waitForSolid(() =>
      expect(card?.querySelector(".plugin-catalog-card__install")).not.toBeNull(),
    );
    expect(card?.querySelector("[data-plugin-state]")).toBeNull();
    expect(container.querySelector('[data-plugin-id="catalog"]')).toBe(card);
  });

  it("offers Sign in on an installed card until its account connects", async () => {
    const installed: PluginCatalogItem = {
      id: "installed",
      name: "Installed plugin",
      catalogId: "catalog",
      installed: true,
      enabled: true,
      state: "enabled",
      mcpAuth: [{ serverName: "docs", state: "requires-authorization" }],
    };
    const onSignIn = vi.fn();
    const props = baseProps({
      query: "catalog",
      result: { items: [plugin("catalog")] },
      inventory: [installed],
      onSignIn,
    });
    const { container } = await mount(props);
    const card = container.querySelector('[data-plugin-id="catalog"]')!;
    const signIn = () => card.querySelector<HTMLButtonElement>(".plugin-catalog-card__install");
    expect(signIn()?.textContent).toBe("Sign in");
    expect(card.querySelector("[data-plugin-state]")).toBeNull();
    signIn()!.click();
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith("installed", "docs");

    update(container, { ...props, onSignIn: undefined });
    await waitForSolid(() => expect(card.querySelector("[data-plugin-state]")).not.toBeNull());
    expect(signIn()).toBeNull();
    for (const state of ["disabled", "error"] as const) {
      update(container, {
        ...props,
        inventory: [{ ...installed, enabled: state === "error", state }],
      });
      await waitForSolid(() =>
        expect(card.querySelector("[data-plugin-state]")?.getAttribute("data-plugin-state")).toBe(
          state,
        ),
      );
      expect(signIn()).toBeNull();
    }

    update(container, {
      ...props,
      inventory: [{ ...installed, mcpAuth: [{ serverName: "docs", state: "authorized" }] }],
    });
    await waitForSolid(() =>
      expect(card.querySelector("[data-plugin-state]")?.getAttribute("data-plugin-state")).toBe(
        "enabled",
      ),
    );
    expect(signIn()).toBeNull();
  });

  it("shows placeholders when the first browse starts after the initial render", async () => {
    const props = baseProps({ result: null, featured: [], trending: [] });
    const { container, ui } = await mount(props);
    ui.node("openclaw-panel-empty-state").not.toBeNull();
    update(container, { ...props, remoteError: "ClawHub unavailable" });
    ui.content(".callout.warn").toContain("ClawHub unavailable");
    ui.node("openclaw-panel-empty-state").toBeNull();
    container.querySelector<HTMLButtonElement>(".callout.warn button")!.click();
    expect(props.onRetry).toHaveBeenCalledOnce();

    const pending = Promise.withResolvers<null>();
    const reads = { ...props.reads, browse: pending.promise };
    update(container, { ...props, reads });
    await waitForSolid(() => {
      ui.node(".plugin-catalog-grid--skeleton").not.toBeNull();
      ui.node("openclaw-panel-empty-state").toBeNull();
    });

    update(container, { ...props, reads, result: { items: [plugin("tool")] } });
    pending.resolve(null);
    await waitForSolid(() => {
      ui.node(".plugin-catalog-grid--skeleton").toBeNull();
      ui.node('[data-plugin-id="tool"]').not.toBeNull();
    });
  });

  it("does not report no matches when remote discovery failed", async () => {
    const props = baseProps({
      query: "matrix",
      result: { items: [] },
      remoteError: "ClawHub unavailable",
    });
    const { container, ui } = await mount(props);
    ui.content(".callout.warn").toContain("ClawHub unavailable");
    ui.node("openclaw-panel-empty-state").toBeNull();
    container.querySelector<HTMLButtonElement>(".callout.warn button")!.click();
    expect(props.onRetry).toHaveBeenCalledOnce();

    update(container, { ...props, result: { items: [plugin("local-match")] } });
    await waitForSolid(() => ui.node('[data-plugin-id="local-match"]').not.toBeNull());
    ui.content(".callout.warn").toContain("ClawHub unavailable");

    update(container, { ...props, remoteError: null });
    await waitForSolid(() => ui.node("openclaw-panel-empty-state").not.toBeNull());
    ui.node(".callout.warn").toBeNull();
  });

  it("retains grouped overview cards when a refresh fails", async () => {
    const props = baseProps();
    const { container, ui } = await mount(props);
    const cards = [...container.querySelectorAll(".plugin-catalog-card")];
    expect(cards).toHaveLength(3);
    const pending = Promise.withResolvers<{ error: unknown } | null>();
    const reads = { ...props.reads, browse: pending.promise };
    update(container, { ...props, reads });
    await waitForSolid(() => ui.all(".plugin-catalog-card").toHaveLength(3));
    for (const [index, card] of cards.entries()) {
      expect(container.querySelectorAll(".plugin-catalog-card")[index]).toBe(card);
    }

    const error = new Error("Overview refresh unavailable");
    update(container, { ...props, reads, error: error.message });
    pending.resolve({ error });
    await waitForSolid(() => ui.content('[role="alert"]').toContain(error.message));
    for (const [index, card] of cards.entries()) {
      expect(container.querySelectorAll(".plugin-catalog-card")[index]).toBe(card);
    }
    ui.all(".plugin-catalog-card").toHaveLength(3);
  });

  it.each(["exhausted", "failed"])(
    "retains its loaded card when the preview ends (%s)",
    async (outcome) => {
      const partial = Promise.withResolvers<PluginDiscoveryResult>();
      const last = Promise.withResolvers<PluginDiscoveryResult>();
      const categories = [{ ...baseProps().categories[1]!, previewCursor: "more" }];
      const request = createGatewayRequestMock()
        .mockReturnValueOnce(Promise.resolve({ items: [], categories }))
        .mockReturnValueOnce(partial.promise)
        .mockReturnValueOnce(last.promise);
      const client = createTestGatewayClient(request);
      const { container } = mountSolid(() => {
        const [revision, publish] = createSignal(0);
        const discovery = createPluginDiscovery(
          { getClient: () => client, isConnected: () => true },
          () => publish((n) => n + 1),
        );
        const props = () => {
          revision();
          return { ...baseProps(), ...discovery.read() };
        };
        onSettled(() => {
          void discovery.refresh();
        });
        return <PluginCatalogResults {...props()} />;
      });
      const placeholders = () =>
        container.querySelectorAll('[data-catalog-section="tools"] .plugin-catalog-card--skeleton');
      await waitForSolid(() => expect(placeholders()).toHaveLength(8));
      partial.resolve({ items: [plugin("known")], nextCursor: "last" });
      await waitForSolid(() => expect(placeholders()).toHaveLength(7));
      const known = container.querySelector('[data-plugin-id="known"]');
      expect(known).not.toBeNull();
      if (outcome === "failed") {
        last.reject(new Error("registry unavailable"));
      } else {
        last.resolve({ items: [] });
      }
      await waitForSolid(() => expect(placeholders()).toHaveLength(0));
      expect(container.querySelector('[data-plugin-id="known"]')).toBe(known);
      expect(container.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it("presents independent owner reads, retries failures, and retains cards during refresh and pagination", async () => {
    const categories = Array.from({ length: 2 }, () =>
      Promise.withResolvers<{ categories: PluginDiscoveryCategory[] }>(),
    );
    let categoryIndex = 0;
    const reads = Array.from({ length: 5 }, () => Promise.withResolvers<PluginDiscoveryResult>());
    let browseIndex = 0;
    const request = createGatewayRequestMock(async (method) =>
      method === "plugins.catalog.categories"
        ? categories[categoryIndex++]!.promise
        : reads[browseIndex++]!.promise,
    );
    const client = createTestGatewayClient(request);
    let discovery!: ReturnType<typeof createPluginDiscovery>;
    const view = mountSolid(() => {
      const [revision, changed] = createSignal(0);
      discovery = createPluginDiscovery({ getClient: () => client, isConnected: () => true }, () =>
        changed((value) => value + 1),
      );
      const props = () => {
        revision();
        return {
          ...baseProps(),
          ...discovery.read(),
          onRetry: () => void discovery.refresh(),
          onRetryCategories: () => void discovery.ensureCategories(true),
          onLoadMore: () => void discovery.loadMore(),
        };
      };
      onSettled(() => {
        void discovery.ensureCategories();
        void discovery.select({ intent: "all", category: "tools" });
      });
      return <PluginCatalogResults {...props()} />;
    });
    const container = view.container;
    const ui = catalogProbe(container);
    const retry = () =>
      container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();

    await waitForSolid(() => {
      ui.node(".plugin-catalog-chip--skeleton").not.toBeNull();
      ui.node(".plugin-catalog-results__body").toBeNull();
    });
    const search = container.querySelector("input")!;
    ui.all(".plugin-catalog-chip").toHaveLength(3);
    categories[0]!.reject(new Error("Categories unavailable"));
    await waitForSolid(() => ui.content('[role="alert"]').toContain("Categories unavailable"));
    ui.all(".plugin-catalog-chip").toHaveLength(3);
    ui.node("input").toBe(search);
    retry();
    await waitForSolid(() => {
      ui.node(".plugin-catalog-chip--skeleton").not.toBeNull();
      ui.node('[role="alert"]').toBeNull();
    });
    categories[1]!.resolve({ categories: [...baseProps().categories] });
    await waitForSolid(() => ui.node(".plugin-catalog-chip--skeleton").toBeNull());
    ui.node(".plugin-catalog-grid--skeleton").not.toBeNull();
    reads[0]!.reject(new Error("Catalog unavailable"));
    await waitForSolid(() => ui.content('[role="alert"]').toContain("Catalog unavailable"));
    retry();
    await waitForSolid(() => {
      ui.node(".plugin-catalog-grid--skeleton").not.toBeNull();
      ui.node('[role="alert"]').toBeNull();
    });
    reads[1]!.resolve({ items: [plugin("tool")] });
    await waitForSolid(() => ui.node('[data-plugin-id="tool"]').not.toBeNull());
    const card = container.querySelector('[data-plugin-id="tool"]');
    const refreshing = discovery.refresh();
    ui.node('[data-plugin-id="tool"]').toBe(card);
    ui.node(".plugin-catalog-grid--skeleton").toBeNull();
    reads[2]!.resolve({
      items: [plugin("tool", { catalog: { name: "Updated tool" } })],
      nextCursor: "page-2",
    });
    await refreshing;
    await waitForSolid(() => expect(card?.textContent).toContain("Updated tool"));
    await waitForSolid(() => expect(browseIndex).toBe(4));
    ui.node('[data-plugin-id="tool"]').toBe(card);
    reads[3]!.reject(new Error("Pagination unavailable"));
    await waitForSolid(() => ui.content('[role="alert"]').toContain("Pagination unavailable"));
    retry();
    await waitForSolid(() => {
      expect(browseIndex).toBe(5);
      ui.node('[role="alert"]').toBeNull();
    });
    ui.node('[data-plugin-id="tool"]').toBe(card);
    reads[4]!.resolve({ items: [plugin("second")] });
    await waitForSolid(() => ui.node('[data-plugin-id="second"]').not.toBeNull());
    ui.node('[data-plugin-id="tool"]').toBe(card);
    ui.node("input").toBe(search);
  });

  it("leaves focus where it was when the catalog opens", async () => {
    const { container } = await mount(baseProps());
    const search = container.querySelector<HTMLInputElement>("input")!;
    expect(search.hasAttribute("autofocus")).toBe(false);
    expect(document.activeElement === search).toBe(false);
  });

  it("groups the catalog once and does not rescan it for unrelated feedback updates", async () => {
    let categoryReads = 0;
    const items = Array.from({ length: 300 }, (_, index) => {
      const entry = plugin(`audit-${index}`);
      Object.defineProperty(entry.catalog, "categories", {
        configurable: true,
        get() {
          categoryReads += 1;
          return ["tools"];
        },
      });
      return entry;
    });
    const props = baseProps({ result: { items }, featured: [], trending: [] });
    const { container, ui } = await mount(props);
    expect(categoryReads).toBe(items.length);
    const row = container.querySelector('[data-plugin-id="audit-0"]');
    const search = container.querySelector<HTMLInputElement>("input")!;
    search.focus();
    search.setSelectionRange(0, 0);
    categoryReads = 0;
    update(container, { ...props, remoteError: "Registry temporarily unavailable" });
    expect(container.textContent).toContain("Registry temporarily unavailable");
    ui.node('[data-plugin-id="audit-0"]').toBe(row);
    ui.node("input").toBe(search);
    expect(document.activeElement).toBe(search);
    expect(categoryReads).toBe(0);

    update(container, {
      ...props,
      result: {
        items: [plugin("audit-0", { catalog: { name: "Refreshed catalog entry" } })],
      },
      categories: [
        { slug: "tools", label: "Refreshed tools", description: "Tools", icon: "wrench", order: 0 },
      ],
    });
    ui.node('[data-plugin-id="audit-0"]').toBe(row);
    expect(row?.querySelector("h3")?.textContent).toBe("Refreshed catalog entry");
    ui.content('[data-catalog-section="tools"] h2').toBe("Refreshed tools");
    ui.all(".plugin-catalog-card").toHaveLength(1);
  });

  it.each(["initial", "delayed"] as const)(
    "keeps built-in filters usable when the category read is %s",
    async (timing) => {
      const pending = Promise.withResolvers<null>();
      const props = baseProps({
        categories: [],
        reads: {
          browse: null,
          categories: timing === "initial" ? pending.promise : null,
          more: null,
        },
      });
      const { container, ui } = await mount(props);
      if (timing === "delayed") {
        await waitForSolid(() => ui.node('[data-plugin-id="featured"]').not.toBeNull());
      }
      const card = container.querySelector('[data-plugin-id="featured"]');
      if (timing === "delayed") {
        update(container, { ...props, reads: { ...props.reads, categories: pending.promise } });
      }
      await waitForSolid(() => {
        const chips = container.querySelector(".plugin-catalog-chips")!;
        expect(chips.querySelectorAll("button")).toHaveLength(3);
        expect(chips.querySelectorAll(".plugin-catalog-chip--skeleton").length).toBeGreaterThan(0);
        expect(chips.querySelector('[role="status"]')).not.toBeNull();
        if (timing === "initial") {
          ui.node(".plugin-catalog-results__body").toBeNull();
        } else {
          ui.node('[data-plugin-id="featured"]').toBe(card);
        }
      });
      pending.resolve(null);
      await waitForSolid(() => {
        ui.node(".plugin-catalog-chip--skeleton").toBeNull();
        ui.node('[data-plugin-id="featured"]').not.toBeNull();
      });
      ui.all(".plugin-catalog-chips button").toHaveLength(3);
      if (timing === "delayed") {
        ui.node('[data-plugin-id="featured"]').toBe(card);
      }
    },
  );

  it("prefers Template glyphs for matching category slugs, not similar labels", async () => {
    const { container } = await mount(
      baseProps({
        categories: (
          [
            ["productivity", "Productivity", "package"],
            ["research", "Research", "globe"],
            ["web", "Research", "globe"],
            ["household", "Household", "package"],
            ["entertainment", "Entertainment", "package"],
          ] as const
        ).map(([slug, label, icon], order) => ({ slug, label, icon, description: label, order })),
      }),
    );
    const expected = mountSolid(() => (
      <>
        <Icon name="listTodo" />
        <Icon name="search" />
        <Icon name="globe" />
        <Icon name="home" />
      </>
    ));
    const shapes = (nodes: Iterable<SVGElement>) => Array.from(nodes, (svg) => svg.innerHTML);
    const icons = Array.from(
      container.querySelectorAll<SVGElement>(".plugin-catalog-chip svg"),
    ).slice(3);
    expect(shapes(icons.slice(0, -1))).toEqual(shapes(expected.container.querySelectorAll("svg")));
    expect(icons.at(-1)?.querySelector('path[d="M10 22 9 8"]')).toBeTruthy();
  });

  it("uses the package fallback for unknown and inherited category icon names", async () => {
    const { container } = await mount(
      baseProps({
        categories: ["constructor", "unknown-icon", "package", "brain"].map((icon, order) => ({
          slug: icon,
          label: icon,
          description: icon,
          icon,
          order,
        })),
      }),
    );
    const categoryIcons = [...container.querySelectorAll(".plugin-catalog-chip")]
      .slice(3)
      .map((chip) => chip.querySelector("svg")?.outerHTML);
    expect(categoryIcons[2]).toBeDefined();
    expect(categoryIcons[0]).toBe(categoryIcons[2]);
    expect(categoryIcons[1]).toBe(categoryIcons[2]);
    expect(categoryIcons[3]).toBeDefined();
    expect(categoryIcons[3]).not.toBe(categoryIcons[2]);
  });

  it.each(["official", "community", "empty", "mixed"] as const)(
    "preserves search ranking and groups only mixed publishers (%s)",
    async (kind) => {
      const official = Array.from({ length: kind === "mixed" ? 10 : 1 }, (_, i) =>
        plugin(`official-${i}`),
      );
      const community = ["community-first", "community-second"].map((id) =>
        plugin(id, { catalog: { official: false } }),
      );
      const items =
        kind === "mixed"
          ? [community[0]!, ...official, community[1]!]
          : kind === "official"
            ? official
            : kind === "community"
              ? community.slice(0, 1)
              : [];
      const onLoadMore = vi.fn();
      const { container, ui } = await mount(
        baseProps({
          query: "integration",
          result: { items, ...(kind === "mixed" ? { nextCursor: "catalog-page-2" } : {}) },
          onLoadMore,
        }),
      );
      const sections = [...container.querySelectorAll(".plugin-catalog-section")];
      expect(sections.map((section) => section.querySelector("h2")?.textContent?.trim())).toEqual(
        kind === "mixed" ? ["Official", "Community"] : [],
      );
      if (kind === "mixed") {
        for (const [index, entries] of [official, community].entries()) {
          expect(cardIds(sections[index]!)).toEqual(entries.map((entry) => entry.id));
        }
        await waitForSolid(() => expect(onLoadMore).toHaveBeenCalledOnce());
      } else {
        ui.all(".plugin-catalog-grid--results .plugin-catalog-card").toHaveLength(
          kind === "empty" ? 0 : 1,
        );
        expect(container.querySelector("openclaw-panel-empty-state") !== null).toBe(
          kind === "empty",
        );
      }
    },
  );

  it("uses only resolved artwork, preferring installed package icons", async () => {
    const imageUrl = "https://example.com/icon.png";
    const cases = [
      plugin("official-package", { catalog: { packageName: "@openclaw/whatsapp" } }),
      plugin("community-package", {
        catalog: { packageName: "@community/whatsapp" },
        local: { pluginId: "whatsapp" },
      }),
      plugin("installed", {
        catalog: { imageUrl },
        local: {
          present: true,
          installed: true,
          enabled: true,
          state: "enabled",
          action: "manage",
          pluginId: "installed",
        },
      }),
      plugin("official", { catalog: { imageUrl } }),
      plugin("community", { catalog: { imageUrl, official: false } }),
      plugin("missing"),
    ];
    const { container } = await mount(
      baseProps({
        query: "artwork",
        result: { items: cases },
        pluginIconUrls: { installed: "blob:package-icon" },
        iconUrls: { [imageUrl]: "blob:catalog-icon" },
      }),
    );
    for (const [index, { id }] of cases.entries()) {
      const expected = [
        null,
        null,
        "blob:package-icon",
        "blob:catalog-icon",
        "blob:catalog-icon",
        null,
      ][index];
      const art = container.querySelector(`[data-plugin-id="${id}"] .plugin-catalog-card__art`)!;
      expect(art.querySelector("img")?.getAttribute("src") ?? null).toBe(expected);
    }
  });

  it("shows multi-purpose providers in each matching category", async () => {
    const membership: Record<string, string[]> = {
      models: ["novita", "text-only", "zai"],
      media: ["novita", "zai"],
    };
    const categories = Object.keys(membership);
    const ids = [...new Set(Object.values(membership).flat())];
    const props = baseProps({
      featured: [],
      trending: [],
      categories: [...categories, "other"]
        .map((slug, order) => ({
          slug,
          label: slug,
          description: slug,
          icon: "package",
          order,
        }))
        .toReversed(),
      result: {
        items: ids.toReversed().map((id) =>
          plugin(id, {
            catalog: {
              categories: [
                "other",
                ...categories.filter((category) => membership[category]!.includes(id)),
              ],
            },
          }),
        ),
      },
    });
    const { container } = await mount(props);
    const chipLabels = [...container.querySelectorAll(".plugin-catalog-chip")].map((chip) =>
      chip.textContent?.trim(),
    );
    expect(chipLabels).toEqual(["All", "Featured", "Trending", ...categories]);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-catalog-section]")].map(
        (section) => section.dataset.catalogSection,
      ),
    ).toEqual(categories);
    for (const [shelf, members] of Object.entries(membership)) {
      const section = container.querySelector(`[data-catalog-section="${shelf}"]`);
      expect(cardIds(section!)).toEqual(members);
    }
  });

  it("orders and caps each category before opening its full results", async () => {
    const items = Array.from({ length: 9 }, (_, index) =>
      plugin(`popular-${index}`, { catalog: { downloads: 100 - index } }),
    );
    const pinned = plugin("pin", {
      catalog: { downloads: 0, categoryRanks: { tools: 0 } },
    });
    const onCategoryChange = vi.fn();
    const { container } = await mount(
      baseProps({ result: { items: [...items, pinned] }, onCategoryChange }),
    );
    const tools = container.querySelector('[data-catalog-section="tools"]')!;
    expect(tools.querySelectorAll(".plugin-catalog-card")).toHaveLength(8);
    expect(tools.classList.contains("plugin-catalog-section--expandable")).toBe(true);
    tools.querySelector<HTMLButtonElement>(".plugin-catalog-section__view-all")!.click();
    expect(onCategoryChange).toHaveBeenCalledWith("tools");
    expect(cardIds(tools)).toEqual(["pin", ...items.slice(0, 7).map((item) => item.id)]);
  });

  it("keeps shown category cards in their slots while arrivals fill vacated ones", async () => {
    const ranked = (id: string, downloads: number) => plugin(id, { catalog: { downloads } });
    const [first, second, third] = [ranked("first", 30), ranked("second", 20), ranked("third", 10)];
    const props = baseProps({ result: { items: [first, second, third] } });
    const { container } = await mount(props);
    const tools = () => container.querySelector('[data-catalog-section="tools"]')!;
    expect(cardIds(tools())).toEqual(["first", "second", "third"]);
    update(container, {
      ...props,
      result: { items: [ranked("top", 100), ranked("next", 90), first, third] },
    });
    await waitForSolid(() => expect(cardIds(tools())).toEqual(["first", "top", "third", "next"]));
  });

  it.each(["channels", "tools"])(
    "keeps installed %s pins only in the pinned category and View all",
    async (shelf) => {
      const channels = ["channels", "tools"];
      const installed = {
        present: true,
        installed: true,
        enabled: false,
        state: "disabled",
        action: "manage",
      } as const;
      const first = plugin("pinned-first", {
        catalog: { categories: channels, categoryRanks: { [shelf]: 0 }, official: false },
        local: installed,
      });
      const second = plugin("pinned-second", {
        catalog: { categories: channels, categoryRanks: { [shelf]: 1 } },
      });
      const tail = plugin("popular", { catalog: { categories: channels, downloads: 100_000 } });
      const hidden = plugin("unpinned", { catalog: { categories: channels }, local: installed });
      const props = baseProps({
        result: { items: [tail, hidden, second, first] },
        inventory: [
          {
            id: "second",
            name: "Second",
            catalogId: second.id,
            kind: ["channel"],
            origin: "bundled",
            installed: true,
            enabled: true,
            state: "enabled",
          },
        ],
        trending: [first, tail],
      });
      const { container } = await mount(props);
      const section = (id: string) => container.querySelector(`[data-catalog-section="${id}"]`)!;
      expect(cardIds(section(shelf))).toEqual([first.id, second.id, tail.id]);
      expect(cardIds(section(shelf === "channels" ? "tools" : "channels"))).toEqual([tail.id]);
      expect(cardIds(section("trending"))).toEqual([tail.id]);
      update(container, {
        ...props,
        category: shelf,
        result: { items: [first, second, tail, hidden] },
      });
      await waitForSolid(() => {
        expect(cardIds(container)).toEqual([first.id, second.id, tail.id]);
        expect(
          [...container.querySelectorAll("[data-plugin-state]")].map(
            (status) => status.textContent,
          ),
        ).toEqual(["Installed", "Installed"]);
      });
    },
  );

  it("keeps the curated Featured lineup while other browse shelves omit installed plugins", async () => {
    const local = { present: true, installed: true, enabled: true, state: "enabled" } as const;
    const installed = plugin("installed", { local: { ...local, action: "manage" } });
    const listedLater = plugin("inventory-installed", { catalog: { categories: ["channels"] } });
    const shelf = Array.from({ length: 8 }, (_, index) => plugin(`shelf-${index}`));
    const props = baseProps({
      featured: [installed, listedLater, ...shelf],
      trending: [listedLater],
      result: { items: [installed, listedLater, plugin("tool")] },
      inventory: [
        {
          id: "inventory-plugin",
          name: "Inventory plugin",
          catalogId: listedLater.id,
          kind: ["tool"],
          origin: "global",
          installed: true,
          enabled: true,
          state: "enabled",
        },
      ],
    });
    const { container, ui } = await mount(props);
    const featured = container.querySelector('[data-catalog-section="featured"]')!;
    expect(cardIds(featured)).toEqual([
      installed.id,
      listedLater.id,
      ...shelf.slice(0, 6).map((entry) => entry.id),
    ]);
    expect(featured.querySelector('[data-plugin-state="enabled"]')?.textContent).toBe("Installed");
    ui.node('[data-catalog-section="trending"]').toBeNull();
    ui.node('[data-catalog-section="channels"]').toBeNull();
    expect(cardIds(container.querySelector('[data-catalog-section="tools"]')!)).toEqual(["tool"]);

    update(container, { ...props, intent: "featured", result: { items: [...props.featured] } });
    await waitForSolid(() => {
      expect(cardIds(container)).toEqual([
        installed.id,
        listedLater.id,
        ...shelf.map((entry) => entry.id),
      ]);
      ui.content('[data-plugin-id="inventory-installed"] [data-plugin-state]').toBe("Installed");
      ui.node('[data-plugin-id="inventory-installed"] button').toBeNull();
    });

    update(container, { ...props, category: "channels", result: { items: [listedLater] } });
    await waitForSolid(() =>
      ui.content("openclaw-panel-empty-state").toContain("Everything here is already installed."),
    );
    ui.all(".plugin-catalog-card").toHaveLength(0);

    update(container, { ...props, query: "installed" });
    await waitForSolid(() => {
      expect(cardIds(container)).toEqual(["installed", "inventory-installed", "tool"]);
      ui.all("[data-plugin-state]").toHaveLength(2);
    });

    const tools = { ...props, category: "tools", busy: { "install:tool": "install" as const } };
    update(container, tools);
    await waitForSolid(() => expect(cardIds(container)).toEqual(["tool"]));
    const row = container.querySelector('[data-plugin-id="tool"]');
    const installedTool = plugin("tool", { local: { ...local, action: "manage" } });
    update(container, { ...tools, busy: {}, result: { items: [installed, installedTool] } });
    await waitForSolid(() => ui.node('[data-plugin-id="tool"] [data-plugin-state]').not.toBeNull());
    ui.node('[data-plugin-id="tool"]').toBe(row);

    update(container, { ...props, result: { items: [installed, installedTool] } });
    await waitForSolid(() => ui.node('[data-plugin-id="tool"]').toBeNull());
  });
});

describe("formatCompactCount", () => {
  it.each([
    [999, "999"],
    [1_500, "1.5k"],
    [99_960, "100k"],
    [150_400, "150k"],
    [999_499, "999k"],
    [999_500, "1m"],
    [2_500_000, "2.5m"],
    [999_499_999, "999m"],
    [999_500_000, "1b"],
    [2_500_000_000, "2.5b"],
  ])("formats %s as %s", (value, expected) => {
    expect(formatCompactCount(value)).toBe(expected);
  });
});
