/* @vitest-environment jsdom */

import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { sectionListsItems } from "../lib/section-navigation.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createContext,
  createGatewayHarness,
  createSessionsHarness,
  mountSidebarContext,
} from "../test-helpers/app-sidebar.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";

const inventory = vi.hoisted(() => ({
  read: vi.fn(async (_client: unknown, params: { offset?: number; limit?: number }) => {
    const total = 250;
    const offset = params.offset ?? 0;
    const next = Math.min(total, offset + (params.limit ?? 50));
    return {
      jobs: Array.from({ length: next - offset }, (_, index) => ({
        id: `job-${offset + index}`,
        name: `Automation ${String(offset + index).padStart(3, "0")}`,
        enabled: true,
        updatedAtMs: 0,
      })),
      total,
      offset,
      hasMore: next < total,
      nextOffset: next < total ? next : null,
    };
  }),
}));
vi.mock("../lib/cron/inventory.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/cron/inventory.ts")>()),
  readCronInventory: inventory.read,
}));

afterEach(() => {
  vi.restoreAllMocks();
});

it("lists every automation, past the first page of the inventory", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  gateway.publish({ phase: "connecting" });
  const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
  const { sidebar } = await mountSidebarContext(context);
  Object.assign(sidebar, { navigationView: "automations" });
  await sidebar.updateComplete;
  await waitForSolid(() => expect(sidebar.querySelector(".sidebar-automations")).not.toBeNull());
  expect(sectionListsItems("automations")).toBe(true);
  gateway.publish({ phase: "connected", hello: gatewayHelloForMethods(["cron.list"]) });
  sidebar.connected = true;
  await waitForSolid(() =>
    expect(sidebar.querySelectorAll(".sidebar-automations a[href*='?job=']")).toHaveLength(250),
  );
});

it("scopes automations to the agent resolved by the Gateway", async () => {
  const job = { enabled: true, updatedAtMs: 0 };
  const jobs = [
    { ...job, id: "session", name: "Session owner", effectiveAgentId: "other" },
    { ...job, id: "mine", name: "Own reminder", effectiveAgentId: "main" },
    { ...job, id: "none", name: "Unresolved", effectiveAgentId: null },
    { ...job, id: "legacy", name: "Legacy reminder" },
  ];
  inventory.read.mockResolvedValueOnce({
    jobs,
    total: jobs.length,
    offset: 0,
    hasMore: false,
    nextOffset: null,
  });
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  gateway.publish({ hello: gatewayHelloForMethods(["cron.list"]) });
  const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
  const { sidebar } = await mountSidebarContext(context);
  Object.assign(sidebar, { connected: true, navigationView: "automations" });
  await sidebar.updateComplete;
  await waitForSolid(() => expect(sidebar.textContent).toContain("Own reminder"));
  expect(sidebar.textContent).toContain("Legacy reminder");
  expect(sidebar.textContent).not.toContain("Session owner");
  expect(sidebar.textContent).not.toContain("Unresolved");
});

it("keeps a failed compact inventory reachable and retries its own read", async () => {
  inventory.read.mockRejectedValueOnce(new Error("Compact inventory unavailable"));
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  gateway.publish({ hello: gatewayHelloForMethods(["cron.list"]) });
  const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
  const { sidebar } = await mountSidebarContext(context);
  Object.assign(sidebar, { connected: true, navigationView: "automations" });
  await sidebar.updateComplete;
  await waitForSolid(() => expect(sidebar.textContent).toContain("Compact inventory unavailable"));
  expect(sectionListsItems("automations")).toBe(true);
  const reads = inventory.read.mock.calls.length;
  [...sidebar.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === "Retry")!
    .click();
  await waitForSolid(() =>
    expect(sidebar.querySelectorAll(".sidebar-automations a[href*='?job=']")).toHaveLength(250),
  );
  expect(inventory.read.mock.calls.length).toBeGreaterThan(reads);
  expect(sidebar.textContent).not.toContain("Compact inventory unavailable");
});

it("keeps loaded rows until the Gateway refuses the list", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  gateway.publish({ hello: gatewayHelloForMethods(["cron.list"]) });
  const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
  const { sidebar } = await mountSidebarContext(context);
  Object.assign(sidebar, { connected: true, navigationView: "automations" });
  await sidebar.updateComplete;
  const rows = () => sidebar.querySelectorAll(".sidebar-automations a[href*='?job=']");
  await waitForSolid(() => expect(rows()).toHaveLength(250));

  const reads = inventory.read.mock.calls.length;
  gateway.publish({ phase: "reconnecting" });
  await sidebar.updateComplete;
  await waitForSolid(() => expect(rows()).toHaveLength(250));
  expect(sectionListsItems("automations")).toBe(true);
  expect(inventory.read).toHaveBeenCalledTimes(reads);

  inventory.read.mockRejectedValueOnce(
    new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      message: "Gateway starting",
      retryable: true,
    }),
  );
  gateway.publish({ phase: "connected" });
  await waitForSolid(() => expect(sidebar.textContent).toContain("Gateway starting"));
  expect(rows()).toHaveLength(250);

  inventory.read.mockRejectedValueOnce(
    new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      message: "Storage unavailable",
      details: { code: "unavailable" },
    }),
  );
  gateway.publishEvent("cron", {});
  await waitForSolid(() => expect(sidebar.textContent).toContain("Storage unavailable"));
  expect(rows()).toHaveLength(250);

  const late = Promise.withResolvers<Awaited<ReturnType<typeof inventory.read>>>();
  inventory.read.mockImplementationOnce(() => late.promise);
  const beforeLate = inventory.read.mock.calls.length;
  gateway.publishEvent("cron", {});
  await waitForSolid(() => expect(inventory.read).toHaveBeenCalledTimes(beforeLate + 1));
  inventory.read.mockRejectedValueOnce(
    new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      message: "Cron list visibility changed; refresh the page",
    }),
  );
  gateway.publishEvent("cron", {});
  await waitForSolid(() => expect(sidebar.textContent).toContain("visibility changed"));
  expect(rows()).toHaveLength(0);
  late.resolve(await inventory.read({}, { limit: 250 }));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  gateway.publish({ phase: "reconnecting" });
  await waitForSolid(() => expect(sidebar.textContent).not.toContain("visibility changed"));
  expect(rows()).toHaveLength(0);
});

it("keeps its rows while the tab is hidden and reads again when it returns", async () => {
  let visibility: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const setVisibility = (next: DocumentVisibilityState) => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  gateway.publish({ hello: gatewayHelloForMethods(["cron.list"]) });
  const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
  const { sidebar } = await mountSidebarContext(context);
  Object.assign(sidebar, { connected: true, navigationView: "automations" });
  await sidebar.updateComplete;
  const rows = () => sidebar.querySelectorAll(".sidebar-automations a[href*='?job=']");
  await waitForSolid(() => expect(rows()).toHaveLength(250));

  const abandoned = Promise.withResolvers<never>();
  inventory.read.mockImplementationOnce(() => abandoned.promise);
  const reads = inventory.read.mock.calls.length;
  gateway.publishEvent("cron", {});
  await waitForSolid(() => expect(inventory.read).toHaveBeenCalledTimes(reads + 1));
  setVisibility("hidden");
  abandoned.reject(new DOMException("Cron inventory is no longer presented", "AbortError"));
  gateway.publishEvent("cron", {});
  await waitForSolid(() => expect(rows()).toHaveLength(250));
  expect(inventory.read).toHaveBeenCalledTimes(reads + 1);
  expect(sidebar.textContent).not.toContain("no longer presented");

  setVisibility("visible");
  await waitForSolid(() => expect(inventory.read.mock.calls.length).toBeGreaterThan(reads + 1));
  await waitForSolid(() => expect(rows()).toHaveLength(250));
  expect(sidebar.textContent).not.toContain("no longer presented");
});

it("groups failures under Needs attention, unread results under Unread, and links ended one-shots from History", async () => {
  const pages = inventory.read.getMockImplementation()!;
  const missedDelivery = {
    lastRunStatus: "ok",
    lastDeliveryStatus: "not-delivered",
    lastDeliveryError: "Destination unavailable",
  } as const;
  inventory.read.mockImplementation(async () => ({
    jobs: [
      {
        id: "ok",
        name: "Healthy",
        enabled: true,
        oneShotEnded: true,
        updatedAtMs: 0,
        lastRunStatus: "ok",
        lastDeliveryStatus: "not-delivered",
        deliverySuppressionReason: "silent",
      },
      { id: "missed", name: "Morning report", enabled: true, updatedAtMs: 0, ...missedDelivery },
      {
        id: "error",
        name: "Broken",
        enabled: true,
        updatedAtMs: 0,
        lastRunStatus: "error",
        runningAtMs: 1,
      },
      { id: "stopped", name: "Stopped", enabled: false, updatedAtMs: 0, autoDisabled: true },
      { id: "paused", name: "Resting", enabled: false, updatedAtMs: 0, ...missedDelivery },
      {
        id: "retained",
        name: "Sent once",
        enabled: false,
        updatedAtMs: 2000,
        lastRunAtMs: 2000,
        oneShotEnded: true,
        ...missedDelivery,
      },
      {
        id: "ops-result",
        name: "Flight prices",
        enabled: true,
        updatedAtMs: 0,
        lastRunStatus: "ok",
        lastMeaningfulResult: { outcome: "progress", summary: "Round trip down to $612", atMs: 5 },
      },
      {
        id: "ended",
        name: "Release check",
        enabled: false,
        updatedAtMs: 2000,
        oneShotEnded: true,
        lastRunStatus: "error",
      },
    ],
    total: 8,
    offset: 0,
    hasMore: false,
    nextOffset: null,
  }));
  try {
    const gateway = createGatewayHarness({} as GatewayBrowserClient);
    gateway.publish({ hello: gatewayHelloForMethods(["cron.list"]) });
    const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
    const { sidebar } = await mountSidebarContext(context);
    Object.assign(context, {
      sidebarAttention: { ...context.sidebarAttention, isAutomationResultRead: () => false },
    });
    const onNavigate = vi.fn();
    Object.assign(sidebar, { connected: true, navigationView: "automations", onNavigate });
    await sidebar.updateComplete;
    const group = (label: string) => sidebar.querySelector(`[role='group'][aria-label='${label}']`);
    const groupNames = (label: string) =>
      [...(group(label)?.querySelectorAll(".sidebar-automations__name") ?? [])].map(
        (name) => name.textContent,
      );
    const groupFailureIndicator = (label: string) =>
      group(label)?.querySelector<HTMLAnchorElement>("a.sidebar-session-group-status");
    await waitForSolid(() =>
      expect(groupNames("Needs attention")).toEqual(["Broken", "Morning report", "Stopped"]),
    );
    expect(
      group("Needs attention")?.querySelector("a[href$='?job=missed']")?.textContent,
    ).toContain("Not delivered");
    expect(groupNames("Active")).toEqual(["Healthy"]);
    expect(groupNames("Unread")).toEqual(["Flight prices"]);
    const running = group("Needs attention")?.querySelector(".sidebar-automations__row");
    expect(running?.querySelector(".sidebar-automations__byline")?.textContent).toBe("Running");
    expect(running?.querySelector(".session-run-spinner")).not.toBeNull();
    expect(groupFailureIndicator("Active")).toBeNull();
    group("Paused")!.querySelector("button")!.click();
    await waitForSolid(() => expect(groupNames("Paused")).toEqual(["Resting"]));
    expect(group("Paused")?.textContent).not.toContain("Not delivered");
    groupFailureIndicator("History")!.click();
    expect(onNavigate).toHaveBeenCalledWith("cron", { search: "?job=ended" });
    await waitForSolid(() =>
      expect(
        group("History")?.querySelector(".sidebar-automations__row")?.getAttribute("href"),
      ).toContain("?job=ended"),
    );
    const retained = group("History")?.querySelector("a[href$='?job=retained']");
    expect(retained?.textContent).toContain("Not delivered · Last run");
    expect(retained?.querySelector("[aria-label='Failed']")).toBeNull();
  } finally {
    inventory.read.mockImplementation(pages);
  }
});
