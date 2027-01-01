import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { installTitleTooltips } from "../../../components/tooltip-title.ts";
import { i18n, t } from "../../../i18n/index.ts";
import { KEYBOARD_SHORTCUT_COMBOS } from "../../../lib/keyboard-shortcut-contract.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSidebarRegionCallbackMocks } from "../../../test-helpers/sidebar-region-callbacks.ts";
import { phase } from "../../../test-helpers/solid-menu.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import "../../../styles.css";
import "../../../styles/chat/startup-layout.css";
import "../../../styles/chat/layout.css";
import "../../../styles/chat/split-view.css";
import { sidebarPanelDefinitions } from "../chat-pane-embedded-panels.ts";
import { openSlot, setSidebarOpen } from "../sidebar-layout.ts";
import {
  chatPaneHeaderSharing,
  chatPaneHeaderSessionMenu,
  mountChatPaneHeader,
} from "./chat-pane-header.test-support.ts";
import { DesktopFrameControls } from "./chat-sidebar-desktop-frame-controls.tsx";
import { ChatSidebarEditorMenu } from "./chat-sidebar-editor-menu.tsx";

describe.skipIf(typeof HTMLElement.prototype.checkVisibility !== "function")(
  "chat pane branch tooltip positioning",
  () => {
    const containers: HTMLElement[] = [];
    let dispose: () => void;

    beforeEach(async () => {
      await page.viewport(1200, 800);
      await i18n.setLocale("en");
      dispose = installTitleTooltips(document);
    });

    afterEach(() => {
      dispose();
      containers.splice(0).forEach((container) => container.remove());
    });

    it.each(["dark", "light"])(
      "keeps public sharing neutral and aligned in the %s theme",
      async (theme) => {
        const root = document.documentElement;
        const previousMode = root.getAttribute("data-theme-mode");
        root.setAttribute("data-theme-mode", theme);
        onTestFinished(() => {
          if (previousMode === null) {
            root.removeAttribute("data-theme-mode");
          } else {
            root.setAttribute("data-theme-mode", previousMode);
          }
        });
        const { container } = mountChatPaneHeader(containers, {
          sharingControl: chatPaneHeaderSharing({ cachedPublished: true }),
        });
        const trigger = container.querySelector<HTMLElement>(".chat-pane__sharing-trigger")!;
        const state = trigger.querySelector<HTMLElement>(".chat-pane__sharing-trigger-state")!;
        expect(state.textContent).toBe("Public");
        expect(getComputedStyle(state).color).toBe(getComputedStyle(trigger).color);
        const icons = trigger.querySelectorAll("svg");
        expect(icons).toHaveLength(2);
        expect(getComputedStyle(icons[0]!).color).toBe(getComputedStyle(icons[1]!).color);
        const icon = icons[0]!.getBoundingClientRect();
        const label = state.lastElementChild!.getBoundingClientRect();
        expect(label.left - icon.right).toBeCloseTo(4);
        expect(label.top + label.height / 2).toBeCloseTo(icon.top + icon.height / 2);
        expect(
          icons[1]!.getBoundingClientRect().left - state.getBoundingClientRect().right,
        ).toBeCloseTo(0);
      },
    );

    it("keeps desktop title padding while placing the session menu directly beside it", () => {
      const { container } = mountChatPaneHeader(containers, {
        sessionMenuAction: chatPaneHeaderSessionMenu(),
      });
      const title = container.querySelector<HTMLElement>(".chat-pane__session-title-button")!;
      const actions = container.querySelector<HTMLElement>(".chat-pane__identity-actions")!;
      const style = getComputedStyle(title);
      expect(style.paddingInlineStart).toBe("8px");
      expect(style.paddingInlineEnd).toBe("8px");
      expect(actions.getBoundingClientRect().left).toBeCloseTo(title.getBoundingClientRect().right);
    });

    it.each(["Hello hello", "A long session title that should use the available header width"])(
      "fits the loaded title and keeps its menu adjacent: %s",
      async (title) => {
        const { container, update } = mountChatPaneHeader(containers, {
          title: "",
          titlePending: true,
          sessionMenuAction: chatPaneHeaderSessionMenu(),
        });
        const menu = container.querySelector<HTMLElement>(".chat-pane__identity-actions")!;
        update({ title, titlePending: false });
        await waitForSolid(() => expect(container.textContent).toContain(title));
        const text = container.querySelector<HTMLElement>(".chat-pane__session-title-text")!;
        const range = document.createRange();
        range.selectNodeContents(text);
        expect(text.getBoundingClientRect().width).toBeCloseTo(
          range.getBoundingClientRect().width,
          1,
        );
        expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
        const button = container.querySelector<HTMLElement>(".chat-pane__session-title-button")!;
        expect(menu.getBoundingClientRect().left).toBeCloseTo(
          button.getBoundingClientRect().right,
          1,
        );
      },
    );

    it.each([false, true])(
      "reserves the trailing header region before actions arrive (agent=%s)",
      async (agent) => {
        const { container, update } = mountChatPaneHeader(containers, {
          agent: agent ? { id: "research", name: "Research", textAvatar: "🔬" } : undefined,
          onToggleSidePanel: vi.fn(),
        });
        const trailing = container.querySelector<HTMLElement>(".chat-pane__header-trailing")!;
        const actions = container.querySelector<HTMLElement>(".chat-pane__actions")!;
        const actionsBefore = actions.getBoundingClientRect();
        const panels = container.querySelector<HTMLElement>(".chat-pane__panels-toggle")!;
        const before = trailing.getBoundingClientRect();
        const panelsBefore = panels.getBoundingClientRect();
        update({ runAction: { onAbort: vi.fn() } });
        await waitForSolid(() =>
          expect(container.querySelector(".chat-subagent-detail__stop")).not.toBeNull(),
        );
        const after = trailing.getBoundingClientRect();
        expect(after.left).toBeCloseTo(before.left, 1);
        expect(after.width).toBeCloseTo(before.width, 1);
        expect(actions.getBoundingClientRect().left).toBeCloseTo(actionsBefore.left, 1);
        expect(actions.getBoundingClientRect().width).toBeCloseTo(actionsBefore.width, 1);
        expect(panels.getBoundingClientRect().right).toBeCloseTo(panelsBefore.right, 1);
      },
    );

    function findElement(root: ParentNode, selector: string) {
      return root.querySelector<HTMLElement>(selector)!;
    }

    const click = (target: HTMLElement) => page.elementLocator(target).click();

    async function openFallbackPanels(container: ParentNode) {
      const menu = findElement(container, ".chat-pane__layout-menu");
      const trigger = findElement(menu, ".chat-pane__layout-trigger");
      if (trigger.getAttribute("aria-expanded") !== "true") {
        await click(trigger);
      }
      await expect
        .poll(() => menu.querySelector<HTMLElement>(".oc-menu")?.dataset.phase)
        .toBe("open");
      return menu;
    }

    async function selectFallbackPanelAction(container: ParentNode, name: string) {
      const menu = await openFallbackPanels(container);
      const action = [...menu.querySelectorAll<HTMLElement>("[role^=menuitem]")].find(
        (item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === name,
      );
      expect(action).toBeDefined();
      await click(action!);
      await expect
        .poll(() => menu.querySelector<HTMLElement>(".oc-menu")?.dataset.phase)
        .toBe("hidden");
    }

    it.each([
      [390, 844, null, ""],
      [768, 1024, null, ""],
      [1366, 768, null, ""],
      [1440, 900, "start", "90px"],
      [1440, 900, "end", "146px"],
    ] as const)(
      "keeps agent identity and keyboard context usable at %sx%s with %s inset",
      async (width, height, inset, value) => {
        await page.viewport(width, height);
        const { container, props } = mountChatPaneHeader(containers, {
          mergedChrome: width <= 768,
          narrow: width <= 768,
          agent: {
            id: "research",
            name: "Research lead for international policy and technology",
            textAvatar: "🔬",
          },
          sessionMenuAction: chatPaneHeaderSessionMenu(),
        });
        const header = findElement(container, ".chat-pane__header");
        if (inset) {
          header.style.setProperty(`--chat-pane-header-inset-${inset}`, value);
          header.style[inset === "start" ? "paddingLeft" : "paddingRight"] = value;
        }
        const trigger = findElement(container, ".chat-pane__agent-identity");
        const actions = findElement(container, ".chat-pane__header-trailing");
        const avatar = findElement(container, ".chat-pane__agent-avatar");
        expect(trigger.checkVisibility()).toBe(true);
        if (width <= 768) {
          const name = findElement(container, ".chat-pane__agent-name");
          expect(name.getBoundingClientRect().width).toBeGreaterThan(40);
          const headerCenter = header.getBoundingClientRect().left + header.clientWidth / 2;
          const identity = findElement(container, ".chat-pane__header-agent");
          const identityCenter = identity.getBoundingClientRect().left + identity.clientWidth / 2;
          expect(Math.abs(identityCenter - headerCenter)).toBeLessThanOrEqual(2);
        } else {
          expect(findElement(container, ".chat-pane__session-title").checkVisibility()).toBe(true);
        }
        expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(
          actions.getBoundingClientRect().left,
        );
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
        expect(trigger.getAttribute("aria-label")).toBe(
          t("agentChip.namedSettings", { name: props.agent!.name }),
        );
        expect(trigger.hasAttribute("title")).toBe(false);
        const idle = trigger.getBoundingClientRect();
        const avatarBounds = avatar.getBoundingClientRect();
        if (width <= 768) {
          const nameBounds = findElement(
            container,
            ".chat-pane__agent-name",
          ).getBoundingClientRect();
          expect(nameBounds.top).toBeGreaterThanOrEqual(avatarBounds.bottom);
        }
        expect(getComputedStyle(trigger).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        await userEvent.hover(trigger);
        const hovered = trigger.getBoundingClientRect();
        expect(hovered.width).toBeCloseTo(idle.width);
        expect(hovered.left).toBeCloseTo(idle.left);
        await click(avatar);
        expect(props.onOpenAgentSettings).toHaveBeenCalledExactlyOnceWith("research");
        vi.mocked(props.onOpenAgentSettings!).mockClear();
        trigger.focus();
        await userEvent.keyboard("{Enter}");
        expect(props.onOpenAgentSettings).toHaveBeenCalledExactlyOnceWith("research");
      },
    );

    it("keeps the project icon click inside its own target in a narrow desktop pane", async () => {
      await page.viewport(1100, 900);
      const { container, props } = mountChatPaneHeader(containers, {
        title: "Prepare the autumn release",
        workspaceLabel: "workspace",
        gatewayStatus: { kind: "offline", onRetry: vi.fn() },
        sharingControl: chatPaneHeaderSharing(),
        sessionMenuAction: chatPaneHeaderSessionMenu(),
        detailsControl: {
          chat: undefined,
          elements: undefined,
          mobile: false,
          presentation: true,
          setRef: () => {},
        },
        onToggleSidePanel: vi.fn(),
      });
      container.style.cssText = "position: fixed; top: 80px; left: 310px; width: 312px";
      const header = findElement(container, ".chat-pane__header");
      await expect.element(page.elementLocator(header)).toBeVisible();
      const project = [
        ...container.querySelectorAll<HTMLButtonElement>(".chat-pane__workspace-chip"),
      ].find((button) => button.checkVisibility())!;
      const menu = document.getElementById(project.getAttribute("aria-controls")!)!;
      const icon = project.querySelector<SVGElement>("svg")!;
      const title = [
        ...container.querySelectorAll<HTMLElement>(".chat-pane__session-title-text"),
      ].find((element) => element.checkVisibility())!;
      for (const width of [312, 644]) {
        container.style.width = `${width}px`;
        const iconBounds = icon.getBoundingClientRect();
        const projectBounds = project.getBoundingClientRect();
        expect(projectBounds.left).toBeLessThanOrEqual(iconBounds.left);
        expect(projectBounds.right).toBeGreaterThanOrEqual(iconBounds.right);
        await page.elementLocator(project).click({
          position: {
            x: iconBounds.right - projectBounds.left - 1,
            y: iconBounds.top - projectBounds.top + iconBounds.height / 2,
          },
        });
        expect(props.onBeginRename).not.toHaveBeenCalled();
        await expect
          .element(page.getByRole("menuitem", { name: "Copy path", exact: true }))
          .toBeVisible();
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
        if (width === 312) {
          expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
          expect(getComputedStyle(title).textOverflow).toBe("ellipsis");
          expect(getComputedStyle(title).overflow).toBe("hidden");
        }
        await userEvent.keyboard("{Escape}");
        await phase(menu, "hidden");
      }
    });

    it("expands and docks through the native desktop frame controls", async () => {
      const setDock = vi.fn();
      const togglePanelExpanded = vi.fn();
      const mounted = mountSolid(() => (
        <DesktopFrameControls
          layout={openSlot({ columns: [] }, "subagents")}
          panelDefinitions={sidebarPanelDefinitions()}
          callbacks={createSidebarRegionCallbackMocks({ togglePanelExpanded, setDock })}
          onCloseAll={() => Promise.resolve()}
          closing={false}
          closable={false}
          hasConversation={false}
        />
      ));
      const controls = page.elementLocator(mounted.container);
      await controls.getByRole("button", { name: "Expand Side panel", exact: true }).click();
      expect(togglePanelExpanded).toHaveBeenCalledOnce();
      await controls.getByRole("button", { name: "Panel position", exact: true }).click();
      await page.getByRole("menuitemradio", { name: "Below", exact: true }).click();
      expect(setDock).toHaveBeenCalledExactlyOnceWith("bottom");
    });

    it("opens the selected editor through its native menu", async () => {
      const onOpenEditor = vi.fn();
      const { container } = mountSolid(() => (
        <ChatSidebarEditorMenu
          absolutePath="/repo/example.ts"
          open={false}
          onOpenChange={() => undefined}
          onOpenEditor={onOpenEditor}
        />
      ));
      await page.elementLocator(container).getByRole("button", { name: "Open in editor" }).click();
      await page.getByRole("menuitem", { name: "VS Code" }).click();
      expect(onOpenEditor).toHaveBeenCalledExactlyOnceWith("vscode");
    });

    it.each(["ltr", "rtl"])(
      "keeps compact controls and scrollable panel choices inside the viewport in %s",
      async (direction) => {
        await page.viewport(390, 844);
        const originalDirection = document.documentElement.dir;
        onTestFinished(() => {
          document.documentElement.dir = originalDirection;
        });
        document.documentElement.dir = direction;
        const onTerminal = vi.fn();
        const { container } = mountChatPaneHeader(containers, {
          mergedChrome: true,
          narrow: true,
          panelMenuActions: [
            {
              id: "terminal",
              label: "Terminal",
              icon: "copy",
              shortcut: KEYBOARD_SHORTCUT_COMBOS.terminalPanel,
              onActivate: onTerminal,
            },
            ...sidebarPanelDefinitions()
              .filter((definition) =>
                [
                  "browser",
                  "workspace",
                  "companion",
                  "desktop",
                  "subagents",
                  "processes",
                  "discussion",
                ].includes(definition.slot),
              )
              .map(({ slot: id, label, icon }) => ({ id, label, icon, onActivate: vi.fn() })),
          ],
          onOpenSplitView: vi.fn(),
          runningSubagentCount: 12,
          detailsControl: {
            chat: undefined,
            mobile: false,
            presentation: true,
            elements: {},
            setRef: () => {},
          },
          sidebarLayout: { columns: [] },
          onLayoutChange: vi.fn(),
          onToggleSidePanel: vi.fn(),
          sharingControl: chatPaneHeaderSharing(),
          sessionMenuAction: chatPaneHeaderSessionMenu(),
        });
        container.style.width = "320px";
        const header = findElement(container, ".chat-pane__header");
        await expect.element(page.elementLocator(header)).toBeVisible();
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
        const headerBounds = header.getBoundingClientRect();
        for (const selector of [
          ".chat-details-toggle",
          ".chat-pane__sharing-trigger",
          ".chat-pane__layout-trigger",
          ".chat-header-session-menu__trigger",
        ]) {
          const button = container.querySelector<HTMLElement>(selector)!;
          expect(button.checkVisibility()).toBe(true);
          expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
          expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(headerBounds.right);
        }
        expect(container.querySelector(".chat-pane__subagents-running")?.textContent).toContain(
          "Subagents · 12 running",
        );
        container.style.width = "";
        const menu = await openFallbackPanels(container);
        const trigger = findElement(menu, ".chat-pane__layout-trigger");
        expect(trigger.getAttribute("aria-label")).toBe(t("chat.sessionHeader.panels"));
        expect(trigger.textContent?.trim()).toBe("");
        const surface = findElement(menu, ":scope > .oc-menu");
        await expect
          .element(
            page
              .getByRole("menu", { name: t("chat.sessionHeader.panels"), exact: true })
              .getByRole("menuitem", { name: "Terminal", exact: true }),
          )
          .toBeVisible();
        await Promise.all(surface.getAnimations().map((animation) => animation.finished));
        const bounds = surface.getBoundingClientRect();
        expect(bounds.width).toBeCloseTo(264, 0);
        const anchor = trigger.getBoundingClientRect();
        expect(direction === "ltr" ? bounds.right : bounds.left).toBeCloseTo(
          direction === "ltr" ? anchor.right : anchor.left,
          0,
        );
        expect(bounds.top).toBeGreaterThanOrEqual(anchor.bottom);
        expect(bounds.top - anchor.bottom).toBeLessThanOrEqual(12);
        expect(bounds.height).toBeCloseTo(360, 0);
        expect(surface.scrollHeight).toBeGreaterThan(surface.clientHeight);
        const terminalDetails = surface.querySelector<HTMLElement>(
          '[data-value="terminal"] > .oc-menu-item__details',
        )!;
        expect(terminalDetails.querySelector("kbd")).not.toBeNull();
        expect(getComputedStyle(terminalDetails).display).toBe("none");
        await selectFallbackPanelAction(container, "Terminal");
        expect(onTerminal).toHaveBeenCalledOnce();
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
      },
    );

    it("keeps local Details reachable when the mobile session menu is unavailable", async () => {
      await page.viewport(390, 844);
      const onOpenDetails = vi.fn();
      const fixture = mountChatPaneHeader(containers, {
        mergedChrome: true,
        narrow: true,
        session: undefined,
        onOpenDetails,
      });
      const trigger = findElement(fixture.container, ".chat-details-toggle");
      await click(trigger);
      expect(onOpenDetails).toHaveBeenCalledWith(trigger);
      fixture.update({ session: { key: "agent:main:main", kind: "direct", updatedAt: 0 } });
      expect(fixture.container.querySelector(".chat-details-toggle")).toBeNull();
    });

    it("closes the compact fallback before changing its contents and restores focus on selection and Escape", async () => {
      const observations: Array<{ open: boolean; focused: boolean }> = [];
      const fixture: ReturnType<typeof mountChatPaneHeader> = mountChatPaneHeader(containers, {
        mergedChrome: true,
        narrow: true,
        sidebarLayout: openSlot({ columns: [] }, "subagents"),
        onToggleSidePanel: () => {
          const menu = fixture.container.querySelector(".chat-pane__layout-menu")!;
          const trigger = menu.querySelector("button")!;
          observations.push({
            open: trigger.getAttribute("aria-expanded") === "true",
            focused: document.activeElement === trigger,
          });
          fixture.update({
            sidebarLayout: setSidebarOpen(
              fixture.props.sidebarLayout!,
              !fixture.props.sidebarLayout!.open,
            ),
          });
        },
      });
      const trigger = findElement(fixture.container, ".chat-pane__layout-trigger");
      const menu = fixture.container.querySelector(".chat-pane__layout-menu")!;
      const surface = menu.querySelector<HTMLElement>('[role="menu"]')!;
      const shown = vi.fn();
      surface.addEventListener("overlay-after-show", shown, { once: true });
      await openFallbackPanels(fixture.container);
      expect(shown).toHaveBeenCalledOnce();
      const closingAnimation = surface.animate({ opacity: [1, 0.9] }, { duration: 1000 });
      closingAnimation.pause();
      onTestFinished(() => closingAnimation.cancel());
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(surface.dataset.phase).toBe("closing");
      expect(surface.matches(":popover-open")).toBe(true);
      expect(document.activeElement).toBe(trigger);
      closingAnimation.cancel();
      await openFallbackPanels(fixture.container);
      expect(surface.dataset.phase).toBe("open");
      for (const [index, label] of ["Minimize side panel", "Side panel"].entries()) {
        const hidden = new Promise<Event>((resolve) => {
          surface.addEventListener("overlay-after-hide", resolve, { once: true });
        });
        await selectFallbackPanelAction(fixture.container, label);
        expect((await hidden).target).toBe(surface);
        expect(observations).toHaveLength(index + 1);
        expect(surface.matches(":popover-open")).toBe(false);
        expect(document.activeElement).toBe(trigger);
      }
      expect(observations).toEqual(
        Array.from({ length: 2 }, () => ({ open: false, focused: true })),
      );
    });
  },
);

it("positions desktop Details on opening even when the pane width just changed", () => {
  const pane = document.createElement("div");
  const frame = document.createElement("div");
  pane.style.cssText = "width: 900px; --desktop-side-reserve: 0px; --desktop-divider-reserve: 0px";
  frame.style.cssText = "position: relative; width: 900px; height: 500px";
  pane.append(frame);
  document.body.append(pane);
  onTestFinished(() => pane.remove());
  const { container } = mountChatPaneHeader([], {
    detailsControl: {
      chat: {
        sessionKey: "agent:main:test",
        currentAgentId: "main",
        messages: [],
        progressCardError: "access-denied",
        selectedSession: undefined,
      },
      elements: { pane, frame },
      mobile: false,
      nativePresentation: "desktop",
      presentation: true,
      setRef() {},
    },
  });
  pane.style.setProperty("--desktop-side-reserve", "300px");
  container.querySelector<HTMLButtonElement>(".chat-details-toggle")!.click();
  flush();
  const panel = frame.querySelector<HTMLElement>(".chat-details")!;
  expect(panel.hidden).toBe(false);
  expect(frame.style.getPropertyValue("--chat-details-frame-width")).toBe("600px");
  expect(panel.style.top).toBe("8px");
  expect(panel.style.left).not.toBe("");
  expect(panel.style.maxHeight).not.toBe("");
});
