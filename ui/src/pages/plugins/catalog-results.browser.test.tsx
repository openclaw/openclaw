import type { JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mountSolid, cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { baseProps, plugin } from "./catalog-results.test-support.ts";
import {
  renderPluginCatalogResults as PluginCatalogResults,
  type PluginCatalogResultsProps,
} from "./catalog-results.tsx";
import { renderPluginDetailShell } from "./detail-shell.tsx";
import type { PluginInstallProgress } from "./install-progress.ts";
import { showPluginMcpPreview } from "./mcp-preview.tsx";
import { renderPluginContentCapabilities } from "./overview.tsx";
import { PluginArtTile } from "./presentation.tsx";
import baseStyles from "../../styles/base.css?inline";
import carapaceStyles from "../../styles/carapace-control-ui.css?inline";
import componentStyles from "../../styles/components.css?inline";
import pluginStyles from "../../styles/plugins.css?inline";
import settingsStyles from "../../styles/settings.css?inline";

const views = new WeakMap<Element, { unmount: () => void }>();
const find = (selector: string, root: ParentNode = container) =>
  root.querySelector<HTMLElement>(selector)!;
const detail = (props: Partial<Parameters<typeof renderPluginDetailShell>[0]>) =>
  renderPluginDetailShell({
    id: "demo",
    name: "Demo",
    backHref: "/plugins",
    backLabel: "Plugins",
    onBack: vi.fn(),
    identity: <></>,
    panel: <></>,
    ...props,
  });
function render(content: () => JSX.Element) {
  views.get(container)?.unmount();
  const view = mountSolid(content, { container });
  views.set(container, view);
  flush();
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

const entry = plugin("long-title", {
  catalog: {
    name: "TencentDB Agent Memory",
    author: "tencentdb-agent-memory",
    summary: "A long description with an unbroken identifier " + "identifier".repeat(20),
    categories: [],
  },
});
let container: HTMLDivElement;
let styles: HTMLStyleElement;
beforeEach(async () => {
  await page.viewport(1440, 900);
  styles = document.createElement("style");
  styles.textContent = [
    baseStyles,
    componentStyles,
    settingsStyles,
    carapaceStyles,
    pluginStyles,
  ].join("\n");
  document.head.append(styles);
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => {
  cleanupSolid();
  container.remove();
  styles.remove();
});

function catalogProps(): PluginCatalogResultsProps {
  return baseProps({
    result: { items: [entry] },
    categories: [],
    featured: [],
    trending: [],
    query: "memory",
    entryHref: () => "/plugins/long-title",
  });
}

async function renderCatalog(props: Partial<PluginCatalogResultsProps>) {
  render(() => PluginCatalogResults({ ...catalogProps(), ...props }));
  await nextFrame();
}

it("keeps a pinned community tool ahead of official and more-downloaded community tools", async () => {
  const pin = plugin("pinned-tool", {
    catalog: {
      name: "Notebook",
      author: "notebook-labs",
      official: false,
      downloads: 120,
      categoryRanks: { tools: 0 },
      summary: "Save notes from a conversation.",
    },
    local: { present: true, installed: true, enabled: false, state: "disabled", action: "manage" },
  });
  const official = plugin("official-tool", {
    catalog: { name: "Calendar", downloads: 900, summary: "Read and manage calendar events." },
  });
  const community = plugin("community-tool", {
    catalog: {
      name: "Task Board",
      author: "taskboard-labs",
      official: false,
      downloads: 42_000,
      summary: "Track tasks on a shared board.",
    },
  });
  await renderCatalog(
    baseProps({ featured: [], trending: [], result: { items: [community, official, pin] } }),
  );
  const shelf = find('[data-catalog-section="tools"]');
  expect(
    [...shelf.querySelectorAll<HTMLElement>("[data-plugin-id]")].map(
      (card) => card.dataset.pluginId,
    ),
  ).toEqual([pin.id, official.id, community.id]);
  expect(find("[data-plugin-state]", shelf).textContent).toBe("Installed");
});

it("keeps every shelf navigable without requesting offscreen artwork", async () => {
  container.className = "content";
  Object.assign(container.style, { height: "240px", width: "960px", overflow: "auto" });
  const categories = Array.from({ length: 12 }, (_, order) => ({
    slug: `shelf-${order}`,
    label: `Category ${order}`,
    description: "Category",
    icon: "package",
    order,
  }));
  const items = categories.map(({ slug }) =>
    plugin(slug, {
      catalog: { categories: [slug], imageUrl: `https://cdn.example.com/${slug}.png` },
    }),
  );
  const registered: string[] = [];
  await renderCatalog({
    query: "",
    categories,
    result: { items },
    registerIcon: (readId) => {
      registered.push(readId());
      return () => {};
    },
  });
  const cards = container.querySelectorAll<HTMLElement>("article[data-plugin-id]");
  expect(cards).toHaveLength(items.length);
  const first = items[0]!.id;
  const last = items.at(-1)!.id;
  await waitForSolid(() => expect(registered).toContain(first));
  expect(registered).not.toContain(last);
  cards[cards.length - 1]!.scrollIntoView({ block: "center" });
  await waitForSolid(() => expect(registered).toContain(last));
  cards[0]!.scrollIntoView({ block: "center" });
  await nextFrame();
  expect(registered.filter((id) => id === first)).toHaveLength(1);
});

it("windows large catalogs without losing keyboard traversal, reordered cards, or resized rows", async () => {
  container.className = "content";
  Object.assign(container.style, { height: "500px", width: "1100px", overflow: "auto" });
  const entries = Array.from({ length: 1_000 }, (_, index) =>
    plugin(`window-${String(index).padStart(4, "0")}`),
  );
  const [items, setItems] = createSignal(entries);
  const [messages, setMessages] = createSignal<PluginCatalogResultsProps["messages"]>({});
  const [progress, setProgress] = createSignal<PluginCatalogResultsProps["installProgress"]>();
  render(() => (
    <PluginCatalogResults
      {...catalogProps()}
      query=""
      category="tools"
      result={{ items: items() }}
      messages={messages()}
      installProgress={progress()}
    />
  ));
  const card = (index: number) =>
    find(`[data-plugin-id="window-${String(index).padStart(4, "0")}"]`);
  const cards = () => [...container.querySelectorAll<HTMLElement>(".plugin-catalog-card")];
  await waitForSolid(() => {
    expect(cards().length).toBeLessThan(100);
    expect(cards().length).toBeGreaterThan(4);
    expect(container.scrollHeight).toBeGreaterThan(10_000);
  });
  await nextFrame();
  const boundary = Math.max(
    ...cards()
      .map((node) => Number(node.dataset.pluginId!.slice(-4)))
      .filter((index) => index < 100),
  );
  const boundaryCard = card(boundary);
  const focused = boundaryCard.querySelector<HTMLButtonElement>(".plugin-catalog-card__install")!;
  find(".plugin-card-author", boundaryCard).focus();
  flush();
  expect(card(boundary + 1)).not.toBeNull();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(focused);
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(
    card(boundary + 1).querySelector(".plugin-catalog-card__primary-link"),
  );
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(document.activeElement).toBe(focused);
  const retainedCard = card(boundary);
  setItems([plugin("ranked-first"), ...entries]);
  await waitForSolid(() => {
    expect(card(boundary)).toBe(retainedCard);
    expect(document.activeElement).toBe(focused);
    expect(retainedCard.parentElement!.getAttribute("aria-posinset")).toBe(String(boundary + 2));
    expect(retainedCard.parentElement!.getAttribute("aria-setsize")).toBe("1001");
  });
  setItems([entries[0]!, plugin("ranked-first"), ...entries.slice(1)]);
  await waitForSolid(() => {
    expect(card(0).parentElement!.getAttribute("aria-posinset")).toBe("1");
    expect(card(boundary)).toBe(retainedCard);
    expect(document.activeElement).toBe(focused);
  });

  const moved = entries.toSpliced(boundary, 1);
  moved.splice(500, 0, entries[boundary]!);
  setItems(moved);
  flush();
  expect(card(boundary)).toBe(retainedCard);
  expect(focused.isConnected).toBe(true);
  await nextFrame();
  expect(retainedCard.parentElement!.getAttribute("aria-posinset")).toBe("501");
  setItems(entries);
  await nextFrame();
  expect(card(boundary)).toBe(retainedCard);
  // Native keyed moves also blur on the unwindowed catalog; preserve the node
  // without adding a separate focus-restoration policy to the windowing owner.
  focused.focus();
  expect(document.activeElement).toBe(focused);

  container.scrollTop = 0;
  await nextFrame();
  setProgress(
    new Map<string, PluginInstallProgress>([
      [
        "install:window-0000",
        {
          startedAt: Date.now(),
          activities: [{ activityId: "dependencies", stage: "dependencies", status: "started" }],
        },
      ],
    ]),
  );
  await nextFrame();
  const installAction = card(0).querySelector<HTMLButtonElement>("button")!;
  installAction.click();
  await waitForSolid(() => {
    const popup = find(".plugin-install-action__popup", card(0));
    expect(popup.matches(":popover-open")).toBe(true);
    const bounds = popup.getBoundingClientRect();
    const anchor = installAction.getBoundingClientRect();
    expect(Math.abs(bounds.left - anchor.left)).toBeLessThan(2);
    expect(bounds.top).toBeGreaterThanOrEqual(anchor.bottom);
    expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight);
  });
  setProgress(undefined);
  await nextFrame();
  const firstTop = card(0).getBoundingClientRect().top;
  const nextRow = cards().find((node) => node.getBoundingClientRect().top > firstTop + 1)!;
  expect(nextRow).toBeDefined();
  const compactHeight = card(0).getBoundingClientRect().height;
  setMessages({
    "install:window-0000": { kind: "error", text: "Visible error details. ".repeat(30) },
  });
  await waitForSolid(() => {
    const tall = card(0).getBoundingClientRect();
    expect(tall.height).toBeGreaterThan(compactHeight);
    expect(nextRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(tall.bottom);
  });
  setMessages({});
  await waitForSolid(() => {
    const first = card(0).getBoundingClientRect();
    expect(first.height).toBeCloseTo(compactHeight);
    expect(nextRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(first.bottom);
  });
  // Focus traversal leaves a later row active. Measure the first two rows from the top.
  find('input[type="search"]').focus({ preventScroll: true });
  container.style.width = "360px";
  await page.viewport(390, 844);
  container.scrollTop = 0;
  await waitForSolid(() => {
    const first = card(0);
    const second = card(1);
    expect(container.scrollTop).toBe(0);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      first.getBoundingClientRect().bottom,
    );
    expect(cards().length).toBeLessThan(100);
  });
  card(999).querySelector<HTMLAnchorElement>(".plugin-catalog-card__primary-link")!.focus();
  await nextFrame();
  const bounds = card(999).getBoundingClientRect();
  const viewport = container.getBoundingClientRect();
  expect(bounds.top).toBeLessThan(viewport.bottom);
  expect(bounds.bottom).toBeGreaterThan(viewport.top);
});

it("retains focused cards when crossing the catalog windowing threshold in both directions", async () => {
  container.className = "content";
  Object.assign(container.style, { height: "500px", width: "1100px", overflow: "auto" });
  const entries = Array.from({ length: 61 }, (_, index) => plugin(`threshold-${index}`));
  const [items, setItems] = createSignal(entries.slice(0, 60));
  render(() => (
    <PluginCatalogResults
      {...catalogProps()}
      query=""
      category="tools"
      result={{ items: items() }}
    />
  ));
  const cards = () => container.querySelectorAll(".plugin-catalog-card");
  await waitForSolid(() => expect(cards()).toHaveLength(60));
  await nextFrame();
  const middle = find('[data-plugin-id="threshold-30"]');
  const focused = middle.querySelector<HTMLAnchorElement>(".plugin-card-author")!;
  focused.focus();

  for (const count of [61, 60, 61]) {
    setItems(entries.slice(0, count));
    flush();
    expect(find('[data-plugin-id="threshold-30"]')).toBe(middle);
    expect(document.activeElement).toBe(focused);
    await nextFrame();
    await waitForSolid(() => {
      expect(find('[data-plugin-id="threshold-30"]')).toBe(middle);
      expect(document.activeElement).toBe(focused);
      if (count === 60) {
        expect(cards()).toHaveLength(60);
        expect(middle.parentElement!.style.position).toBe("");
      } else {
        expect(cards().length).toBeLessThan(61);
        expect(middle.parentElement!.style.position).toBe("absolute");
      }
    });
  }
  find('[data-plugin-id="threshold-60"]')
    .querySelector<HTMLAnchorElement>(".plugin-catalog-card__primary-link")!
    .focus();
  await nextFrame();
  const last = find('[data-plugin-id="threshold-60"]').getBoundingClientRect();
  const viewport = container.getBoundingClientRect();
  expect(last.top).toBeLessThan(viewport.bottom);
  expect(last.bottom).toBeGreaterThan(viewport.top);
});

it("windows both publisher groups while keeping their search endpoints reachable", async () => {
  container.className = "content";
  Object.assign(container.style, { height: "500px", width: "1100px", overflow: "auto" });
  const items = Array.from({ length: 1_000 }, (_, index) =>
    plugin(`search-${String(index).padStart(4, "0")}`, {
      catalog: { official: index % 2 === 0 },
    }),
  );
  const [messages, setMessages] = createSignal<PluginCatalogResultsProps["messages"]>({});
  render(() => (
    <PluginCatalogResults
      {...catalogProps()}
      result={{ items }}
      query="search"
      messages={messages()}
    />
  ));
  await nextFrame();
  const groups = [...container.querySelectorAll<HTMLElement>("[data-catalog-section]")];
  expect(groups.map((group) => group.dataset.catalogSection)).toEqual(["official", "community"]);
  await waitForSolid(() => {
    expect(container.querySelectorAll(".plugin-catalog-card").length).toBeLessThan(100);
    for (const group of groups) {
      expect(group.querySelector("[aria-setsize]")?.getAttribute("aria-setsize")).toBe("500");
    }
  });
  expect(container.querySelector(".plugin-catalog-grid--results")).toBeNull();
  const firstOfficial = find('[data-plugin-id="search-0000"]');
  const height = firstOfficial.getBoundingClientRect().height;
  setMessages({
    "install:search-0000": { kind: "error", text: "Visible error details. ".repeat(100) },
  });
  await waitForSolid(() =>
    expect(firstOfficial.getBoundingClientRect().height).toBeGreaterThan(height),
  );
  for (const id of ["search-0998", "search-0999", "search-0000"]) {
    const card = find(`[data-plugin-id="${id}"]`);
    const link = card.querySelector<HTMLAnchorElement>(".plugin-catalog-card__primary-link")!;
    link.focus();
    await nextFrame();
    const bounds = card.getBoundingClientRect();
    const viewport = container.getBoundingClientRect();
    expect(document.activeElement).toBe(link);
    expect(bounds.top).toBeLessThan(viewport.bottom);
    expect(bounds.bottom, id).toBeGreaterThan(viewport.top);
  }
});

it.each([263, 362])(
  "keeps long identity text compact and clear of the action within a %ipx card",
  async (width) => {
    const onInstall = vi.fn();
    const progress = {
      startedAt: Date.now(),
      activities: [{ activityId: "dependencies", stage: "dependencies", status: "started" }],
    } satisfies PluginInstallProgress;
    for (const busy of [false, true]) {
      await renderCatalog({
        onInstall,
        busy: busy ? { "install:long-title": "install" } : {},
        installProgress: busy ? new Map([["install:long-title", progress]]) : undefined,
      });
      const grid = find(".plugin-catalog-grid");
      grid.style.gridTemplateColumns = `${width}px`;
      await nextFrame();
      const card = find(".plugin-catalog-card");
      const identity = find(".plugin-catalog-row__text", card);
      const action = card.querySelector("button")!;
      const text = identity.getBoundingClientRect();
      const button = action.getBoundingClientRect();
      expect(text.width).toBeGreaterThan(0);
      const name = find("h3", card);
      const publisher = find(".plugin-card-author", card);
      for (const field of [name, publisher]) {
        const glyphs = document.createRange();
        glyphs.selectNodeContents(field);
        expect(new Set(Array.from(glyphs.getClientRects(), (fragment) => fragment.top)).size).toBe(
          1,
        );
        expect(field.getBoundingClientRect().right).toBeLessThanOrEqual(text.right + 1);
      }
      expect(name.textContent).toBe(entry.catalog.name);
      expect(publisher.textContent).toBe("@" + entry.catalog.author);
      // A large progress button moves to the next line rather than reducing the name to a column of letters.
      if (button.top < text.bottom) {
        expect(text.right).toBeLessThanOrEqual(button.left);
      } else {
        expect(text.width).toBeGreaterThan(120);
      }
      expect(button.right).toBeLessThanOrEqual(card.getBoundingClientRect().right);
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
      expect(action.disabled).toBe(false);
      if (busy) {
        const spinner = action.querySelector<HTMLElement>(".btn__spinner");
        expect(spinner).not.toBeNull();
        expect(getComputedStyle(spinner!).animationName).toBe("btn-spinner-spin");
        expect(action.getAttribute("aria-busy")).toBe("true");
      }
      await page.elementLocator(action).click();
      if (busy) {
        await expect.poll(() => action.getAttribute("aria-expanded")).toBe("true");
        expect(card.querySelector('[role="status"]')?.textContent).toContain(
          "Installing plugin dependencies",
        );
      }
    }
    expect(onInstall).toHaveBeenCalledOnce();
  },
);

it.each([263, 362])(
  "keeps the Installed label visible inside a %ipx Featured row",
  async (width) => {
    await renderCatalog({
      intent: "featured",
      query: "",
      result: {
        items: [{ ...entry, local: { ...entry.local, installed: true, state: "enabled" } }],
      },
    });
    find(".plugin-catalog-grid").style.gridTemplateColumns = `${width}px`;
    const card = find(".plugin-catalog-card");
    const status = find(".plugin-catalog-card__status", card);
    expect(status.getAttribute("aria-label")).toBe("Installed (Enabled)");
    expect(status.textContent).toBe("Installed");
    const dot = find(".settings-status__dot", status).getBoundingClientRect();
    expect(dot.width).toBeGreaterThan(0);
    expect(status.getBoundingClientRect().right).toBeLessThanOrEqual(
      card.getBoundingClientRect().right,
    );
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  },
);

it.each([
  [40, false],
  [80, false],
  [40, true],
] as const)(
  "fits a %i-pixel icon with official status=%s and preserves settled artwork",
  async (width, official) => {
    const icon = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="40"><rect width="100%" height="100%" fill="red"/></svg>`)}`;
    const currentSource = "https://example.com/current.svg";
    const failedSource = "https://example.com/failed.svg";
    const [iconUrls, setIconUrls] = createSignal<Record<string, string>>({
      [currentSource]: icon,
      [failedSource]: "data:image/svg+xml,not-an-svg",
    });
    const items = [
      {
        ...entry,
        id: "loaded-artwork",
        catalog: { ...entry.catalog, official, imageUrl: currentSource },
      },
      {
        ...entry,
        id: "failed-artwork",
        catalog: { ...entry.catalog, name: "Broken Artwork", imageUrl: failedSource },
      },
    ];
    const artwork = (slug = "demo", name = "Demo") => (
      <PluginArtTile slug={slug} name={name} iconUrl={icon} whiteBackground={official} />
    );
    render(() => (
      <>
        {official ? (
          artwork("official", "Official")
        ) : (
          <>
            <span class="installed-plugins-card__art">{artwork()}</span>
            {detail({ icon: artwork() })}
          </>
        )}
        <PluginCatalogResults {...catalogProps()} result={{ items }} iconUrls={iconUrls()} />
      </>
    ));
    await nextFrame();
    const images = [...container.querySelectorAll<HTMLImageElement>(".plugins-icon")].filter(
      (image) => image.getAttribute("src") === icon,
    );
    await expect
      .poll(() =>
        images.every((image) => image.complete && image.naturalWidth > 0 && !image.hidden),
      )
      .toBe(true);
    const loadedCard = find('[data-plugin-id="loaded-artwork"]');
    const failedCard = find('[data-plugin-id="failed-artwork"]');
    const loadedImage = loadedCard.querySelector<HTMLImageElement>(".plugins-icon")!;
    await expect.poll(() => failedCard.querySelector("img")).toBeNull();

    setIconUrls((current) => ({ ...current, "https://example.com/another.svg": icon }));
    flush();

    expect(loadedCard.querySelector(".plugins-icon")).toBe(loadedImage);
    expect(loadedImage.hidden).toBe(false);
    expect(loadedCard.querySelector(".skeleton")).toBeNull();
    expect(failedCard.querySelector("img")).toBeNull();
    expect(failedCard.querySelector(".skeleton")).toBeNull();
    const artworkSlot = find(".plugin-catalog-card__art", loadedCard);
    const artworkSize = loadedImage.getBoundingClientRect();
    expect(artworkSize.width).toBeGreaterThanOrEqual(artworkSlot.clientWidth - 2);
    expect(artworkSize.height).toBeLessThanOrEqual(artworkSlot.clientHeight);
    expect(getComputedStyle(loadedImage)).toMatchObject({ objectFit: "contain", padding: "0px" });
    expect(getComputedStyle(artworkSlot).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(loadedImage.parentElement).toBe(artworkSlot);
    const fallback = find(
      ".plugin-catalog-card__art--fallback svg",
      failedCard,
    ).getBoundingClientRect();
    expect(fallback.width).toBeGreaterThan(0);
    expect(fallback.height).toBeGreaterThan(0);
    if (official) {
      const image = container.querySelector<HTMLImageElement>(".plugins-icon")!;
      expect(image.parentElement!.classList.contains("plugins-tile--white")).toBe(true);
      expect(getComputedStyle(image.parentElement!).backgroundColor).toBe("rgb(255, 255, 255)");
      expect(getComputedStyle(image).padding).toBe("4px");
      return;
    }
    for (const selector of [".installed-plugins-card__art", ".plugin-catalog-detail__icon"]) {
      const frame = find(selector);
      const image = frame.querySelector("img")!;
      const tile = image.parentElement!;
      const tileStyles = getComputedStyle(tile);
      expect(image.naturalWidth).toBe(width);
      const frameBounds = frame.getBoundingClientRect();
      const imageBounds = image.getBoundingClientRect();
      expect(tile.getBoundingClientRect()).toMatchObject({
        width: frameBounds.width,
        height: frameBounds.height,
      });
      expect(imageBounds).toMatchObject({
        width:
          tile.clientWidth -
          Number.parseFloat(tileStyles.paddingLeft) -
          Number.parseFloat(tileStyles.paddingRight),
        height:
          tile.clientHeight -
          Number.parseFloat(tileStyles.paddingTop) -
          Number.parseFloat(tileStyles.paddingBottom),
      });
      expect(getComputedStyle(image)).toMatchObject({ padding: "0px", objectFit: "contain" });
      expect(tileStyles.borderWidth).toBe("0px");
    }
  },
);

it("fills the remaining viewport with card-sized placeholders across resizes", async () => {
  await renderCatalog({
    reads: { browse: Promise.withResolvers<null>().promise, categories: null, more: null },
  });
  const errors: string[] = [];
  const onError = (event: ErrorEvent) => errors.push(event.message);
  window.addEventListener("error", onError);
  try {
    for (const { width, height } of [
      { width: 1847, height: 1344 },
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
      { width: 1366, height: 768 },
    ]) {
      await page.viewport(width, height);
      await expect
        .poll(() => {
          const grid = find(".plugin-catalog-grid--skeleton");
          const cards = [...grid.children].map((card) => card.getBoundingClientRect());
          const cardHeight = cards[0]!.height;
          const row = cardHeight + Number.parseFloat(getComputedStyle(grid).rowGap);
          const bottom = cards.at(-1)!.bottom;
          return bottom >= height && bottom < height + row && cardHeight < 200;
        })
        .toBe(true);
    }
    await nextFrame();
    expect(errors).toEqual([]);
  } finally {
    window.removeEventListener("error", onError);
  }
});

it.each([390, 768, 1366, 1440])(
  "opens MCP server details in a dialog and keeps the README close at %ipx",
  async (width) => {
    await page.viewport(width, 900);
    const abort = new AbortController();
    onTestFinished(() => abort.abort());
    render(() =>
      detail({
        id: "mcp",
        name: "Workspace integrations",
        identity: undefined,
        panel: renderPluginContentCapabilities({
          contracts: undefined,
          skills: [],
          tools: [],
          mcpServers: ["workspace", "private", "local"],
          mcpServerDetails: [
            {
              name: "workspace",
              url: "https://mcp.example.com/" + "long-path/".repeat(35),
              transport: "streamable-http",
              auth: "oauth",
              scope: "documents.read documents.write",
              setup: "Connect your workspace in OpenClaw.",
            },
            { name: "private", endpointRedacted: true, url: "https://private.example.test" },
          ],
          onOpenMcpServer: (server) => void showPluginMcpPreview(server, abort.signal),
        }),
        sidebar: <div style={{ "min-height": "900px" }}>Release and security metadata</div>,
        readme: <p>Use the workspace integration to read your documents.</p>,
      }),
    );
    const readme = find(".plugin-catalog-detail__readme-section");
    const capabilities = find(".plugin-capabilities");
    const sidebar = find(".plugin-catalog-detail__sidebar");
    const oneColumn =
      getComputedStyle(find(".plugin-catalog-detail__content")).gridTemplateColumns.split(/\s+/u)
        .length === 1;
    const gap = () =>
      readme.getBoundingClientRect().top - capabilities.getBoundingClientRect().bottom;
    if (oneColumn) {
      const sidebarGap =
        sidebar.getBoundingClientRect().top - readme.getBoundingClientRect().bottom;
      expect(sidebarGap).toBeGreaterThanOrEqual(0);
      expect(sidebarGap).toBeLessThanOrEqual(32);
    }
    expect(gap()).toBeGreaterThanOrEqual(20);
    expect(gap()).toBeLessThanOrEqual(32);
    await expect
      .element(page.getByRole("heading", { name: "MCP servers", exact: true }))
      .toBeVisible();
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).not.toContain("OAuth");
    const closedGap = gap();

    const row = page.getByRole("button", { name: "workspace", exact: true });
    await row.click();
    const dialog = page.getByRole("dialog", { name: "workspace", exact: true });
    await expect.element(dialog.getByText("OAuth", { exact: true })).toBeVisible();
    for (const value of [
      "streamable-http",
      "documents.read documents.write",
      "Connect your workspace in OpenClaw.",
    ]) {
      await expect.element(dialog.getByText(value, { exact: true })).toBeVisible();
    }
    const panel = dialog.element();
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(panel.textContent).not.toContain("MCP server");
    expect(panel.querySelector("header [aria-hidden='true'] svg")?.innerHTML).toBe(
      row.element().querySelector(".plugin-capability__icon svg")?.innerHTML,
    );
    expect(panel.querySelector("header [aria-hidden='true'] svg")).not.toBeNull();
    const authLabel = [...panel.querySelectorAll("dt")].find(
      (label) => label.textContent === "Authentication",
    )!;
    expect(authLabel.getBoundingClientRect().height).toBeLessThanOrEqual(
      Number.parseFloat(getComputedStyle(authLabel).lineHeight) + 1,
    );
    const bounds = panel.getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.bottom).toBeLessThanOrEqual(900);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expect(gap()).toBe(closedGap);

    await userEvent.keyboard("{Escape}");
    await expect.element(row).toHaveFocus();
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(row).toHaveFocus();
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();

    await page.getByRole("button", { name: "private", exact: true }).click();
    const redacted = page.getByRole("dialog", { name: "private", exact: true });
    await expect
      .element(
        redacted.getByText("Withheld because the endpoint may contain private connection details."),
      )
      .toBeVisible();
    expect(redacted.element().textContent).not.toContain("private.example.test");
    await userEvent.keyboard("{Escape}");

    await page.getByRole("button", { name: "local", exact: true }).click();
    await expect
      .element(
        page
          .getByRole("dialog", { name: "local", exact: true })
          .getByText("Connection details are not included in this plugin’s catalog metadata."),
      )
      .toBeVisible();
  },
);
