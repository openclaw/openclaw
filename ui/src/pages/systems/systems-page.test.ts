/* @vitest-environment jsdom */
import type {
  EnvironmentSummary,
  SessionPlacement,
  SystemInfoResult,
} from "@openclaw/gateway-protocol";
import { createRouter, definePage } from "@openclaw/uirouter";
import { createComponent, createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { DesktopClient } from "../../components/desktop/desktop-client.ts";
import { createConnectionHandle } from "../../components/desktop/desktop-panel.test-support.ts";
import { DESKTOP_PANEL_TOGGLE_EVENT } from "../../components/panel-toggle-contract.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { setupSidebarTest } from "../../test-helpers/app-sidebar-setup.ts";
import {
  createContext,
  createGatewayHarness,
  createSessions,
} from "../../test-helpers/app-sidebar.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { cleanupSolid as cleanup, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { renderSidebar, renderSolid } from "./systems-route-view.tsx";
import { createSystems, type Systems, type SystemsRouteData } from "./systems-state.ts";
import { metricSeries } from "./systems-telemetry.ts";
import "./systems-sidebar.tsx";
import { systemInfo as baseSystemInfo } from "./systems.test-support.ts";

setupSidebarTest();
const runtimeConfigs: ReturnType<typeof createRuntimeConfigCapability>[] = [];
afterEach(() => {
  cleanup();
  for (const config of runtimeConfigs.splice(0)) {
    config.dispose();
  }
  vi.restoreAllMocks();
});

function environment(
  id: string,
  type: EnvironmentSummary["type"],
  label: string,
  fields: Partial<EnvironmentSummary> = {},
): EnvironmentSummary {
  return { id, type, label, status: "available", ...fields };
}
const host = environment("gateway", "local", "Gateway");
const worker = environment("worker-one", "worker", "Cloud worker", { desktop: true });
const offline = environment("node:offline", "node", "Offline laptop", { status: "unavailable" });
const desktopSetupHost: EnvironmentSummary = { ...host, desktopSetup: { state: "ready" } };
const systemInfo: SystemInfoResult = {
  ...baseSystemInfo,
  loadAverage: [0.5, 0.4, 0.3],
};

function harness(
  inventory: () => Promise<EnvironmentSummary[]> = async () => [host, worker, offline],
  nodes: () => NodeListNode[] = () => [{ nodeId: "offline", connected: false, paired: true }],
  extraHandlers: Record<string, () => unknown> = {},
) {
  const handlers: Record<string, () => unknown> = {
    "environments.list": async () => ({ environments: await inventory() }),
    "system.info": () => systemInfo,
    "node.list": () => ({ nodes: nodes() }),
    "systems.history": () => ({
      sampledAtMs: Date.now(),
      intervalMs: 60_000,
      gateway: [],
      nodes: [],
    }),
    "desktop.observe": () => ({
      transport: "rfb",
      wsPath: "/desktop/proof",
      expiresAtMs: Date.now() + 60000,
      control: false,
    }),
    ...extraHandlers,
  };
  const request = vi.fn(
    async (method: string, _params?: unknown, _options?: { signal?: AbortSignal }) => {
      if (!Object.hasOwn(handlers, method)) {
        throw new Error("Unexpected request: " + method);
      }
      return handlers[method]!();
    },
  );
  const gateway = createGatewayHarness({ request } as unknown as GatewayBrowserClient);
  gateway.publish({
    hello: gatewayHelloForMethods(
      [
        "environments.list",
        "node.list",
        "system.info",
        "systems.history",
        "desktop.observe",
        "config.get",
        "config.patch",
        ...Object.keys(extraHandlers),
      ],
      ["operator.admin"],
    ),
  });
  const context = createContext(gateway.gateway, createSessions("main", []));
  const runtimeConfig = createRuntimeConfigCapability(gateway.gateway);
  runtimeConfigs.push(runtimeConfig);
  Object.assign(context, {
    basePath: "",
    navigate: vi.fn(),
    runtimeConfig,
    router: createRouter({
      routes: [
        definePage({ id: "systems", path: "/systems", component: () => ({}) }),
        definePage({ id: "debug", path: "/debug", component: () => ({}) }),
      ],
    }),
  });
  const controller = createSystems(context);
  return { controller, gateway, context, request };
}

function text(root: ParentNode, selector: string) {
  return root.querySelector(selector)?.textContent;
}
function waitForContent(root: ParentNode, selector: string, expected: string) {
  return waitForSolid(() => expect(text(root, selector)).toContain(expected));
}
function desktopConfig(enabled: boolean) {
  return { config: { desktop: { host: { enabled } } }, hash: String(enabled), valid: true };
}
function reading(root: ParentNode, metric: string) {
  return text(root, `.systems-chart-row[data-metric="${metric}"] .systems-chart-row__value strong`);
}
function sidebarButton(sidebar: ParentNode, name: string) {
  return [...sidebar.querySelectorAll<HTMLButtonElement>(".systems-machine")].find(
    (button) => button.querySelector(".systems-machine__name")?.textContent === name,
  );
}
function calls(request: ReturnType<typeof harness>["request"], method: string) {
  return request.mock.calls.filter(([name]) => name === method);
}
function openDesktop(environmentId: string) {
  window.dispatchEvent(
    new CustomEvent(DESKTOP_PANEL_TOGGLE_EVENT, { detail: { open: true, environmentId } }),
  );
}
function routeView(
  data: () => SystemsRouteData | undefined,
  presented = () => true,
  pending = () => false,
) {
  return createComponent(renderSolid, {
    get data() {
      return data();
    },
    get presented() {
      return presented();
    },
    get loaderPending() {
      return pending();
    },
  });
}

async function mount(controller: Systems, presented = () => true) {
  const sidebar = renderSidebar({ controller })!;
  const data = { controller };
  const mounted = mountSolid(() => [routeView(() => data, presented), sidebar]);
  await waitForSolid(() => expect(controller.state.inventory).not.toBeNull());
  await sidebar.updateComplete;
  const page = mounted.container.querySelector<HTMLElement>("openclaw-systems-page")!;
  return { page, sidebar, unmount: mounted.unmount };
}

const GIB = 1024 ** 3;

function nodeStats(
  fields: Partial<NonNullable<NodeListNode["hostStats"]>> = {},
): NonNullable<NodeListNode["hostStats"]> {
  return {
    cpuCount: 8,
    loadAverage: [2, 1, 1],
    memoryTotalBytes: 16 * GIB,
    memoryFreeBytes: 8 * GIB,
    diskTotalBytes: 1024 ** 4,
    diskAvailableBytes: 256 * GIB,
    updatedAtMs: Date.now(),
    ...fields,
  };
}

describe("Systems workspace", () => {
  it("ignores a clipboard write that settles after the selected machine disappears", async () => {
    let inventory = [host, offline];
    const { controller } = harness(
      async () => inventory,
      () => [],
    );
    const { page } = await mount(controller);
    await waitForSolid(() => expect(controller.loading()).toBe(false));
    controller.select(offline.id);
    await waitForContent(page, "h1", "Offline laptop");
    const pending = Promise.withResolvers<void>();
    const writeText = vi.fn(() => pending.promise);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      page.querySelector<HTMLButtonElement>(".systems-copy")!.click();
      expect(writeText).toHaveBeenCalledOnce();
      inventory = [host];
      await controller.refresh("manual");
      await waitForSolid(() => expect(page.querySelector(".systems-copy")).toBeNull());
      pending.resolve();
      await pending.promise;
      await waitForSolid(() => expect(page.textContent).not.toContain("Couldn’t copy"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a blocked identifier copy and clears the warning after a successful retry", async () => {
    const { controller } = harness();
    const { page } = await mount(controller);
    await waitForSolid(() => expect(controller.loading()).toBe(false));
    controller.select(offline.id);
    await waitForContent(page, "h1", "Offline laptop");
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("blocked"))
      .mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const button = page.querySelector<HTMLButtonElement>(".systems-copy")!;
      button.click();
      await waitForSolid(() => expect(page.textContent).toContain("Couldn’t copy"));
      button.click();
      await waitForSolid(() => expect(page.textContent).not.toContain("Couldn’t copy"));
      expect(writeText.mock.calls).toEqual([["offline"], ["offline"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { includeGateway: false, expected: "—", online: 1 },
    { includeGateway: true, expected: "≥4", online: 2 },
  ])(
    "reports only known cores for $online online machines without full telemetry",
    async ({ includeGateway, expected, online }) => {
      const laptop = environment("node:laptop", "node", "Laptop");
      const { controller } = harness(
        async () => (includeGateway ? [host, laptop] : [laptop]),
        () => [{ nodeId: "laptop", connected: true, paired: true }],
      );
      const { page, sidebar } = await mount(controller);
      const row = sidebar.querySelector<HTMLButtonElement>(".systems-machine--overview")!;
      await waitForSolid(() => {
        expect(text(row, ".systems-machine__meta")).toBe(`${online} online · ${expected} cores`);
        expect(page.querySelectorAll(".systems-band__stats dd")[1]?.textContent).toBe(expected);
      });
    },
  );

  it("opens on the command center with fleet totals, machine cards and offline devices", async () => {
    const laptop = environment("node:laptop", "node", "Laptop");
    const { controller } = harness(
      async () => [host, laptop, offline],
      () => [
        {
          nodeId: "laptop",
          connected: true,
          paired: true,
          hostStats: nodeStats({ cpuModel: "Apple M5 Max" }),
        },
        { nodeId: "offline", connected: false, paired: true },
      ],
    );
    const { page, sidebar } = await mount(controller);
    expect(controller.state.selectedId).toBe("overview");
    expect(text(page, "h1")).toBe("Command center");
    const cardNames = () =>
      [...page.querySelectorAll(".systems-card__head strong")].map((name) => name.textContent);
    await waitForSolid(() => expect(cardNames()).toEqual(["Test Gateway", "Laptop"]));
    const laptopCard = page.querySelectorAll<HTMLButtonElement>(".systems-card")[1]!;
    await waitForSolid(() => expect(text(laptopCard, ".systems-card__chip")).toBe("Apple M5 Max"));
    expect(text(laptopCard, ".systems-card__percent")).toBe("25%");
    expect(text(laptopCard, ".systems-card__busy")).toContain("load 2.00");
    const band = [...page.querySelectorAll(".systems-band__stats dd")].map(
      (value) => value.textContent,
    );
    expect(band[0]).toBe("2of 3");
    expect(band[1]).toBe(String(systemInfo.cpuCount + 8));
    expect(text(page, ".systems-offline-list")).toContain("Offline laptop");
    expect(page.querySelector(".systems-card--add")).toBeNull();
    const overviewRow = sidebar.querySelector<HTMLButtonElement>(".systems-machine--overview")!;
    expect(overviewRow.getAttribute("aria-pressed")).toBe("true");
    expect(text(overviewRow, ".systems-machine__meta")).toBe("2 online · 12 cores");
    expect(text(sidebarButton(sidebar, "Laptop")!, ".systems-machine__busy")).toBe("25%");

    laptopCard.click();
    await waitForContent(page, "h1", "Laptop");
    expect(controller.state.selectedId).toBe(laptop.id);
    await waitForSolid(() => expect(reading(page, "load")).toBe("2.00"));
    expect(text(page, ".systems-chips")).toContain("Apple M5 Max");
    overviewRow.click();
    await waitForContent(page, "h1", "Command center");
  });

  it("shows SSH machines on demand without counting them as online or paired", async () => {
    const { controller } = harness(
      async () => [host, environment("node:ssh:Cedar", "node", "Cedar")],
      () => [],
    );
    const { page, sidebar } = await mount(controller);
    await waitForContent(page, ".systems-fleet", "Cedar");
    expect(text(page, ".systems-band__stats dd")).toBe("1of 2");
    expect(page.querySelectorAll(".systems-band__stats dd")[1]?.textContent).toBe("4");
    sidebarButton(sidebar, "Cedar")!.click();
    await waitForContent(page, "h1", "Cedar");
    expect(page.textContent).toContain("Connects when a command runs");
    expect(page.textContent).not.toContain("Paired device");
  });

  it("invites a second machine while only the Gateway is online", async () => {
    const { controller } = harness(
      async () => [host],
      () => [],
    );
    const { page } = await mount(controller);
    await waitForSolid(() => expect(page.querySelectorAll(".systems-card")).toHaveLength(2));
    expect(text(page, ".systems-card--add")).toContain("Add a machine");
    expect(page.querySelector(".systems-offline-list")).toBeNull();
  });

  it.each(["system.info", "node.list"])(
    "shows the device inventory while %s is pending",
    async (method) => {
      const telemetry = createDeferred<unknown>();
      const { controller, request } = harness();
      const respond = request.getMockImplementation()!;
      request.mockImplementation((called, params, options) => {
        if (called === method) {
          return telemetry.promise;
        }
        return respond(called, params, options);
      });
      const { page, sidebar } = await mount(controller);
      expect(sidebar.textContent).toContain("Cloud worker");
      const selectedId = method === "system.info" ? host.id : offline.id;
      controller.select(selectedId);
      await waitForContent(page, "h1", method === "system.info" ? "Gateway" : "Offline laptop");
      controller.select(worker.id);
      await waitForContent(page, "h1", "Cloud worker");
      const healthyMethod = method === "system.info" ? "node.list" : "system.info";
      controller.select(healthyMethod === "system.info" ? host.id : offline.id);
      const reads = calls(request, healthyMethod).length;
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_000);
      await controller.refreshTelemetry();
      expect(calls(request, healthyMethod)).toHaveLength(reads + 1);
      controller.select(selectedId);
      telemetry.reject(new Error("Telemetry unavailable"));
      await waitForContent(page, ".systems-callout", "Telemetry unavailable");
      request.mockImplementation(respond);
      await controller.refreshTelemetry();
      await waitForSolid(() => expect(page.querySelector(".systems-callout")).toBeNull());
    },
  );

  it.each([
    [[], "You need admin access to view a desktop."],
    [["operator.admin"], "The Gateway isn’t offering desktop access to this device."],
  ])("distinguishes desktop permissions from unavailable service %#", async (scopes, hint) => {
    const { controller, gateway } = harness(async () => [{ ...host, desktop: true }]);
    controller.select(host.id);
    const { page } = await mount(controller);
    gateway.publish({
      hello: gatewayHelloForMethods(["environments.list", "node.list", "system.info"], scopes),
    });
    await waitForContent(page, ".systems-screen", hint);
  });

  it("retains inventory while a failed refresh is retried through its visible error", async () => {
    let read: () => Promise<EnvironmentSummary[]> = async () => [host, worker];
    const { controller } = harness(() => read());
    const { page, sidebar } = await mount(controller);
    const original = controller.state.inventory;
    const pending = createDeferred<EnvironmentSummary[]>();
    read = () => pending.promise;
    const refresh = controller.refresh("manual");
    await waitForSolid(() =>
      expect(sidebar.querySelector<HTMLButtonElement>(".systems-filter__refresh")?.disabled).toBe(
        true,
      ),
    );
    expect(controller.state.inventory).toBe(original);
    pending.reject(new Error("Inventory unavailable"));
    await refresh;
    await waitForContent(page, '[role="alert"]', "Inventory unavailable");
    expect(controller.state.inventory).toBe(original);
    expect(sidebar.querySelectorAll(".systems-machine")).toHaveLength(3);
    read = async () => [host, worker, offline];
    page.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    await waitForSolid(() => expect(sidebar.querySelectorAll(".systems-machine")).toHaveLength(4));
    expect(page.querySelector('[role="alert"]')).toBeNull();
    expect(controller.state.selectedId).toBe("overview");
  });

  it("defers hidden initial and event reads, preserving inventory until visible recovery", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const gatewayHost = { ...host, desktop: false };
    let environments = [gatewayHost, worker, offline];
    const { controller, gateway, request } = harness(async () => environments);
    const data = { controller };
    mountSolid(() => routeView(() => data));
    flush();
    await vi.advanceTimersByTimeAsync(0);
    const statusReads = () => calls(request, "system.info");
    expect(statusReads()).toHaveLength(0);
    expect(controller.state.inventory).toBeNull();

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusReads()).toHaveLength(1);
    const inventory = controller.state.inventory;
    expect(inventory?.gatewaySystemInfo?.machineName).toBe(systemInfo.machineName);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    environments = [gatewayHost, { ...worker, id: "worker-after-hidden", desktop: false }];
    gateway.publishEvent("presence", {});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(statusReads()).toHaveLength(1);
    expect(controller.state.inventory).toBe(inventory);
    expect(calls(request, "environments.list")).toHaveLength(1);

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusReads()).toHaveLength(2);
    expect(controller.state.rows.map((row) => row.environment)).toMatchObject([
      { id: "gateway" },
      { id: "worker-after-hidden", desktop: false },
    ]);
    expect(controller.needsInventoryRefresh()).toBe(false);
  });

  it("keeps desktop setup active through route refreshes and renders rejected writes", async () => {
    const pending = createDeferred<boolean>();
    const { controller, context } = harness(async () => [desktopSetupHost]);
    vi.spyOn(context.runtimeConfig, "ensureLoaded").mockResolvedValue();
    const patch = vi.spyOn(context.runtimeConfig, "patch").mockReturnValue(pending.promise);
    const [route, setRoute] = createSignal({
      data: { controller },
      loaderPending: false,
      presented: true,
    });
    const mounted = mountSolid(() =>
      routeView(
        () => route().data,
        () => route().presented,
        () => route().loaderPending,
      ),
    );
    await waitForSolid(() => expect(controller.state.inventory).not.toBeNull());
    controller.select(host.id);
    const setupButton = () =>
      mounted.container.querySelector<HTMLButtonElement>(".systems-screen__setup button");
    await waitForSolid(() => expect(setupButton()).not.toBeNull());
    const enable = setupButton()!;
    enable.click();
    await waitForSolid(() => expect(patch).toHaveBeenCalledOnce());
    setRoute({ data: { controller }, loaderPending: true, presented: true });
    flush();
    expect(setupButton()).toBe(enable);
    expect(enable.disabled).toBe(true);
    expect(enable.textContent).toContain("Enabling");
    pending.reject(new Error("Desktop configuration could not be saved"));
    await waitForContent(
      mounted.container,
      '[role="alert"]',
      "Desktop configuration could not be saved",
    );
    expect(enable.disabled).toBe(false);
  });

  it("updates desktop setup when only the configuration owner publishes", async () => {
    const { controller, context } = harness(async () => [desktopSetupHost]);
    controller.select(host.id);
    const { page } = await mount(controller);
    await waitForContent(
      page,
      ".systems-screen__setup button",
      "Enable desktop access in OpenClaw",
    );
    const request = vi.spyOn(context.gateway.snapshot.client!, "request");
    for (const enabled of [true, false]) {
      request.mockResolvedValueOnce(desktopConfig(enabled));
      await context.runtimeConfig.refresh();
      if (enabled) {
        await waitForSolid(() =>
          expect(text(page, ".systems-screen__setup strong")).toBe("Desktop access is enabled"),
        );
        expect(page.querySelector(".systems-screen__setup button")).toBeNull();
      } else {
        await waitForContent(
          page,
          ".systems-screen__setup button",
          "Enable desktop access in OpenClaw",
        );
      }
    }
  });

  it.each(["selection", "authority", "route"])(
    "cancels pending desktop enablement when %s changes",
    async (change) => {
      const loaded = createDeferred();
      const { controller, context, gateway } = harness(async () => [
        desktopSetupHost,
        { ...worker, desktop: false },
      ]);
      vi.spyOn(context.runtimeConfig, "ensureLoaded").mockReturnValue(loaded.promise);
      const patch = vi.spyOn(context.runtimeConfig, "patch");
      const [presented, setPresented] = createSignal(true);
      controller.select(host.id);
      const { page } = await mount(controller, presented);
      await waitForSolid(() =>
        expect(page.querySelector(".systems-screen__setup button")).not.toBeNull(),
      );
      page.querySelector<HTMLButtonElement>(".systems-screen__setup button")!.click();
      await waitForSolid(() => expect(controller.desktopSetupBusy()).toBe(true));
      if (change === "selection") {
        controller.select(worker.id);
      } else if (change === "authority") {
        gateway.publish({
          hello: gatewayHelloForMethods(
            ["environments.list", "node.list", "system.info", "config.get", "config.patch"],
            ["operator.read"],
          ),
        });
      } else {
        const navigation = context.router.navigate("debug", context);
        setPresented(false);
        await navigation;
        await waitForSolid(() => expect(controller.desktopSetupBusy()).toBe(false));
      }
      loaded.resolve();
      await loaded.promise;
      await waitForSolid(() => expect(controller.desktopSetupBusy()).toBe(false));
      expect(patch).not.toHaveBeenCalled();
      if (change === "route") {
        setPresented(true);
        await waitForContent(
          page,
          ".systems-screen__setup button",
          "Enable desktop access in OpenClaw",
        );
      }
    },
  );

  it("groups and filters the machine inventory without replacing the selected machine", async () => {
    const warnings = vi.spyOn(console, "warn");
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const environments: EnvironmentSummary[] = [
      host,
      { ...offline, id: "node:delta", label: "Delta laptop" },
      { ...offline, label: "Zulu laptop", status: "available" },
      { ...offline, id: "node:alpha", label: "Álpha" },
      { ...offline, id: "node:beta", label: "Be\u0301ta", status: "available" },
      ...(
        [
          [worker.id, worker.label, "available"],
          ["worker-starting", "Preparing worker", "starting"],
          ["worker-offline", "Retained worker", "unavailable"],
        ] as const
      ).map(([id, label, status]) =>
        Object.assign({}, worker, { id, label, status, desktop: false }),
      ),
    ];
    const { controller, request } = harness(async () => environments);
    const initial = await mount(controller);
    const { page } = initial;
    let { sidebar } = initial;
    const names = (selector = ".systems-machine__name") =>
      [...sidebar.querySelectorAll(selector)].map((entry) => entry.textContent?.trim());
    const group = (name: string) => names(`[data-group="${name}"] .systems-machine__name`);
    const choose = async (value: string) => {
      const menu = sidebar.querySelector(".systems-filter-menu");
      const trigger = menu?.querySelector<HTMLButtonElement>(".oc-menu-trigger");
      trigger!.click();
      await waitForSolid(() => expect(trigger!.getAttribute("aria-expanded")).toBe("true"));
      vi.advanceTimersToNextFrame();
      const item = menu?.querySelector<HTMLButtonElement>(`.oc-menu-item[data-value="${value}"]`);
      item!.click();
      vi.advanceTimersToNextFrame();
      await sidebar.updateComplete;
      flush();
      expect(menu?.querySelector(`[data-value="${value}"]`)?.getAttribute("aria-checked")).toBe(
        "true",
      );
    };
    const search = async (value: string) => {
      const input = sidebar.querySelector<HTMLInputElement>('input[type="search"]')!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sidebar.updateComplete;
    };

    expect(group("machines")).toEqual(["Test Gateway", "Be\u0301ta", "Zulu laptop"]);
    expect(group("workers")).toEqual(["Cloud worker", "Preparing worker", "Retained worker"]);
    expect(group("offline")).toEqual(["Álpha", "Delta laptop"]);
    expect(sidebar.querySelector<HTMLDetailsElement>('[data-group="offline"]')?.open).toBe(false);
    sidebarButton(sidebar, "Zulu laptop")!.click();
    flush();

    await choose("sort:name");
    expect(group("machines")).toEqual([
      "Álpha",
      "Be\u0301ta",
      "Delta laptop",
      "Test Gateway",
      "Zulu laptop",
    ]);
    expect(sidebar.querySelector('[data-group="offline"]')).toBeNull();
    expect(group("workers")).toEqual(["Cloud worker", "Preparing worker", "Retained worker"]);
    await choose("sort:offline-first");
    expect(names()).toEqual([
      "Command center",
      "Álpha",
      "Delta laptop",
      "Test Gateway",
      "Be\u0301ta",
      "Zulu laptop",
      "Retained worker",
      "Cloud worker",
      "Preparing worker",
    ]);
    expect(sidebar.querySelector<HTMLDetailsElement>('[data-group="offline"]')?.open).toBe(true);
    await choose("status:offline");
    expect(names()).toEqual(["Command center", "Álpha", "Delta laptop", "Retained worker"]);
    expect(sidebar.querySelector<HTMLDetailsElement>('[data-group="offline"]')?.open).toBe(true);
    expect(text(page, "h1")).toBe("Zulu laptop");

    await choose("status:online");
    expect(names()).toEqual([
      "Command center",
      "Test Gateway",
      "Be\u0301ta",
      "Zulu laptop",
      "Cloud worker",
    ]);
    await search("  A\u0301LPHA  ");
    expect(names()).toEqual(["Command center"]);
    expect(text(sidebar, ".systems-sidebar__empty")).toBe("No devices match your search.");
    await choose("status:all");
    expect(names()).toEqual(["Command center", "Álpha"]);
    await choose("status:offline");
    expect(names()).toEqual(["Command center", "Álpha"]);
    expect(controller.state.selectedId).toBe(offline.id);
    expect(calls(request, "environments.list")).toHaveLength(1);

    initial.unmount();
    ({ sidebar } = await mount(controller));
    await waitForSolid(() => expect(controller.loading()).toBe(false));
    await sidebar.updateComplete;
    expect(names()).toEqual(["Command center", "Álpha"]);
    await search("BÉTA");
    expect(names()).toEqual(["Command center"]);
    await choose("status:all");
    expect(group("machines")).toEqual(["Be\u0301ta"]);
    expect(controller.state.inventory?.environments).toEqual(environments);
    expect(
      warnings.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("[NO_OWNER_EFFECT]")),
    ).toEqual([]);
  });

  it("folds device-folder workspaces into one row under their machine", async () => {
    const laptop = environment("node:laptop", "node", "Laptop");
    const folder = (id: string) =>
      environment(id, "worker", "Folder", {
        worker: {
          providerId: "device",
          profileId: "device:laptop",
          state: "attached",
          ageMs: 1,
          attachedSessionIds: [],
          tunnelStatus: "stopped",
        },
      });
    const { controller } = harness(
      async () => [host, laptop, folder("worker:a"), folder("worker:b")],
      () => [{ nodeId: "laptop", connected: true, paired: true, hostStats: nodeStats() }],
    );
    const { sidebar } = await mount(controller);
    await waitForSolid(() =>
      expect(text(sidebar, '[data-group="workspaces"]')).toContain("2 folders on Laptop"),
    );
    expect(sidebar.querySelector('[data-group="workers"]')).toBeNull();
    sidebar.querySelector<HTMLButtonElement>('[data-group="workspaces"] button')!.click();
    expect(controller.state.selectedId).toBe(laptop.id);
  });

  it("adds fresh Gateway readings and keeps the last reading through a failed poll", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { controller, request } = harness();
    controller.select(host.id);
    const { page } = await mount(controller);
    await waitForSolid(() => expect(reading(page, "load")).toBe("0.50"));
    clock.mockReturnValue(now + 15_000);
    request.mockResolvedValueOnce({ ...systemInfo, loadAverage: [2, 1, 0.5] });
    await controller.refreshTelemetry();
    await waitForSolid(() => expect(reading(page, "load")).toBe("2.00"));
    expect(controller.telemetryHistory(host.id)).toHaveLength(2);
    clock.mockReturnValue(now + 30_000);
    request.mockRejectedValueOnce(new Error("Telemetry unavailable"));
    await controller.refreshTelemetry();
    flush();
    expect(controller.telemetryHistory(host.id)).toHaveLength(2);
    expect(reading(page, "load")).toBe("2.00");
    expect(text(page, ".systems-callout > summary")).toBe(
      "Couldn’t refresh some device information. Select Refresh devices in the sidebar when available.",
    );
  });

  it("graphs live node reports without refetching and leaves gaps for missing metrics", async () => {
    let node: EnvironmentSummary = { ...offline, status: "available" };
    let stats = nodeStats({ updatedAtMs: Date.now() - 60_000 });
    const { controller, gateway, request } = harness(
      async () => [host, node],
      () => [{ nodeId: "offline", connected: true, paired: true, hostStats: stats }],
    );
    const connect = vi.spyOn(DesktopClient.prototype, "connect");
    controller.select(node.id);
    const { page } = await mount(controller);
    await waitForSolid(() => expect(reading(page, "load")).toBe("2.00"));
    expect(reading(page, "memory")).toBe("8.0 GB");
    expect(reading(page, "disk")).toBe("256 GB");
    expect(page.querySelector('.systems-chart-row[data-metric="network"]')).toBeNull();

    const initialCalls = request.mock.calls.length;
    gateway.publishEvent("node.hostStats", { nodeId: "unrelated-node", hostStats: stats });
    stats = nodeStats({
      loadAverage: [4, 2, 1],
      networkRxBytes: 1_000,
      networkTxBytes: 1_000,
      updatedAtMs: stats.updatedAtMs + 60_000,
    });
    gateway.publishEvent("node.hostStats", { nodeId: "offline", hostStats: stats });
    await waitForSolid(() => expect(reading(page, "load")).toBe("4.00"));
    expect(request.mock.calls).toHaveLength(initialCalls);
    expect(controller.telemetryHistory(node.id)).toHaveLength(2);

    stats = nodeStats({
      loadAverage: undefined,
      networkRxBytes: 61_000,
      networkTxBytes: 61_000,
      updatedAtMs: stats.updatedAtMs + 60_000,
    });
    gateway.publishEvent("node.hostStats", { nodeId: "offline", hostStats: stats });
    await waitForSolid(() => expect(reading(page, "network")).toBe("2.0 KB/s"));
    // The newest report has no load: unknown now, while the line keeps the older readings.
    expect(reading(page, "load")).toBe("—");
    expect(
      metricSeries(controller.telemetryHistory(node.id), "load", 0).map((point) => point.value),
    ).toEqual([2, 4, null]);

    node = { ...node, status: "unavailable" };
    await controller.refresh();
    flush();
    await waitForContent(page, ".systems-screen", "Its last reported information is shown.");
    expect(reading(page, "load")).toBe("—");
    expect(connect).not.toHaveBeenCalled();
  });

  it("seeds charts from Gateway history and widens the window only when needed", async () => {
    const now = Date.now();
    const sample = (minutesAgo: number, load: number) => ({
      atMs: now - minutesAgo * 60_000,
      loadAverage: [load, load, load] as [number, number, number],
      memoryTotalBytes: 8_192,
      memoryFreeBytes: 4_096,
    });
    const { controller, request } = harness(undefined, undefined, {
      "systems.history": () => ({
        sampledAtMs: now,
        intervalMs: 60_000,
        gateway: [sample(3, 1), sample(2, 3), sample(1, 2)],
        nodes: [{ nodeId: "offline", samples: [sample(2, 1)] }],
      }),
    });
    await mount(controller);
    await waitForSolid(() => expect(controller.telemetryHistory(host.id).length).toBe(4));
    expect(calls(request, "systems.history")).toEqual([
      ["systems.history", { windowMs: 60 * 60_000 }, expect.anything()],
    ]);
    expect(controller.telemetryHistory(offline.id)).toHaveLength(1);
    controller.setRange("15m");
    controller.setRange("1h");
    expect(calls(request, "systems.history")).toHaveLength(1);
    controller.setRange("6h");
    await waitForSolid(() => expect(calls(request, "systems.history")).toHaveLength(2));
    expect(calls(request, "systems.history")[1]?.[1]).toEqual({ windowMs: 6 * 60 * 60_000 });
    expect(controller.telemetryHistory(host.id)).toHaveLength(4);
    // Polls keep Gateway-held series (such as Gateway network counters) moving.
    await controller.refreshTelemetry();
    expect(calls(request, "systems.history")[2]?.[1]).toEqual({
      windowMs: 6 * 60 * 60_000,
      sinceMs: now,
    });
  });

  it("shows a failed history read and retries it", async () => {
    let fail = true;
    const { controller } = harness(undefined, undefined, {
      "systems.history": () => {
        if (fail) {
          throw new Error("history offline");
        }
        return { sampledAtMs: Date.now(), intervalMs: 60_000, gateway: [], nodes: [] };
      },
    });
    const { page } = await mount(controller);
    await waitForContent(page, ".systems-history-error", "history offline");
    fail = false;
    page.querySelector<HTMLButtonElement>(".systems-history-error button")!.click();
    await waitForSolid(() => expect(controller.state.historyError).toBeNull());
    flush();
    expect(page.querySelector(".systems-history-error")).toBeNull();
  });

  it("re-reads worker lifecycle when a session placement changes", async () => {
    const cloud = (state: "attached" | "destroying" | "destroyed") =>
      environment("worker:cloud", "worker", "Cloud worker", {
        worker: {
          providerId: "crabbox",
          state,
          ageMs: 1,
          attachedSessionIds: [],
          tunnelStatus: "stopped",
        },
      });
    let environments = [host, cloud("attached")];
    const { controller, gateway, request } = harness(async () => environments);
    const { sidebar, unmount } = await mount(controller);
    expect(sidebar.textContent).toContain("Cloud worker");
    const reads = () => calls(request, "environments.list").length;
    const initialReads = reads();
    const place = (placement: SessionPlacement | null, reason = "placement") =>
      gateway.publishEvent("sessions.changed", {
        sessionKey: "agent:main:cloud",
        reason,
        placement,
      });

    place(null, "activity-summary");
    gateway.publishEvent("sessions.changed", { sessionKey: "agent:main:cloud", reason: "send" });
    expect(reads()).toBe(initialReads);

    const active = createActiveSessionPlacement({ environmentId: "worker:cloud" });
    place(active, "dispatch");
    await waitForSolid(() => expect(reads()).toBe(initialReads + 1));
    place({ ...active, updatedAtMs: 2 }, "activity-summary");
    await waitForSolid(() => expect(controller.loading()).toBe(false));
    expect(reads()).toBe(initialReads + 1);

    environments = [host, { ...cloud("destroying"), status: "stopping" }];
    const { generation, createdAtMs, environmentId } = active;
    const reclaimed = {
      generation,
      createdAtMs,
      environmentId,
      updatedAtMs: 3,
      stateChangedAtMs: 3,
    };
    place({ ...reclaimed, state: "reclaimed" }, "reclaim");
    await waitForSolid(() => expect(sidebar.textContent).toContain("Stopping"));
    expect(reads()).toBe(initialReads + 2);
    expect(controller.needsInventoryRefresh()).toBe(true);
    environments = [host, cloud("destroyed")];
    await controller.refresh();
    await waitForSolid(() => expect(sidebar.textContent).not.toContain("Cloud worker"));
    expect(controller.needsInventoryRefresh()).toBe(false);
    unmount();
  });

  it("opens the screen on demand, keeps one view-only connection, and retains a removed selection", async () => {
    let environments = [host, worker, offline];
    const { controller, request } = harness(async () => environments);
    const handle = createConnectionHandle();
    const connect = vi
      .spyOn(DesktopClient.prototype, "connect")
      .mockImplementation(async (options) => {
        options.onConnect?.();
        return handle;
      });
    const { page, sidebar, unmount } = await mount(controller);
    expect(sidebar.querySelectorAll(".systems-machine")).toHaveLength(4);
    expect(calls(request, "environments.list")).toHaveLength(1);
    sidebarButton(sidebar, "Cloud worker")!.click();
    await waitForContent(page, "h1", "Cloud worker");
    expect(page.querySelector("openclaw-desktop-panel")).toBeNull();
    expect(connect).not.toHaveBeenCalled();
    const view = page.querySelector<HTMLButtonElement>(".systems-actions .btn")!;
    expect(view.textContent).toContain("View screen");
    view.click();
    await waitForSolid(() => expect(connect).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith("desktop.observe", {
      source: { kind: "environment", environmentId: worker.id },
      control: false,
    });
    const viewer = page.querySelector("openclaw-desktop-panel");
    expect(viewer?.embedded).toBe(true);
    controller.setRange("15m");
    await controller.refresh();
    flush();
    expect(page.querySelector("openclaw-desktop-panel")).toBe(viewer);
    expect(connect).toHaveBeenCalledOnce();
    environments = [host, offline];
    await controller.refresh();
    flush();
    expect(controller.state.selectedId).toBe(worker.id);
    expect(page.textContent).toContain("This device is no longer listed");
    expect(text(page, ".systems-state p")).toBe(
      "Select Refresh devices in the sidebar when available, or choose another listed device. Your selection hasn’t changed.",
    );
    expect(page.querySelector("openclaw-desktop-panel")).toBeNull();
    await waitForSolid(() => expect(handle.disconnect).toHaveBeenCalled());
    openDesktop("worker-no-longer-known");
    flush();
    expect(controller.state.selectedId).toBe("worker-no-longer-known");
    expect(page.textContent).toContain("This device is no longer listed");
    expect(connect).toHaveBeenCalledOnce();
    page.querySelector<HTMLButtonElement>(".systems-state .btn")!.click();
    await waitForContent(page, "h1", "Command center");
    unmount();
  });

  it("drops late work after departure or gateway replacement", async () => {
    const delayed = createDeferred<EnvironmentSummary[]>();
    const { controller, gateway, request } = harness(() => delayed.promise);
    const [data, setData] = createSignal<SystemsRouteData>();
    const [presented, setPresented] = createSignal(true);
    const mounted = mountSolid(() => routeView(data, presented));
    flush();
    expect(mounted.container.querySelector("openclaw-systems-page")).toBeNull();
    setData({ controller });
    flush();
    const page = mounted.container.querySelector("openclaw-systems-page");
    expect(page).not.toBeNull();
    setPresented(false);
    flush();
    const initialRead = request.mock.calls.find(([method]) => method === "environments.list");
    expect(initialRead?.[2]?.signal?.aborted).toBe(true);
    delayed.resolve([host, { ...worker, desktop: false }]);
    await delayed.promise;
    flush();
    expect(controller.state.inventory).toBeNull();
    setPresented(true);
    await waitForSolid(() => expect(controller.state.inventory).not.toBeNull());
    Object.defineProperty(gateway.gateway, "connectionRevision", { value: 1 });
    gateway.publish({});
    expect(controller.state.rows).toEqual([]);
    expect(controller.selected()).toBeUndefined();
    const replacement = harness(async () => [host]);
    setData({ controller: replacement.controller });
    await waitForSolid(() => expect(replacement.controller.state.inventory).not.toBeNull());
    expect(mounted.container.querySelector("openclaw-systems-page")).toBe(page);
    mounted.unmount();
    const initialCalls = replacement.request.mock.calls.length;
    openDesktop(worker.id);
    replacement.gateway.publishEvent("presence", {});
    expect(replacement.request.mock.calls).toHaveLength(initialCalls);
    expect(replacement.controller.state.selectedId).toBe("overview");
  });

  it("lists and searches devices in the Android app, opens a screen in its viewer, and closes one on native Back", async () => {
    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "android", formFactor: "phone" });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const { page, unmount } = await mount(harness().controller);
      const back = () =>
        window.dispatchEvent(new Event("openclaw:native-file-back", { cancelable: true }));
      await waitForContent(page, ".systems-sidebar__list", "Offline laptop");
      sidebarButton(page, "Cloud worker")!.click();
      await waitForContent(page, "h1", "Cloud worker");
      page.querySelector<HTMLButtonElement>(".systems-focus")!.click();
      expect(new URL(String(open.mock.calls[0]?.[0])).pathname).toBe(
        "/focus/desktop/source/worker-one",
      );
      expect(page.querySelector("openclaw-desktop-panel")).toBeNull();
      expect(back()).toBe(false);
      await waitForSolid(() => expect(page.querySelector('input[type="search"]')).not.toBeNull());
      const search = page.querySelector<HTMLInputElement>('input[type="search"]')!;
      search.value = "offline";
      search.dispatchEvent(new InputEvent("input", { bubbles: true }));
      await waitForSolid(() => expect(page.querySelectorAll(".systems-machine")).toHaveLength(1));
      sidebarButton(page, "Offline laptop")!.click();
      await waitForContent(page, "h1", "Offline laptop");
      expect(back()).toBe(false);
      await waitForSolid(() => expect(page.querySelector('input[type="search"]')).not.toBeNull());
      expect(back()).toBe(true);
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reloads instead of going dark when sign-in replaces the Gateway scope", async () => {
    const { controller, gateway, request } = harness();
    controller.setPresented(true);
    await waitForSolid(() => expect(controller.state.inventory).not.toBeNull());
    const inventoryReads = () =>
      request.mock.calls.filter(([method]) => method === "environments.list").length;
    expect(inventoryReads()).toBe(1);

    Object.defineProperty(gateway.gateway, "connectionRevision", { value: 1 });
    gateway.publish({});
    expect(controller.state.inventory).toBeNull();

    await waitForSolid(() => expect(controller.state.inventory).not.toBeNull());
    expect(inventoryReads()).toBe(2);
    expect(controller.connected()).toBe(true);
    controller.setPresented(false);
  });

  it("reserves the fleet summary stats and chart height while inventory loads", async () => {
    const pending = createDeferred<EnvironmentSummary[]>();
    const { controller } = harness(() => pending.promise);
    const data = { controller };
    const mounted = mountSolid(() => routeView(() => data));
    await waitForSolid(() =>
      expect(mounted.container.querySelector(".systems-band--skeleton")).not.toBeNull(),
    );
    expect(
      mounted.container.querySelectorAll(".systems-band--skeleton .systems-band__stats dd"),
    ).toHaveLength(5);
    expect(
      mounted.container.querySelector<HTMLElement>(".systems-band--skeleton .systems-chart")?.style
        .height,
    ).toBe("56px");
    pending.resolve([host]);
    await waitForSolid(() => expect(controller.state.inventory).not.toBeNull());
    mounted.unmount();

    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "android", formFactor: "phone" });
    try {
      const androidPending = createDeferred<EnvironmentSummary[]>();
      const androidData = { controller: harness(() => androidPending.promise).controller };
      const androidMounted = mountSolid(() => routeView(() => androidData));
      await waitForSolid(() =>
        expect(androidMounted.container.querySelector(".systems-band.skeleton")).not.toBeNull(),
      );
      expect(androidMounted.container.querySelector(".systems-band--skeleton")).toBeNull();
      androidPending.resolve([host]);
      androidMounted.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
