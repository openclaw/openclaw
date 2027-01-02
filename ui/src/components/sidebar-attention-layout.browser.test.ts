import { render as renderSolid } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { MentionInboxItem } from "../../../packages/gateway-protocol/src/index.js";
import type { ApplicationContext } from "../app/context.ts";
import type { MentionsCapability } from "../app/mentions.ts";
import { client, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { createApplicationOverlays } from "../app/overlays.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import {
  buildSidebarInboxEntries,
  type SidebarAttentionItem,
  type SidebarInboxEntry,
} from "./sidebar-attention-entries.ts";
import {
  SidebarAttentionPanel,
  type SidebarAttentionPanelParams,
} from "./sidebar-attention-panel.runtime.tsx";
import "../test-helpers/load-styles.ts";
import "../styles/hub-tabs.css";
import "../styles/sidebar-attention-floating.css";
import "../styles/sidebar-issues.css";
import { readSidebarOpenClawIdAttention } from "./sidebar-attention-store.test-support.ts";
import "./sidebar-attention.tsx";
import { inboxMention } from "./sidebar-inbox.test-support.ts";
import layoutCss from "../styles/layout.css?inline";
import floatingCss from "../styles/sidebar-attention-floating.css?inline";

const query = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector)!;
const part = (root: ParentNode, name: string) => query(root, `.sidebar-issues-panel__${name}`);
const bounds = (target: Element | Range) => target.getBoundingClientRect();
const style = (target: Element) => getComputedStyle(target);
function backgroundAlpha(target: Element) {
  const paint = document.createElement("canvas").getContext("2d")!;
  paint.fillStyle = style(target).backgroundColor;
  paint.fillRect(0, 0, 1, 1);
  return paint.getImageData(0, 0, 1, 1).data[3];
}
function horizontalOverflow(inner: Element | Range, outer: Element) {
  const child = bounds(inner);
  const parent = bounds(outer);
  return Math.max(parent.left - child.left, child.right - parent.right);
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, html = "") {
  return Object.assign(document.createElement(tag), { className, innerHTML: html });
}
function shellFor(mobile = false) {
  return document.body.appendChild(element("div", mobile ? "shell shell--mobile-nav" : "shell"));
}
const mountedPanels = new Map<Element, () => void>();

const authWarning: SidebarAttentionItem = {
  type: "attention",
  category: "system",
  dismissal: { kind: "modelAuthExpired", signature: "expired-profile" },
  requiresAction: true,
  severity: "warning",
  kind: "modelAuthExpired",
  icon: "plug",
  label: "Auth expired",
  detail: "Reconnect the provider.",
  action: { kind: "navigate", routeId: "config" },
  signature: "expired-profile",
};

function inboxEntries(attention: SidebarAttentionItem[], mentions: MentionInboxItem[]) {
  return buildSidebarInboxEntries({
    approvals: [],
    attention,
    mentions,
    update: null,
  });
}
type PanelFixtureParams = SidebarAttentionPanelParams & {
  context: ApplicationContext;
  mentions: MentionsCapability;
};
function mountPanel(
  params: PanelFixtureParams,
  shell = document.body.appendChild(document.createElement("div")),
) {
  mountedPanels.set(
    shell,
    renderSolid(
      () =>
        SidebarAttentionPanel(
          params,
          { ...params.context, sidebarAttention: {} } as ApplicationContext,
          params.mentions,
        ),
      shell,
    ),
  );
  flush();
  return shell;
}
function panelParams(entries: readonly SidebarInboxEntry[]): PanelFixtureParams {
  const harness = createGatewayHarness(client(vi.fn(async () => ({}))));
  const { gateway } = harness;
  harness.update({
    hello: {
      ...gateway.snapshot.hello!,
      auth: { role: "operator", scopes: ["operator.read"] },
      features: { methods: ["mentions.dismiss"] },
    },
  });
  const overlays = createApplicationOverlays(gateway);
  onTestFinished(() => overlays.dispose());
  return {
    context: {
      basePath: "",
      navigate: vi.fn(),
      gateway,
      overlays,
    } as unknown as ApplicationContext,
    mentions: {
      snapshot: {
        phase: "ready",
        items: entries.flatMap((entry) => (entry.type === "mention" ? [entry.mention] : [])),
        mutedPlugins: [],
        dismissing: [],
        error: null,
      },
      refresh: vi.fn().mockResolvedValue(undefined),
      mutePlugin: vi.fn(),
      dismiss: vi.fn().mockResolvedValue(undefined),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    },
    entries,
    onClose: () => {},
    onDismiss: vi.fn(),
    onNavigate: () => {},
    onOpen: () => {},
    panelPosition: { left: 0, anchor: "top", top: 0 },
  };
}

function selectInboxTab(shell: HTMLElement, tab: string) {
  query(shell, `#sidebar-issues-tab-${tab}`).click();
  flush();
}

afterEach(() => {
  mountedPanels.forEach((dispose) => dispose());
  mountedPanels.clear();
  document.body.replaceChildren();
  document.documentElement.classList.remove(
    "openclaw-native-nav",
    "openclaw-native-macos",
    "openclaw-native-web-chrome",
  );
});

describe.runIf("__vitest_browser__" in globalThis)("Inbox panel layout", () => {
  it("shows seven desktop mentions and keeps the remaining rows scrollable", () => {
    const shell = shellFor();
    const mentions = Array.from({ length: 16 }, (_, index) => inboxMention(String(index)));
    mountPanel(panelParams(inboxEntries([], mentions)), shell);
    const list = part(shell, "list");
    const rows = [...shell.querySelectorAll<HTMLElement>(".sidebar-mention-row")];
    const viewport = bounds(list);
    const visibleRows = rows.filter((row) => {
      const content = bounds(part(row, "content"));
      return content.top >= viewport.top && content.bottom <= viewport.bottom;
    });
    expect(visibleRows).toHaveLength(7);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    const headerTop = bounds(part(shell, "header")).top;
    list.scrollTop = list.scrollHeight;
    expect(bounds(rows.at(-1)!).bottom).toBeLessThanOrEqual(viewport.bottom);
    expect(bounds(part(shell, "header")).top).toBe(headerTop);
  });

  it("keeps the header and tabs fixed when the selected category is empty", async () => {
    const params = panelParams([authWarning]);

    for (const mobile of [false, true]) {
      const shell = shellFor(mobile);
      mountPanel(params, shell);
      await waitForSolid(() => expect(part(shell, "tabs")).not.toBeNull());
      const headerHeight = bounds(part(shell, "header")).height;
      const tabsTop = bounds(part(shell, "tabs")).top;

      selectInboxTab(shell, "approvals");
      expect(shell.querySelector('[data-value="dismiss-shown"]')).toBeNull();
      expect(shell.querySelector('[data-value="notifications"]')).not.toBeNull();
      expect(bounds(part(shell, "header")).height).toBe(headerHeight);
      expect(bounds(part(shell, "tabs")).top).toBe(tabsTop);
      shell.remove();
    }
  });

  it.each(["system", "mentions", "all"] as const)(
    "dismisses only the selected %s tab without mixing mentions and local snoozes",
    (selectedTab) => {
      const secondWarning: SidebarAttentionItem = {
        ...authWarning,
        label: "Anthropic",
        dismissal: { kind: "modelAuthExpired", signature: "anthropic" },
        signature: "anthropic",
      };
      const entries = inboxEntries(
        [authWarning, secondWarning],
        [inboxMention("mention-a"), inboxMention("mention-b")],
      );
      const params = panelParams(entries);
      params.mentions.snapshot.dismissing = ["mention-b"];
      const shell = mountPanel(params);
      selectInboxTab(shell, selectedTab);

      expect(
        Array.from(shell.querySelectorAll("[data-mention-id]"), (row) =>
          row.getAttribute("data-mention-id"),
        ),
      ).toEqual(selectedTab === "system" ? [] : ["mention-a", "mention-b"]);
      part(shell, "more").click();
      flush();
      query(shell, '[data-value="dismiss-shown"]').click();

      expect(vi.mocked(params.mentions.dismiss).mock.calls).toEqual(
        selectedTab === "system" ? [] : [[["mention-a"]]],
      );
      expect(vi.mocked(params.onDismiss).mock.calls).toEqual(
        selectedTab === "mentions" ? [] : [[authWarning.dismissal], [secondWarning.dismissal]],
      );
    },
  );

  it("shows mention loading only after a delay and only while the list has nothing to show", async () => {
    const params = panelParams(inboxEntries([authWarning], []));
    params.mentions.snapshot.phase = "loading";
    const all = mountPanel(params, shellFor());
    const mentions = mountPanel(params, shellFor());
    selectInboxTab(mentions, "mentions");
    expect([part(mentions, "loading"), part(mentions, "empty")]).toEqual([null, null]);
    await waitForSolid(() =>
      expect(part(mentions, "loading")?.textContent).toBe("Loading mentions…"),
    );
    expect([part(all, "loading"), part(all, "mentions-note"), part(all, "empty")]).toEqual([
      null,
      null,
      null,
    ]);
    params.mentions.snapshot.phase = "ready";
    const loaded = mountPanel(params, shellFor());
    selectInboxTab(loaded, "mentions");
    expect([part(loaded, "loading"), part(loaded, "empty")?.tagName]).toEqual([null, "DIV"]);
  });

  it("keeps existing mentions visible with a refresh action after a request fails", () => {
    const entries = inboxEntries([], [inboxMention("mention-a")]);
    const params = panelParams(entries);
    params.mentions.snapshot.phase = "error";
    params.mentions.snapshot.error = "Connection interrupted";
    const shell = mountPanel(params);
    selectInboxTab(shell, "mentions");

    expect(query(shell, '[data-mention-id="mention-a"]')).not.toBeNull();
    expect(part(shell, "empty")).toBeNull();
    const error = query(shell, '.sidebar-issues-panel__mentions-note[role="status"]');
    expect(error.textContent).toContain("Connection interrupted");
    const refresh = error.querySelector<HTMLButtonElement>("button")!;
    expect(refresh.textContent?.trim()).toBe("Refresh mentions");
    refresh.click();
    expect(params.mentions.refresh).toHaveBeenCalledOnce();
  });

  it.each(["base-first", "base-last"])(
    "positions collapsed sidebar attention beyond chrome controls (%s)",
    async (order) => {
      const sheets = (
        order === "base-first" ? [layoutCss, floatingCss] : [floatingCss, layoutCss]
      ).map((css) => {
        const sheet = element("style", "", css);
        document.head.append(sheet);
        return sheet;
      });
      onTestFinished(() => sheets.forEach((sheet) => sheet.remove()));
      const shell = element(
        "div",
        "shell shell--nav-collapsed shell--home-control shell--floating-attention",
        `<div class="shell-chrome-controls">
        ${'<button class="shell-chrome-controls__button"></button>'.repeat(3)}
        <button class="shell-chrome-controls__button shell-chrome-controls__home"></button></div>
      <nav class="macos-titlebar-controls">
        ${'<button class="topbar-icon-btn macos-titlebar-controls__button"></button>'.repeat(2)}</nav>
      <main class="content">
        <openclaw-sidebar-attention class="sidebar-attention--floating"></openclaw-sidebar-attention></main>`,
      );
      const provider = createApplicationContextProvider(panelParams([]).context);
      provider.append(shell);
      document.body.append(provider);

      const attention = query(shell, "openclaw-sidebar-attention");
      const chrome = query(shell, ".shell-chrome-controls");
      const nativeChrome = query(shell, ".macos-titlebar-controls");
      nativeChrome.remove();
      await waitForSolid(() => expect(query(attention, ".sidebar-issues-button")).not.toBeNull());
      const inbox = query(attention, ".sidebar-issues-button");

      expect(style(attention)).toMatchObject({ position: "fixed", display: "flex" });
      expect(bounds(attention).left).toBeGreaterThanOrEqual(bounds(chrome).right + 8);
      const paint = () => ({
        border: style(inbox).borderTopWidth,
        background: style(inbox).backgroundColor,
      });
      expect(Number.parseFloat(paint().border)).toBeGreaterThan(0);
      const { page } = await import("vitest/browser");
      await page.elementLocator(query(chrome, "button")).hover();
      const resting = paint();
      expect(resting.background).not.toBe("rgba(0, 0, 0, 0)");
      expect(style(inbox).boxShadow).not.toBe("none");
      expect(style(inbox).backdropFilter).toBe("blur(10px)");
      await page.elementLocator(inbox).hover();
      const hovered = paint();
      expect(hovered.border).toBe(resting.border);
      expect(hovered.background).not.toBe(resting.background);
      await page.elementLocator(query(chrome, "button")).hover();
      inbox.setAttribute("aria-expanded", "true");
      expect(paint()).toEqual(hovered);
      inbox.setAttribute("aria-expanded", "false");
      expect(paint()).toEqual(resting);

      document.documentElement.classList.add("openclaw-native-nav");
      expect(bounds(attention).left).toBeGreaterThanOrEqual(8);

      document.documentElement.classList.add("openclaw-native-macos");
      expect(style(attention).top).toBe("52px");

      shell.append(nativeChrome);
      document.documentElement.classList.add("openclaw-native-web-chrome");
      const expectTransparent = () =>
        expect(style(inbox)).toMatchObject({
          borderTopWidth: "0px",
          backgroundColor: "rgba(0, 0, 0, 0)",
          boxShadow: "none",
          backdropFilter: "none",
        });
      expectTransparent();
      attention.classList.remove("sidebar-attention--floating");
      shell.classList.remove("shell--floating-attention");
      expectTransparent();
    },
  );

  it.each([
    { mobile: false, width: 390, textScale: 1 },
    { mobile: true, width: 390, textScale: 1 },
    { mobile: true, width: 320, textScale: 1 },
    { mobile: true, width: 320, textScale: 1.5 },
  ])(
    "keeps Inbox tabs readable and reachable ($width px, $textScale scale, mobile: $mobile)",
    async ({ mobile, width, textScale }) => {
      const { userEvent } = await import("vitest/browser");
      const rootStyle = document.documentElement.style;
      const previousTextScale = rootStyle.getPropertyValue("--control-ui-text-scale");
      onTestFinished(() => rootStyle.setProperty("--control-ui-text-scale", previousTextScale));
      rootStyle.setProperty("--control-ui-text-scale", String(textScale));
      const shell = shellFor(mobile);
      const entries = inboxEntries([authWarning], [inboxMention("a"), inboxMention("b")]);
      mountPanel(panelParams(entries), shell);
      const fixture = query(shell, ".sidebar-issues-panel");
      Object.assign(fixture.style, { position: "static", width: `${width}px`, height: "220px" });
      await waitForSolid(() => expect(fixture.querySelector('[role="tab"]')).not.toBeNull());
      const group = part(fixture, "tabs");
      const header = part(fixture, "header");
      const tabs = Array.from(fixture.querySelectorAll<HTMLElement>(".hub-tab"));
      expect(group.querySelector("[active]")?.getAttribute("data-tab-value")).toBe("all");
      const list = part(fixture, "list");
      const item = query(fixture, "[data-attention-kind]");

      expect(bounds(group).width).toBeLessThanOrEqual(fixture.clientWidth);
      expect(style(group)).toMatchObject({
        overflowX: "auto",
        backgroundColor: style(header).backgroundColor,
      });
      expect(style(group).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(backgroundAlpha(fixture)).toBe(255);
      expect(style(part(fixture, "list-wrap")).backgroundColor).toBe(
        style(fixture).backgroundColor,
      );
      if (textScale > 1) {
        expect(group.scrollWidth).toBeGreaterThan(group.clientWidth);
      }
      for (const [index, tab] of tabs.entries()) {
        const label = Array.from(tab.childNodes).find(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
        )!;
        const range = document.createRange();
        range.selectNodeContents(label);
        const labelBounds = bounds(range);
        const tabBounds = bounds(tab);
        if (index > 0) {
          expect(tabBounds.left).toBeGreaterThanOrEqual(bounds(tabs[index - 1]!).right - 1);
        }
        expect(labelBounds.width).toBeGreaterThan(0);
        expect(horizontalOverflow(range, tab)).toBeLessThanOrEqual(1);
        const tabBadge = tab.querySelector<HTMLElement>(".hub-tab__badge");
        if (tabBadge) {
          const badgeBounds = bounds(tabBadge);
          expect(badgeBounds.left).toBeGreaterThanOrEqual(labelBounds.right - 1);
          expect(badgeBounds.right).toBeLessThanOrEqual(tabBounds.right + 1);
        }
      }
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      tabs[0]!.focus();
      for (const [key, tab] of [
        ["End", tabs.at(-1)!],
        ["Home", tabs[0]!],
      ] as const) {
        await userEvent.keyboard(`{${key}}`);
        expect(document.activeElement).toBe(tab);
        await expect.poll(() => horizontalOverflow(tab, group)).toBeLessThanOrEqual(1);
      }
      expect(bounds(item!).right).toBeCloseTo(bounds(list!).right - 6, 0);
    },
  );

  it.each(["ltr", "rtl"])("puts the new dot on every row's icon circle (%s)", (dir) => {
    const shell = shellFor();
    shell.dir = dir;
    const params = panelParams(
      buildSidebarInboxEntries({
        approvals: [
          {
            id: "approval",
            kind: "exec",
            request: { command: "pnpm test" },
            createdAtMs: Date.now(),
            expiresAtMs: Date.now() + 60_000,
          },
        ],
        attention: [authWarning],
        mentions: [inboxMention("new"), inboxMention("seen")],
        update: null,
      }),
    );
    params.isNew = (entry) => entry.type !== "mention" || entry.mention.id === "new";
    mountPanel(params, shell);
    const dots = [...shell.querySelectorAll(".sidebar-issues-panel__icon")].map((icon) => {
      const dot = getComputedStyle(icon, "::after");
      if (dot.content === "none") {
        return null;
      }
      const radius = bounds(icon).width / 2;
      const x = Number.parseFloat(dot.left) + Number.parseFloat(dot.width) / 2 - radius;
      const y = Number.parseFloat(dot.top) + Number.parseFloat(dot.height) / 2 - radius;
      return { end: dir === "rtl" ? x < 0 : x > 0, top: y < 0, edge: Math.hypot(x, y) / radius };
    });
    expect(dots).toHaveLength(4);
    expect(dots.filter((dot) => dot === null)).toHaveLength(1);
    for (const dot of dots.filter((candidate) => candidate !== null)) {
      expect(dot).toMatchObject({ end: true, top: true });
      expect(Math.abs(dot.edge - 1)).toBeLessThan(0.1);
    }
  });

  it("trades the arrival time for dismiss on hover without moving the row", async () => {
    const { page } = await import("vitest/browser");
    const shell = shellFor();
    const timed = { ...authWarning, arrivedAtMs: Date.now() - 300_000 };
    const params = panelParams(inboxEntries([timed], []));
    params.onNavigate = vi.fn();
    mountPanel(params, shell);
    const row = part(shell, "summary");
    const age = part(shell, "age");
    const dismiss = part(shell, "dismiss");
    const before = { row: bounds(row).height, title: bounds(part(shell, "entity")).width };
    await page.elementLocator(part(shell, "header")).hover();
    await expect.poll(() => style(dismiss).opacity).toBe("0");
    expect(style(age).visibility).toBe("visible");

    await page.elementLocator(row).hover();
    await expect.poll(() => style(dismiss).opacity).toBe("1");
    expect(bounds(dismiss).right).toBe(bounds(part(shell, "mobile-close")).right);
    expect(style(age).visibility).toBe("hidden");
    expect({ row: bounds(row).height, title: bounds(part(shell, "entity")).width }).toEqual(before);

    await page.elementLocator(part(shell, "header")).hover();
    await page.elementLocator(dismiss).click();
    expect(params.onDismiss).toHaveBeenCalledExactlyOnceWith(timed.dismissal);
    expect(params.onNavigate).not.toHaveBeenCalled();
    await page.elementLocator(part(shell, "navigation-link")).click();
    expect(params.onNavigate).toHaveBeenCalledExactlyOnceWith("config", undefined);
    expect(params.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps mobile controls touch-sized and the sheet header visually continuous", () => {
    const shell = shellFor(true);
    mountPanel(panelParams([authWarning]), shell);
    const dismiss = part(shell, "dismiss");
    const more = part(shell, "more");
    const close = part(shell, "mobile-close");
    const sheet = query(shell, ".sidebar-issues-panel");
    const header = part(shell, "header");
    const list = part(shell, "list-wrap");
    const dismissStyle = style(dismiss);

    expect(dismissStyle.opacity).toBe("1");
    expect(dismissStyle.pointerEvents).not.toBe("none");
    expect(bounds(dismiss).width).toBeGreaterThanOrEqual(40);
    expect(bounds(dismiss).height).toBeGreaterThanOrEqual(40);
    expect(bounds(more).width).toBeGreaterThanOrEqual(36);
    expect(bounds(more).height).toBeGreaterThanOrEqual(36);
    expect(bounds(close).width).toBeGreaterThanOrEqual(36);
    expect(bounds(close).height).toBeGreaterThanOrEqual(36);
    expect(style(header).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(backgroundAlpha(sheet)).toBe(255);
    expect(style(list).backgroundColor).toBe(style(sheet).backgroundColor);
  });
});

it.each([
  ["light", 390],
  ["dark", 390],
  ["light", 1440],
  ["dark", 1440],
] as const)(
  "shows a claimed member browser request in the owner Inbox (%s %s)",
  async (theme, width) => {
    const { page } = await import("vitest/browser");
    await page.viewport(width, 900);
    document.documentElement.dataset.theme = theme;
    const now = Math.floor(Date.now() / 1000);
    const request = {
      requestId: "member-browser-request",
      accountId: "private-account-id",
      displayName: "Alice Example",
      email: "alice@example.test",
      label: "Safari on iOS",
      location: "Example City",
      requestedAt: now - 60,
      expiresAt: now + 1740,
    };
    const gateway = client(
      vi.fn(async (method: string) =>
        method === "openclawId.status"
          ? {
              channel: "tunnel",
              owner: true,
              status: { state: "on" },
              link: { linked: true, clawId: "test-claw", rootPub: "ed25519:root" },
            }
          : { link: { browserRequests: [request] } },
      ),
    );
    const attention = await readSidebarOpenClawIdAttention(gateway);
    const params = panelParams(attention!.items(Date.now()));
    const opened = vi.fn();
    params.onOpen = opened;
    const shell = mountPanel(params, shellFor(width === 390));
    await waitForSolid(() =>
      expect(shell.textContent).toContain("Browser request from Alice Example"),
    );
    expect(shell.textContent).toContain("Safari on iOS");
    expect(shell.textContent).toContain("Unverified request");
    const title = shell.querySelector<HTMLElement>(
      '[data-attention-kind="openClawIdBrowserRequest"] .sidebar-issues-panel__entity',
    )!;
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
    expect(shell.textContent).toContain("Location reported by OpenClaw ID: Example City");
    expect(shell.textContent).not.toContain("private-account-id");
    await page.getByText("Browser request from Alice Example", { exact: true }).click();
    await page.screenshot({ path: `./.vitest/ocf551/member-browser-inbox-${theme}-${width}.png` });
    await page.getByRole("button", { name: "Approve a new device", exact: true }).click();
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({
        action: expect.objectContaining({ kind: "openClawIdBrowserApproval", remote: true }),
      }),
    );
  },
);
