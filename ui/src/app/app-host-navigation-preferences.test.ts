/* @vitest-environment jsdom */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import { createShellOwner, mountShellView, settleShell } from "./app-host-solid.test-support.ts";
import { bootstrapApplication } from "./bootstrap.ts";
import { loadDragPreview } from "./drag-preview.ts";
import { NAVIGATION_RAIL_WIDTH } from "./navigation-surface.ts";
import { loadSettings, settingsKeyForGateway } from "./settings.ts";

setupSidebarTest();

describe("sidebar preferences across tabs", () => {
  it.each([false, true])(
    "preserves another tab's agent pin when resizing (storage event delivered: %s)",
    async (deliverStorageEvent) => {
      await loadDragPreview();
      vi.useFakeTimers();
      vi.stubGlobal("innerWidth", 1280);
      vi.stubGlobal("requestIdleCallback", vi.fn());
      const runtime = bootstrapApplication();
      const shell = createShellOwner();
      onTestFinished(() => {
        shell.disconnect();
        shell.element.remove();
        runtime.stop();
      });
      shell.runtime = runtime;
      document.body.append(shell.element);
      mountShellView(shell);
      shell.connect();
      await settleShell(shell);
      shell.routeState = { routeId: "chat" };
      await settleShell(shell);
      const frame = shell.shellElement;
      const divider = frame?.querySelector<HTMLElement>(".sidebar-resizer");
      expect(frame).toBeInstanceOf(HTMLElement);
      expect(divider).toBeInstanceOf(HTMLElement);
      Object.defineProperty(frame, "clientWidth", { value: 1280 });

      const key = settingsKeyForGateway(runtime.context.gateway.connection.gatewayUrl);
      const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(
        key,
        JSON.stringify({ ...stored, navWidth: 360, pinnedAgentIds: ["research"] }),
      );
      if (deliverStorageEvent) {
        window.dispatchEvent(new StorageEvent("storage", { key }));
        await settleShell(shell);
        expect(runtime.context.navigation.snapshot.pinnedAgentIds).toEqual(["research"]);
        expect(frame!.style.getPropertyValue("--shell-nav-expanded-width")).toBe(
          `${360 + NAVIGATION_RAIL_WIDTH}px`,
        );
      }

      const startWidth = runtime.context.navigation.snapshot.navWidth + NAVIGATION_RAIL_WIDTH;
      const writes = vi.spyOn(localStorage, "setItem");
      const settingsWrites = () => writes.mock.calls.filter(([storedKey]) => storedKey === key);
      const pointer = (target: EventTarget, type: string, clientX: number) =>
        target.dispatchEvent(new PointerEvent(type, { button: 0, clientX, pointerId: 7 }));
      pointer(divider!, "pointerdown", startWidth);
      pointer(window, "pointermove", startWidth + 12);
      await settleShell(shell);
      const nav = frame!.querySelector<HTMLElement>(":scope > .shell-nav");
      const content = frame!.querySelector<HTMLElement>(":scope > .content");
      expect(getComputedStyle(nav!).width).toBe(`${startWidth + 12}px`);
      expect(getComputedStyle(content!).borderInlineStartWidth).toBe(`${startWidth + 12}px`);
      expect(getComputedStyle(frame!).gridTemplateColumns).toBe(
        `${startWidth + 12}px minmax(0, 1fr)`,
      );
      expect(frame!.style.getPropertyValue("--shell-nav-expanded-width")).toBe(`${startWidth}px`);
      expect(divider!.getAttribute("aria-valuetext")).toBe(`${startWidth + 12} pixels`);
      expect(settingsWrites()).toHaveLength(0);

      const finalWidth = startWidth + 24;
      pointer(window, "pointermove", finalWidth);
      pointer(window, "pointerup", finalWidth);
      await settleShell(shell);

      expect(settingsWrites()).toHaveLength(1);
      expect(loadSettings()).toMatchObject({
        navWidth: finalWidth - NAVIGATION_RAIL_WIDTH,
        pinnedAgentIds: ["research"],
      });
      expect(runtime.context.navigation.snapshot.pinnedAgentIds).toEqual(["research"]);
      expect(frame!.style.getPropertyValue("--shell-nav-expanded-width")).toBe(`${finalWidth}px`);
      expect(document.querySelector("style[data-drag-preview]")).toBeNull();
      expect(getComputedStyle(nav!).width).not.toBe(`${startWidth + 12}px`);
      expect(getComputedStyle(frame!).gridTemplateColumns).not.toContain(`${startWidth + 12}px`);

      divider!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", cancelable: true }));
      await settleShell(shell);
      expect(settingsWrites()).toHaveLength(2);
      expect(divider!.getAttribute("aria-valuetext")).toBe("292 pixels");
    },
  );
});
