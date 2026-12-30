import type { ProgressCard } from "@openclaw/gateway-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { createHovercard } from "./session-progress-hovercard.test-support.ts";

const key = "agent:research:provider-probe";
const mountedProviders: HTMLElement[] = [];

function fixture(markdown: string) {
  const card: ProgressCard = { sessionKey: key, revision: 1, updatedAt: 1, markdown };
  const h = createHovercard({ sessionKey: key, card, browser: true });
  return {
    ...h,
    async mount() {
      mountedProviders.push(h.provider);
      await h.mount();
    },
    async focus() {
      h.trigger.blur();
      h.trigger.focus();
      expect(document.activeElement).toBe(h.trigger);
      vi.advanceTimersByTime(0);
      await drainTurn();
    },
  };
}

async function drainTurn(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

function portal() {
  return document.querySelector<HTMLDivElement>(".session-progress-hovercard");
}

const expectText = (text: string) =>
  waitForSolid(() => expect(portal()?.textContent).toContain(text));

beforeEach(async () => {
  await userEvent.hover(document.documentElement, { position: { x: 0, y: 0 } });
});

afterEach(async () => {
  for (const provider of mountedProviders.splice(0)) {
    provider.remove();
  }
  await Promise.resolve();
  flush();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("preserves child connections and follows only the current provider through replacement and reconnect", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let connections = 0;
  let disconnections = 0;
  class ConnectionProbe extends HTMLElement {
    connectedCallback() {
      connections += 1;
    }
    disconnectedCallback() {
      disconnections += 1;
    }
  }
  customElements.define("openclaw-progress-provider-connection-probe", ConnectionProbe);
  const h = fixture("Original gateway");
  const replacement = fixture("Replacement gateway");
  const child = document.createElement("openclaw-progress-provider-connection-probe");
  h.provider.append(child);
  await h.mount();
  expect({ connections, disconnections }).toEqual({ connections: 1, disconnections: 0 });
  expect(child.parentElement).toBe(h.provider);
  await h.focus();
  await expectText("Original gateway");
  const originalPortal = portal();
  await drainTurn(500);
  expect(portal()).toBe(originalPortal);
  expect([h.getReads(), h.getPullRequestReads()]).toEqual([1, 1]);
  h.provider.client = replacement.gateway.snapshot.client;
  await drainTurn();
  expect(portal()).toBe(originalPortal);
  await expectText("Original gateway");
  h.provider.context = replacement.provider.context;
  h.provider.gateway = replacement.gateway;
  await drainTurn();
  expect(portal()).toBeNull();
  await h.focus();
  await expectText("Replacement gateway");
  const heldPortal = portal();
  h.select("other");
  await drainTurn();
  expect(portal()).toBe(heldPortal);
  replacement.select("other");
  expect(portal()).toBeNull();
  await h.focus();
  await expectText("Replacement gateway");
  h.provider.remove();
  await drainTurn();
  expect(portal()).toBeNull();
  const reads = replacement.getReads();
  h.trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  await drainTurn();
  expect(portal()).toBeNull();
  expect(replacement.getReads()).toBe(reads);
  document.body.append(h.provider);
  await h.provider.updateComplete;
  flush();
  await h.focus();
  await expectText("Replacement gateway");
});

it("shows late progress for a focused session outside the sidebar list", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const h = createHovercard({ sessionKey: key, browser: true, holdProgress: true });
  h.provider.lookupSidebarRow = null;
  mountedProviders.push(h.provider);
  await h.mount();
  h.trigger.focus();
  await drainTurn();
  expect(portal()).toBeNull();
  await h.releaseProgress();
  await expectText("research progress");
  expect(document.activeElement).toBe(h.trigger);
});

it("opens a person's activity from the portaled session preview", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const h = fixture("Original gateway");
  const navigate = vi.fn();
  Object.assign(h.provider.context!, { navigate });
  h.updateRow({
    createdActor: {
      type: "human",
      id: "alice",
      identity: { type: "profile", id: "alice" },
      label: "Alice",
    },
  });
  await h.mount();
  await h.focus();
  await expectText("Alice");
  const link = portal()!.querySelector<HTMLAnchorElement>("a.person-activity-link")!;
  link.href = "#native-fallback";
  link.click();
  expect(navigate).toHaveBeenCalledWith(
    "activity",
    expect.objectContaining({ pathname: "/activity/alice" }),
  );
  expect(portal()).toBeNull();
});

it("keeps a sidebar press closed through focus and stationary pointer re-entry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const h = fixture("Mouse preview");
  await h.mount();
  const pointer = (type: string) =>
    h.trigger.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse" }));
  pointer("pointerover");
  pointer("pointerdown");
  h.trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  await drainTurn(500);
  expect(portal()).toBeNull();
  h.trigger.click();
  pointer("pointerout");
  pointer("pointerover");
  await drainTurn(500);
  expect(portal()).toBeNull();
  document.body.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
  pointer("pointerover");
  await drainTurn(500);
  await expectText("Mouse preview");
});
