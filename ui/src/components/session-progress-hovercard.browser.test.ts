import { beforeEach, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import type { SessionProgressHovercardProvider } from "./session-progress-hovercard.runtime.tsx";
import { createHovercard } from "./session-progress-hovercard.test-support.ts";
import "./session-progress-hovercard.runtime.tsx";

beforeEach(async () => {
  await userEvent.hover(document.documentElement, { position: { x: 0, y: 0 } });
});

it("settles an empty focused preview without remounting or starving the renderer", async () => {
  const host = document.createElement(
    "openclaw-session-progress-hovercard-provider",
  ) as SessionProgressHovercardProvider;
  const link = document.createElement("a");
  link.className = "markdown-session-link";
  link.dataset.sessionKey = "agent:main:empty-preview";
  link.href = "/chat/main/empty-preview";
  link.textContent = "Empty preview";
  host.append(link);
  let mounts = 0;
  let notifyMount: (() => void) | undefined;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches(".session-progress-hovercard")) {
          mounts += 1;
          notifyMount?.();
        }
      }
    }
  });
  observer.observe(document.body, { childList: true });
  document.body.append(host);
  try {
    await host.updateComplete;
    flush();
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const mounted = new Promise<void>((resolve) => {
        notifyMount = resolve;
      });
      link.focus();
      await mounted;
      notifyMount = undefined;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      expect(mounts).toBe(attempt);
      expect(document.querySelector(".session-progress-hovercard")).toBeNull();
      expect(document.activeElement).toBe(link);
      link.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      link.blur();
    }
  } finally {
    observer.disconnect();
    host.remove();
    await host.updateComplete;
  }
});

it("sweeps across sibling sidebar rows, dismisses on click without reopening, and preserves keyboard focus", async () => {
  const rowsByKey = new Map([
    [
      "agent:research:alpha",
      {
        key: "agent:research:alpha",
        agentId: "research",
        label: "Alpha session",
        kind: "direct" as const,
        hasAutomation: false,
        hasActiveRun: false,
        lastMessagePreview: "Alpha latest summary",
      },
    ],
    [
      "agent:research:beta",
      {
        key: "agent:research:beta",
        agentId: "research",
        label: "Beta session",
        kind: "direct" as const,
        hasAutomation: false,
        hasActiveRun: false,
        lastMessagePreview: "Beta latest summary",
      },
    ],
    [
      "agent:research:gamma",
      {
        key: "agent:research:gamma",
        agentId: "research",
        label: "Gamma session",
        kind: "direct" as const,
        hasAutomation: false,
        hasActiveRun: false,
        lastMessagePreview: "Gamma latest summary",
      },
    ],
  ]);

  const h = createHovercard({ sessionKey: "agent:research:alpha", card: null, browser: true });
  h.provider.lookupSidebarRow = (key) => rowsByKey.get(key);

  const makeRow = (key: string, label: string, top: number) => {
    const row = document.createElement("div");
    row.className = "sidebar-recent-session";
    row.dataset.sessionKey = key;
    row.style.cssText = `position:fixed;left:20px;top:${top}px;width:220px;height:32px`;
    const link = document.createElement("a");
    link.className = "sidebar-recent-session__link";
    link.href = `#${key}`;
    link.textContent = label;
    link.addEventListener("click", (event) => event.preventDefault());
    row.append(link);
    h.provider.append(row);
    return { row, link };
  };

  const alpha = { row: h.trigger.parentElement as HTMLDivElement, link: h.trigger };
  alpha.link.addEventListener("click", (event) => event.preventDefault());
  const beta = makeRow("agent:research:beta", "Beta session", 124);
  const gamma = makeRow("agent:research:gamma", "Gamma session", 168);

  let mounts = 0;
  let unmounts = 0;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches(".session-progress-hovercard")) {
          mounts += 1;
        }
      }
      for (const node of record.removedNodes) {
        if (node instanceof Element && node.matches(".session-progress-hovercard")) {
          unmounts += 1;
        }
      }
    }
  });
  observer.observe(document.body, { childList: true });

  await h.mount();
  const portal = () => document.querySelector<HTMLDivElement>(".session-progress-hovercard");
  try {
    // 1. Hovercard sweeps across sibling sidebar triggers reuse one portaled card node and track y position.
    alpha.link.dispatchEvent(
      new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
    );
    await waitForSolid(() => expect(portal()?.textContent).toContain("Alpha session"));
    const firstCard = portal()!;
    const firstTop = firstCard.getBoundingClientRect().top;

    alpha.link.dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        pointerType: "mouse",
        relatedTarget: beta.link,
      }),
    );
    beta.link.dispatchEvent(
      new PointerEvent("pointerover", {
        bubbles: true,
        pointerType: "mouse",
        relatedTarget: alpha.link,
      }),
    );
    await waitForSolid(() => expect(portal()?.textContent).toContain("Beta session"));
    expect(portal()).toBe(firstCard);
    await waitForSolid(() =>
      expect(portal()!.getBoundingClientRect().top).toBeGreaterThan(firstTop),
    );
    const secondTop = portal()!.getBoundingClientRect().top;

    beta.link.dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        pointerType: "mouse",
        relatedTarget: gamma.link,
      }),
    );
    gamma.link.dispatchEvent(
      new PointerEvent("pointerover", {
        bubbles: true,
        pointerType: "mouse",
        relatedTarget: beta.link,
      }),
    );
    await waitForSolid(() => expect(portal()?.textContent).toContain("Gamma session"));
    expect(portal()).toBe(firstCard);
    await waitForSolid(() =>
      expect(portal()!.getBoundingClientRect().top).toBeGreaterThan(secondTop),
    );
    expect({ mounts, unmounts }).toEqual({ mounts: 1, unmounts: 0 });

    // 2. Clicking the active hovered trigger dismisses without reopening while pointer stays on the row.
    gamma.link.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
    );
    gamma.link.click();
    flush();
    await waitForSolid(() => expect(portal()).toBeNull());
    gamma.link.dispatchEvent(
      new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
    );
    gamma.link.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
    );
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 120);
    });
    flush();
    expect(portal()).toBeNull();
    expect(mounts).toBe(1);

    // Leaving the clicked row resets suppression cleanly.
    gamma.link.dispatchEvent(
      new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: null }),
    );
    flush();

    // 3. Keyboard focus opens while keeping focus on the trigger, Escape dismisses, and blur closes.
    beta.link.focus();
    await waitForSolid(() => expect(portal()?.textContent).toContain("Beta session"));
    expect(document.activeElement).toBe(beta.link);

    beta.link.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await waitForSolid(() => expect(portal()).toBeNull());
    expect(document.activeElement).toBe(beta.link);

    alpha.link.focus();
    await waitForSolid(() => expect(portal()?.textContent).toContain("Alpha session"));
    expect(document.activeElement).toBe(alpha.link);

    alpha.link.blur();
    flush();
    await waitForSolid(() => expect(portal()).toBeNull());
  } finally {
    observer.disconnect();
    h.provider.remove();
    await h.provider.updateComplete;
  }
});
