/* @vitest-environment jsdom */

import { setImmediate } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import * as configSchemaAnalysis from "../../components/config-form.analyze.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { i18n } from "../../i18n/index.ts";
import type { JsonSchema } from "../../lib/config-form-utils.ts";
import { sourceConfigSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
import type { PluginMutationResult } from "../../lib/plugins/index.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { pageFixture, queryWithin, runtimeFixture } from "./plugins-page.lifecycle-test-support.ts";
import {
  clickPluginAction,
  clickPluginSwitch,
  findPluginSwitch,
  createClient,
  createDiscoveryDetail,
  createInspectResult,
  createPlugin,
  createPluginsRouteLocation,
  createResult,
  mountPage,
  resetPluginsPageTestState,
  settlePlugins,
} from "./plugins-page.test-support.ts";
import { pages } from "./route.tsx";

vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog: vi.fn() }));
// The page lazy-loads its detail views. Import them once up front so the first test's
// short render waits measure rendering, not cold module transforms on a loaded runner.
beforeAll(() => Promise.all([import("./settings-view.tsx"), import("./catalog-detail.tsx")]));
beforeEach(async () => {
  await i18n.setLocale("en");
  vi.mocked(showConfirmDialog).mockReset().mockResolvedValue(true);
});
afterEach(resetPluginsPageTestState);

function objectSchema(properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", properties };
}

it.each(["denied", "cancelled", "aborted"])(
  "does not start Plugins inventory when %s",
  async (reason) => {
    const harness = pageFixture({ "plugins.list": () => createResult() });
    if (reason === "denied") {
      harness.emit(harness.client, true, {
        hello: gatewayHelloForMethods([], ["operator.sessions.read"]),
      });
    }
    const controller = new AbortController();
    if (reason === "aborted") {
      controller.abort();
    }
    const route = await pages[1].loader!(harness.context, {
      ...createRouteLoaderOptions(createPluginsRouteLocation()),
      signal: controller.signal,
      shouldRun: () => reason !== "cancelled",
    });
    if (reason === "denied" && !("type" in route)) {
      await mountPage(harness.context, route);
    }
    expect(harness.request).not.toHaveBeenCalled();
  },
);

it("accepts a changed schema with the same version while retaining drafts during unrelated revisions", async () => {
  const analyze = vi.spyOn(configSchemaAnalysis, "analyzeConfigSchema");
  onTestFinished(() => analyze.mockRestore());
  const schema = (fields: Record<string, JsonSchema>) =>
    objectSchema({
      plugins: objectSchema({
        entries: objectSchema({ workboard: objectSchema({ config: objectSchema(fields) }) }),
      }),
    });
  const first = schema({ greeting: { type: "string", title: "Greeting" } });
  const replacement = schema({
    greeting: { type: "string", title: "Updated greeting" },
    timeout: { type: "integer", title: "Timeout" },
  });
  let schemaResponse = { schema: first, version: "same", uiHints: {} };
  const harness = runtimeFixture({
    "plugins.list": () => createResult(),
    "plugins.inspect": () => createInspectResult(),
    "config.get": () =>
      sourceConfigSnapshot(
        { plugins: { entries: { workboard: { config: { greeting: "Saved", timeout: 30 } } } } },
        "hash",
      ),
    "config.schema": () => schemaResponse,
  });
  await harness.runtimeConfig.ensureLoaded();
  await harness.runtimeConfig.ensureSchemaLoaded();
  const { page, find } = await harness.mount("/settings/plugins/workboard?view=settings");
  await waitForSolid(() => expect(find('[data-setting="greeting"] input')).not.toBeNull());
  const initialAnalyses = analyze.mock.calls.length;
  expect(initialAnalyses).toBeGreaterThan(0);
  const input = find<HTMLInputElement>('[data-setting="greeting"] input')!;
  input.value = "Unfinished greeting";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  harness.emit(harness.client, true);
  await page.updateComplete;
  expect(find('[data-setting="greeting"] input')).toBe(input);
  expect(input.value).toBe("Unfinished greeting");
  expect(analyze).toHaveBeenCalledTimes(initialAnalyses);

  schemaResponse = { schema: replacement, version: "same", uiHints: {} };
  await harness.runtimeConfig.refreshSchema();
  await waitForSolid(() => {
    expect(find('[data-setting="greeting"]')?.textContent).toContain("Updated greeting");
    expect(find<HTMLInputElement>('[data-setting="timeout"] input')?.value).toBe("30");
  });
  expect(analyze.mock.calls.length).toBeGreaterThan(initialAnalyses);
});

it("retains installed settings and an unfinished input across transport loss, but retires them for a new client", async () => {
  const refresh = deferred();
  const harness = pageFixture({
    "plugins.list": async () => {
      await refresh.promise;
      return createResult();
    },
    "plugins.inspect": () => createInspectResult(),
  });
  const { client, context } = harness;
  context.runtimeConfig.state.connected = true;
  context.runtimeConfig.state.configForm = {
    plugins: { entries: { workboard: { config: { greeting: "Saved greeting" } } } },
  };
  context.runtimeConfig.state.configSchema = objectSchema({
    plugins: objectSchema({
      entries: objectSchema({
        workboard: objectSchema({ config: objectSchema({ greeting: { type: "string" } }) }),
      }),
    }),
  });
  const { page, find } = await harness.mount("/settings/plugins/workboard?view=settings");
  try {
    await waitForSolid(() => expect(find('[data-setting="greeting"] input')).not.toBeNull());
    const input = find<HTMLInputElement>('[data-setting="greeting"] input')!;
    input.value = "Unfinished greeting";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    for (const connected of [false, true]) {
      harness.emit(client, connected);
      await page.updateComplete;
      expect(find('[data-setting="greeting"] input')).toBe(input);
      expect(input.value).toBe("Unfinished greeting");
    }
    const replacement = createClient(async () => refresh.promise);
    harness.emit(replacement.client, true);
    await page.updateComplete;
    expect(page.contains(input)).toBe(false);
  } finally {
    refresh.resolve();
  }
});

it("shows an observed service failure without turning the plugin off", async () => {
  const error = "Could not open the board database";
  const result = createResult(
    createPlugin({ enabled: true, state: "enabled", runtime: { state: "service-failed", error } }),
  );
  const harness = pageFixture({
    "plugins.list": () => result,
    "plugins.inspect": () => createInspectResult(),
  });
  const list = await harness.mount("/settings/plugins", result);
  await waitForSolid(() =>
    expect(list.find(".settings-status--danger")?.textContent).toBe("Needs attention"),
  );
  const detail = await harness.mount("/settings/plugins/workboard", result);
  await waitForSolid(() =>
    expect(detail.find("[role=alert] details")?.textContent).toContain(error),
  );
  expect(findPluginSwitch(detail.page, "Workboard")?.checked).toBe(true);
});

it("retains installed rows through a failed refresh and its retry", async () => {
  const first = deferred<ReturnType<typeof createResult>>();
  const retry = deferred<ReturnType<typeof createResult>>();
  let response = first.promise;
  const harness = pageFixture({ "plugins.list": () => response });
  const { page, find } = await harness.mount("/settings/plugins");
  const selector = '.plugins-settings-row[data-plugin-id="workboard"]';
  await waitForSolid(() => expect(find(selector)).not.toBeNull());
  const row = find(selector);
  const badge = find(`${selector} .plugins-settings-row__status`);
  const removed: Node[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      removed.push(...record.removedNodes);
    }
  });
  observer.observe(row!, { subtree: true, childList: true });
  onTestFinished(() => observer.disconnect());
  harness.publishGeneration(1);
  await harness.waitForCall("plugins.list");
  expect(find(selector)).toBe(row);
  first.reject(new Error("Synthetic inventory unavailable"));
  await waitForSolid(() => expect(page.textContent).toContain("Synthetic inventory unavailable"));
  expect(find(selector)).toBe(row);
  response = retry.promise;
  find<HTMLButtonElement>(".callout.danger button")!.click();
  await waitForSolid(() => expect(harness.calls("plugins.list")).toHaveLength(2));
  expect(find(selector)).toBe(row);
  retry.resolve(createResult(createPlugin({ name: "Updated Workboard" })));
  await waitForSolid(() => expect(find(selector)?.textContent).toContain("Updated Workboard"));
  expect(find(selector)).toBe(row);
  expect(page.textContent).not.toContain("Synthetic inventory unavailable");
  expect(removed.filter((node) => node === badge)).toHaveLength(0);
  expect(find(`${selector} .plugins-settings-row__status`)).toBe(badge);

  response = Promise.resolve(createResult(createPlugin({ enabled: true, state: "enabled" })));
  harness.publishGeneration(2);
  await waitForSolid(() =>
    expect(
      find(`${selector} .plugins-settings-row__status`)?.getAttribute("data-plugin-state"),
    ).toBe("enabled"),
  );
  expect(find(`${selector} .plugins-settings-row__status`)?.textContent).toContain("Enabled");
  expect(find(`${selector} .settings-status--ok`)).not.toBeNull();
});

it.each([
  { access: "admin", granted: ["operator.admin"], revoked: ["operator.read"] },
  { access: "read", granted: ["operator.read"], revoked: [] },
])(
  "retires a pending inventory refresh when $access access is revoked on the same client",
  async ({ granted, revoked }) => {
    const pending = deferred<ReturnType<typeof createResult>>();
    let inventory = pending.promise;
    const harness = pageFixture({
      "plugins.list": () => inventory,
      "plugins.inspect": () => createInspectResult(),
    });
    const { client } = harness;
    harness.emit(client, true, {
      hello: {
        ...harness.gateway.snapshot.hello!,
        auth: { role: "operator", scopes: granted },
      },
    });
    const { page, find } = await harness.mount();
    await waitForSolid(() => expect(find(".plugin-catalog-detail")).not.toBeNull());
    harness.publishPlugins();
    await waitForSolid(() => expect(harness.calls("plugins.list")).toHaveLength(1));
    const snapshot = harness.gateway.snapshot;
    harness.emit(client, true, {
      ...snapshot,
      hello: {
        ...snapshot.hello!,
        auth: { role: "operator", scopes: revoked },
      },
    });
    await page.updateComplete;
    expect(find(".plugin-catalog-detail")).toBeNull();
    if (revoked.length === 0) {
      expect(page.textContent).not.toContain("Workboard");
    }

    pending.resolve(createResult(createPlugin({ name: "Retired inventory" })));
    await setImmediate();
    await settlePlugins();
    expect(find(".plugin-catalog-detail")).toBeNull();
    expect(page.textContent).not.toContain("Retired inventory");
    expect(harness.calls("plugins.inspect")).toHaveLength(1);

    inventory = Promise.resolve({ ...createResult(), generation: 1 });
    harness.emit(client, true, snapshot);
    page.routeData = harness.route("/settings/plugins/workboard", {
      ...createResult(),
      generation: 1,
    });
    await waitForSolid(() =>
      expect(find(".plugin-catalog-detail")?.textContent).toContain("Workboard"),
    );
  },
);

it.each([
  ["/plugins", "discovery", false],
  ["/plugins/catalog-workboard", "discovery", false],
  ["/settings/plugins/workboard", "settings", false],
  ["/settings/plugins/workboard", "settings", true],
] as const)(
  "refreshes published inventory after a delayed page read on %s (%s, before adoption=%s)",
  async (path, surface, beforeAdoption) => {
    const browsing = path === "/plugins";
    const selector = browsing ? ".plugin-catalog-card" : ".plugin-catalog-detail";
    const plugin = createPlugin({ name: "Fresh route plugin", catalogId: "catalog-workboard" });
    const result = { ...createResult(plugin), generation: 1 };
    const preload = deferred<typeof result>();
    let inventoryReads = 0;
    const detail = createDiscoveryDetail(
      browsing ? { ...plugin, installed: false, state: "not-installed" } : plugin,
    );
    detail.plugin.id = "catalog-workboard";
    detail.plugin.catalog.categories = ["productivity"];
    const harness = pageFixture({
      "plugins.list": () => (++inventoryReads === 1 ? preload.promise : result),
      "plugins.catalog.browse": () => ({
        items: [detail.plugin],
        categories: [
          {
            slug: "productivity",
            label: "Productivity",
            description: "Work tools",
            icon: "checkSquare",
            order: 1,
          },
        ],
      }),
      "plugins.catalog.get": () => detail,
      "plugins.inspect": () => createInspectResult({ plugin }),
    });
    const route = await pages[surface === "settings" ? 1 : 0].loader!(
      harness.context,
      createRouteLoaderOptions(createPluginsRouteLocation(path)),
    );
    if ("type" in route) {
      throw new Error("Expected the Plugins route to load");
    }
    expect(inventoryReads).toBe(1);
    if (beforeAdoption) {
      harness.publishGeneration(1);
    }
    const { page } = await mountPage(harness.context, route, surface);
    expect(inventoryReads).toBe(beforeAdoption ? 2 : 1);
    const find = queryWithin(page);
    const connect = vi.spyOn(harness.gateway, "connect");
    if (browsing) {
      await waitForSolid(() => expect(find(selector)?.textContent).toContain(plugin.name));
    }
    if (!beforeAdoption) {
      harness.publishGeneration(1);
    }
    await page.updateComplete;
    preload.resolve({ ...createResult(), generation: 0 });
    if (browsing) {
      // The catalog still reports an available plugin. The fresh inventory hides it.
      await waitForSolid(() => expect(find(selector)).toBeNull());
    } else {
      await waitForSolid(() => expect(find(selector)?.textContent).toContain(plugin.name));
    }
    expect(inventoryReads).toBe(2);
    expect(connect).not.toHaveBeenCalled();
  },
);

it("targets the selected installed route after its inventory refresh fails", async () => {
  const alpha = createPlugin({ id: "alpha", name: "Alpha" });
  const beta = createPlugin({ id: "beta", name: "Beta" });
  const inventory = { ...createResult([alpha, beta]), generation: 1 };
  const refresh = deferred<typeof inventory>();
  let response = Promise.resolve({ ...inventory, generation: 0 });
  const harness = pageFixture({
    "plugins.list": () => response,
    "plugins.inspect": (params) => {
      const plugin = (params as { pluginId: string }).pluginId === alpha.id ? alpha : beta;
      return createInspectResult({ plugin });
    },
    "plugins.setEnabled": () => {
      throw new Error("Synthetic enable refused");
    },
  });
  harness.publishGeneration(1, ["plugins.setEnabled"]);
  const { page, find } = await harness.mount("/settings/plugins/alpha#lifecycle", inventory);
  await waitForSolid(() => expect(find("h1")?.textContent).toBe(alpha.name));
  try {
    response = refresh.promise;
    const route = await pages[1].loader!(
      harness.context,
      createRouteLoaderOptions(createPluginsRouteLocation("/settings/plugins/beta#lifecycle")),
    );
    if ("type" in route) {
      throw new Error("Expected the installed Plugins route to load");
    }
    page.routeData = route;
    await page.updateComplete;
    await waitForSolid(() => expect(harness.calls("plugins.list")).toHaveLength(1));
    refresh.reject(new Error("Inventory unavailable"));
    await waitForSolid(() =>
      expect(harness.calls("plugins.inspect")).toContainEqual([
        "plugins.inspect",
        { pluginId: beta.id },
      ]),
    );
    expect(page.textContent).toContain("Inventory unavailable");
    await clickPluginSwitch(page, "Beta", false);
    await harness.waitForCall("plugins.setEnabled");
    expect(harness.calls("plugins.setEnabled")).toEqual([
      ["plugins.setEnabled", { pluginId: beta.id, enabled: true }],
    ]);
    expect(find("h1")?.textContent).toBe(beta.name);
    await waitForSolid(() => expect(find(".btn__spinner")).toBeNull());
  } finally {
    refresh.resolve(inventory);
    await waitForSolid(() => {
      expect(find(".btn__spinner")).toBeNull();
    });
    await page.updateComplete;
  }
});

it.each(["settings", "failure"] as const)(
  "keeps the pending install owner after inventory publication: %s",
  async (surface) => {
    const plugin = createPlugin({
      id: "calendar-runtime",
      catalogId: "catalog-calendar",
      name: "Calendar Plus",
      packageName: "community-calendar",
      enabled: true,
      state: "enabled",
      removable: true,
    });
    const catalog = createDiscoveryDetail({ ...plugin, installed: false });
    catalog.plugin.id = "catalog-calendar";
    const install = deferred<PluginMutationResult>();
    const refresh = deferred();
    let inventoryPlugin = plugin;
    const harness = pageFixture(
      {
        "plugins.install": () => install.promise,
        "plugins.list": () => createResult(inventoryPlugin),
        "plugins.catalog.get": () => catalog,
        "plugins.inspect": () => createInspectResult({ plugin }),
        "plugins.setEnabled": () => {
          if (surface !== "failure") {
            throw new Error("Unexpected request: plugins.setEnabled");
          }
          inventoryPlugin = { ...plugin, enabled: false, state: "disabled" };
          return {
            ok: true,
            plugin: inventoryPlugin,
            restartRequired: false,
          };
        },
      },
      () => refresh.promise,
    );
    const { page, find } = await harness.mount("/plugins/catalog-calendar", createResult([]));
    await waitForSolid(() => expect(find("openclaw-plugin-install-action")).not.toBeNull());
    await clickPluginAction(page, "Install");
    try {
      await harness.waitForCall("plugins.install");
      const original = find("openclaw-plugin-install-action");
      await settlePlugins();
      original?.querySelector("button")?.click();
      await settlePlugins();
      expect(original?.getAttribute("open")).toBe("");
      harness.publishPlugins();
      await harness.waitForCall("plugins.inspect");
      expect([
        ...harness.calls("plugins.setEnabled"),
        ...harness.calls("plugins.uninstall"),
      ]).toEqual([]);
      if (surface === "settings") {
        page.surface = "settings";
        page.routeData = harness.route(`/settings/plugins/${plugin.id}`, createResult(plugin));
        await page.updateComplete;
      }
      const action = find("openclaw-plugin-install-action");
      await settlePlugins();
      expect(action?.textContent).toContain("Installing");
      expect(findPluginSwitch(page, "Calendar Plus")).toBeUndefined();
      expect(find('[aria-label="Uninstall Calendar Plus"]')).toBeNull();
      if (surface === "failure") {
        install.reject(
          new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Final installation check failed",
            details: { persistence: { operation: "install", pluginId: plugin.id } },
          }),
        );
        refresh.resolve();
        await waitForSolid(() =>
          expect(page.textContent).toContain("Final installation check failed"),
        );
        await clickPluginSwitch(page, "Calendar Plus", true);
        expect(harness.request).toHaveBeenCalledWith("plugins.setEnabled", {
          pluginId: plugin.id,
          enabled: false,
        });
      } else {
        install.resolve({ ok: true, plugin, restartRequired: false });
      }
      await waitForSolid(() =>
        expect(findPluginSwitch(page, "Calendar Plus")?.checked).toBe(surface !== "failure"),
      );
      expect(find("openclaw-plugin-install-action")).toBeNull();
    } finally {
      install.resolve({ ok: true, plugin, restartRequired: false });
      refresh.resolve();
      await settlePlugins();
    }
  },
);

it("retains same-plugin inspection after a failed refresh", async () => {
  const plugin = createPlugin();
  const fresh = deferred<ReturnType<typeof createInspectResult>>();
  const retry = deferred<ReturnType<typeof createInspectResult>>();
  const initial = createInspectResult();
  initial.components.skills = ["Known skill"];
  let inspections = 0;
  const harness = pageFixture({
    "plugins.inspect": () =>
      ++inspections === 1 ? initial : inspections === 2 ? fresh.promise : retry.promise,
    "plugins.list": () => createResult(plugin),
  });
  const { page } = await harness.mount("/settings/plugins/workboard", createResult(plugin));
  await waitForSolid(() => expect(page.textContent).toContain("Known skill"));
  harness.publishPlugins();
  await waitForSolid(() => expect(inspections).toBe(2));
  await page.updateComplete;
  expect(page.textContent).toContain("Known skill");
  fresh.reject(new Error("Inspection unavailable"));
  await waitForSolid(() => expect(page.textContent).toContain("Inspection unavailable"));
  expect(page.textContent).toContain("Known skill");
  page.querySelector<HTMLButtonElement>(".callout.danger button")!.click();
  await waitForSolid(() => expect(inspections).toBe(3));
  await waitForSolid(() => expect(page.textContent).not.toContain("Inspection unavailable"));
  expect(page.textContent).toContain("Known skill");
  retry.resolve(initial);
});

it("retries a failed selected catalog read through its visible error action", async () => {
  const first = deferred<ReturnType<typeof createDiscoveryDetail>>();
  const retry = deferred<ReturnType<typeof createDiscoveryDetail>>();
  let read = first.promise;
  const harness = pageFixture({ "plugins.catalog.get": () => read });
  const route = harness.route("/plugins/catalog-workboard", createResult([]));
  const { page } = await mountPage(harness.context, route, "discovery");
  const find = queryWithin(page);
  await harness.waitForCall("plugins.catalog.get");
  await waitForSolid(() => expect(find(".plugin-catalog-detail--loading")).not.toBeNull());
  first.reject(new Error("Synthetic catalog unavailable"));
  await waitForSolid(() => expect(page.textContent).toContain("Synthetic catalog unavailable"));
  read = retry.promise;
  find<HTMLButtonElement>('[role="alert"] button')!.click();
  await waitForSolid(() => expect(harness.calls("plugins.catalog.get")).toHaveLength(2));
  await waitForSolid(() => expect(find(".plugin-catalog-detail--loading")).not.toBeNull());
  expect(page.textContent).not.toContain("Synthetic catalog unavailable");
  retry.resolve(
    createDiscoveryDetail(createPlugin({ installed: false, name: "Recovered plugin" })),
  );
  await waitForSolid(() => expect(page.textContent).toContain("Recovered plugin"));
  expect(page.textContent).not.toContain("Synthetic catalog unavailable");
});

it("closes a held discovery detail without waiting for transport", async () => {
  const held = deferred();
  const harness = pageFixture({
    "plugins.catalog.get": () => held.promise,
    "plugins.catalog.browse": () => ({ items: [], categories: [] }),
  });
  const { page } = await mountPage(
    harness.context,
    harness.route("/plugins/catalog-workboard", createResult([])),
    "discovery",
  );
  await harness.waitForCall("plugins.catalog.get");
  page.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitForSolid(() => expect(page.querySelector(".plugin-catalog-detail")).toBeNull());
  held.reject(new Error("Retired detail must not reappear"));
  await settlePlugins();
  expect(page.textContent).not.toContain("Retired detail must not reappear");
});

it("keeps the adopted plugin through pending route data and reloads only a new identity", async () => {
  const alpha = createPlugin({ id: "alpha", name: "Alpha" });
  const beta = createPlugin({ id: "beta", name: "Beta" });
  const inventory = createResult([alpha, beta]);
  const harness = pageFixture({
    "plugins.list": () => inventory,
    "plugins.inspect": (params) =>
      createInspectResult({
        plugin: (params as { pluginId: string }).pluginId === alpha.id ? alpha : beta,
      }),
  });
  const { page, find } = await harness.mount("/settings/plugins/alpha", inventory);
  await waitForSolid(() => expect(find("h1")?.textContent).toBe("Alpha"));
  const reads = harness.calls("plugins.list").length;
  page.routeData = undefined;
  await page.updateComplete;
  page.routeData = {
    location: createPluginsRouteLocation("/settings/plugins/alpha?view=settings"),
  };
  await page.updateComplete;
  expect(harness.calls("plugins.list")).toHaveLength(reads);
  expect(harness.calls("plugins.inspect")).toHaveLength(1);
  page.routeData = undefined;
  await page.updateComplete;
  page.routeData = { location: createPluginsRouteLocation("/settings/plugins/beta") };
  await waitForSolid(() => expect(find("h1")?.textContent).toBe("Beta"));
  expect(harness.calls("plugins.list")).toHaveLength(reads + 1);
  await waitForSolid(() => expect(harness.calls("plugins.inspect")).toHaveLength(2));
});
