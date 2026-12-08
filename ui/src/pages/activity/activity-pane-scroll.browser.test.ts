import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type { HistoryEntryLifecycle } from "../../app/browser.ts";
import { createAgentIdentityCapability } from "../../lib/agents/identity.ts";
import { createAgentCapability } from "../../lib/agents/index.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import { createGateway } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  activityResponse,
  activityRoster,
  createActivityContext,
  createActivityPage,
} from "./activity-page.test-support.ts";
import { createActivityPaneScroll, type ActivityHistoryChange } from "./activity-pane-scroll.ts";

function viewport(overflow = "auto") {
  const element = document.createElement("div");
  Object.assign(element.style, { height: "200px", overflowY: overflow });
  document.body.append(element);
  onTestFinished(() => element.remove());
  return element;
}

function addRows(element: HTMLElement) {
  const rows = document.createElement("div");
  rows.style.height = "1200px";
  element.append(rows);
}

it("waits for accepted rows in the real remounted Activity panes", async () => {
  await page.viewport(1440, 900);
  const result = activityRoster(
    Array.from({ length: 32 }, (_, index) => ({
      key: "agent:main:release-" + index,
      sessionId: "release-" + index,
      kind: "direct",
      label: "Review release notes " + index,
      updatedAt: Date.now() - index * 60_000,
      hasActiveRun: true,
      status: "running",
      activeRunIds: ["run-" + index],
    })),
  );
  let holdInventory = false;
  const inventoryRead = createDeferredCore<typeof result>();
  const source = createGateway(
    createTestGatewayClient((method, params) =>
      method === "sessions.list"
        ? holdInventory && asOptionalRecord(params)?.includePeople === true
          ? inventoryRead.promise
          : result
        : activityResponse(method, params),
    ),
  );
  const sessions = createTestSessionCapability(source);
  const agents = createAgentCapability(source);
  const context = createActivityContext(source, {
    sessions,
    agents,
    agentIdentity: createAgentIdentityCapability(source),
  });
  const selection = createAgentSelectionCapability(source, agents);
  Object.defineProperty(context, "agentSelection", { value: selection });
  const listeners = new Set<(change: ActivityHistoryChange) => void>();
  let entry = "inventory";
  const historyEntries: HistoryEntryLifecycle = {
    currentKey: () => entry,
    subscribeBeforeNavigation(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const location = { pathname: "/activity", search: "", hash: "" };
  Object.defineProperty(context, "historyEntries", { value: historyEntries });
  const activity = createActivityPage(context, location);
  onTestFinished(() => {
    activity.dispose();
    sessions.dispose();
    selection.dispose();
    agents.dispose();
  });
  const style = document.createElement("style");
  style.textContent =
    ".activity-feed__main, .activity-current-work__rows { height: 200px; flex: none; }";
  activity.container.prepend(style);
  const move = (arrivingKey: "inventory" | "work", kind: ActivityHistoryChange["kind"] = "pop") => {
    for (const listener of listeners) {
      listener({ departingKey: entry, arrivingKey, kind });
    }
    entry = arrivingKey;
    activity.setRouteLocation({ ...location, search: entry === "work" ? "?view=live" : "" });
  };
  Object.defineProperty(context, "navigate", { value: () => move("work", "push") });
  const inventory = () => activity.container.querySelector<HTMLElement>(".activity-feed__main");
  const work = () => activity.container.querySelector<HTMLElement>(".activity-current-work__rows");
  await waitForSolid(() =>
    expect(inventory()?.querySelectorAll("[data-activity-session]")).toHaveLength(32),
  );
  const originalInventory = inventory()!;
  originalInventory.scrollTop = 680;
  expect(originalInventory.scrollTop).toBe(680);
  activity.container.querySelector<HTMLButtonElement>("#activity-mode-tab-live")!.click();
  await waitForSolid(() => {
    expect(work()?.querySelectorAll(".activity-current-work__row")).toHaveLength(32);
    expect(work()?.parentElement?.getAttribute("aria-busy")).toBe("false");
  });
  const originalWork = work()!;
  originalWork.scrollTop = 410;
  expect(originalWork.scrollTop).toBe(410);

  holdInventory = true;
  move("inventory");
  await waitForSolid(() => {
    expect(inventory()).toBeInstanceOf(HTMLElement);
    expect(inventory()).not.toBe(originalInventory);
    expect(inventory()?.querySelector("[data-activity-session]")).toBeNull();
    expect(inventory()?.scrollTop).toBe(0);
  });
  inventoryRead.resolve(result);
  await waitForSolid(() => {
    expect(inventory()?.querySelectorAll("[data-activity-session]")).toHaveLength(32);
    expect(inventory()?.scrollTop).toBe(680);
  });
  move("work");
  await waitForSolid(() => {
    expect(work()).not.toBe(originalWork);
    expect(work()?.querySelectorAll(".activity-current-work__row")).toHaveLength(32);
    expect(work()?.scrollTop).toBe(410);
  });
});

it("does not restore a desktop snapshot into a non-scrolling compact pane", async () => {
  const history = createActivityPaneScroll();
  onTestFinished(history.dispose);
  const frame = () => new Promise(requestAnimationFrame);
  const sessions = viewport();
  addRows(sessions);
  history.present("sessions", sessions, () => true);
  sessions.scrollTop = 560;
  history.beforeNavigation({ departingKey: "inventory", arrivingKey: "work", kind: "push" });
  history.present("live", viewport(), () => true);
  history.beforeNavigation({ departingKey: "work", arrivingKey: "inventory", kind: "pop" });

  const compact = viewport("visible");
  addRows(compact);
  history.present("sessions", compact, () => true);
  await frame();
  expect(compact.scrollTop).toBe(0);
  const desktop = viewport();
  addRows(desktop);
  history.present("sessions", desktop, () => true);
  await frame();
  expect(desktop.scrollTop).toBe(0);
});
