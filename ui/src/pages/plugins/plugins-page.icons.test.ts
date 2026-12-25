/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createRouter, definePage, type RouteLocation } from "@openclaw/uirouter";
import { createComponent, createEffect, createSignal, Show } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { i18n } from "../../i18n/index.ts";
import type { PluginDiscoveryEntry } from "../../lib/plugins/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createModelSetupIconLoader } from "../model-setup/model-setup-icon-loader.tsx";
import type { ModelSetupPageState } from "../model-setup/state.ts";
import {
  createClient,
  createContext,
  createDiscoveryDetail,
  createInspectResult,
  createGateway,
  createPlugin,
  createPluginCapabilities,
  createPluginsRouteData,
  createPluginsRouteLocation,
  createResult,
  mountPage,
  resetPluginsPageTestState,
  settlePlugins,
} from "./plugins-page.test-support.ts";
import { createPluginsPage } from "./plugins-page.ts";
import { PluginArtTile } from "./presentation.tsx";

function stubUrls(value: () => string = () => "blob:icon") {
  const create = vi.fn(value);
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = create;
      static override revokeObjectURL = revoke;
    },
  );
  return { create, revoke };
}

function iconResponse(body: BodyInit = "image", type = "image/png") {
  return new Response(body, { headers: { "content-type": type } });
}

async function requestResult(method: string) {
  if (method === "plugins.catalog.categories") {
    return { categories: [] };
  }
  if (method === "plugins.catalog.browse") {
    return { items: [] };
  }
  return createResult();
}

function iconGateway(handler: Parameters<typeof createClient>[0] = requestResult) {
  const { client, request } = createClient(handler);
  const { gateway } = createGateway(client);
  gateway.connection.gatewayUrl = window.location.origin.replace(/^http/u, "ws");
  return { gateway, request };
}

function mountIcons(
  gateway: ReturnType<typeof iconGateway>["gateway"],
  result = createResult(),
  path = "/settings/plugins",
) {
  return mountPage(
    createContext(gateway),
    createPluginsRouteData(gateway, result, createPluginsRouteLocation(path)),
  );
}

const iconUrl = "https://cdn.example.com/lifecycle.png";
let activeLoader: ReturnType<typeof createModelSetupIconLoader> | undefined;
afterEach(() => {
  activeLoader?.reset();
  activeLoader = undefined;
  resetPluginsPageTestState();
});

beforeEach(async () => {
  await i18n.setLocale("en");
});

it("does not republish the page when an iconless tile joins the rendered inventory", async () => {
  const inventory = createResult([createPlugin({ id: "first" }), createPlugin({ id: "second" })]);
  const { gateway } = iconGateway(async (method) =>
    method === "plugins.list" ? inventory : requestResult(method),
  );
  const routeData = createPluginsRouteData(
    gateway,
    null,
    createPluginsRouteLocation("/settings/plugins"),
  );
  const published = vi.fn();
  let showSecond!: (visible: boolean) => void;
  const host = document.createElement("div");
  const mounted = mountSolid(
    () => {
      const [second, setSecond] = createSignal(false);
      showSecond = setSecond;
      const page = createPluginsPage({
        context: createContext(gateway),
        element: () => host,
        routeData: () => routeData,
        surface: () => "settings",
      });
      createEffect(() => page.read(), published);
      return [
        createComponent(PluginArtTile, {
          slug: "first",
          name: "First",
          registerIcon: page.icons.register,
        }),
        createComponent(Show, {
          get when() {
            return second();
          },
          children: (_visible) => {
            return createComponent(PluginArtTile, {
              slug: "second",
              name: "Second",
              registerIcon: page.icons.register,
            });
          },
        }),
      ];
    },
    { container: host },
  );
  try {
    await settlePlugins();
    published.mockClear();
    showSecond(true);
    await settlePlugins();
    expect(host.querySelectorAll(".plugins-tile")).toHaveLength(2);
    expect(published).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

it.each(["local", "missing"])(
  "refreshes a %s icon when inventory learns the release before inspection",
  async (initial) => {
    const old = deferred<ReturnType<typeof createInspectResult>>();
    const plugin = createPlugin({
      origin: "global",
      version: "1.2.3",
      clawhubPackage: "workboard",
      clawhubFamily: "bundle-plugin",
      hasIcon: true,
    });
    const verified = {
      ...plugin,
      description: "Verified inventory",
      clawhubRelease: { packageName: "workboard", version: "1.2.3" },
    };
    let inspections = 0;
    const { gateway } = iconGateway(async (method) =>
      method === "plugins.inspect"
        ? ++inspections === 1
          ? old.promise
          : createInspectResult({
              plugin: verified,
              source: { kind: "clawhub", packageName: "workboard" },
            })
        : requestResult(method),
    );
    const fetchIcon = vi.fn(async () => iconResponse());
    if (initial === "missing") {
      fetchIcon.mockResolvedValueOnce(new Response(null, { status: 404 }));
    }
    vi.stubGlobal("fetch", fetchIcon);
    const { revoke } = stubUrls(() => `blob:icon-${fetchIcon.mock.calls.length}`);
    const path = "/settings/plugins/workboard";
    const { page } = await mountIcons(gateway, createResult(plugin), path);
    const hero = () => page.querySelector(".plugin-catalog-detail__hero img")?.getAttribute("src");
    await waitForSolid(() => expect(fetchIcon).toHaveBeenCalledTimes(1));
    await settlePlugins();
    expect(inspections).toBe(1);
    expect(hero()).toBe(initial === "local" ? "blob:icon-1" : undefined);
    const refresh = () => {
      page.routeData = {
        location: createPluginsRouteLocation(path),
        inventory: {
          gateway,
          gatewaySnapshot: gateway.snapshot,
          generation: gateway.snapshot.pluginCapabilities?.generation,
          signal: new AbortController().signal,
          result: Promise.resolve({ value: createResult(structuredClone(verified)) }),
        },
      };
    };
    refresh();
    await waitForSolid(() => expect(inspections).toBe(2));
    await settlePlugins();
    expect(page.textContent).toContain("Verified inventory");
    expect(hero()).toBe("blob:icon-2");
    expect(revoke.mock.calls).toEqual(initial === "local" ? [["blob:icon-1"]] : []);
    refresh();
    old.resolve(createInspectResult({ plugin }));
    await settlePlugins();
    expect(fetchIcon).toHaveBeenCalledTimes(2);
    expect(hero()).toBe("blob:icon-2");
  },
);

it("loads artwork when a retained tile changes identity without a page refresh", async () => {
  let nextUrl = 0;
  const { revoke } = stubUrls(() => `blob:icon-${++nextUrl}`);
  const fetchMock = vi.fn(async (_url: string) => iconResponse());
  vi.stubGlobal("fetch", fetchMock);
  const inventory = createResult([
    createPlugin({ id: "first", hasIcon: true }),
    createPlugin({ id: "second", hasIcon: true }),
  ]);
  const { gateway } = iconGateway(async (method) =>
    method === "plugins.list" ? inventory : requestResult(method),
  );
  const routeData = createPluginsRouteData(
    gateway,
    null,
    createPluginsRouteLocation("/settings/plugins"),
  );
  let changeSlug!: (slug: string) => void;
  const mounted = mountSolid(() => {
    const [slug, setSlug] = createSignal("first");
    changeSlug = setSlug;
    const page = createPluginsPage({
      context: createContext(gateway),
      element: () => host,
      routeData: () => routeData,
      surface: () => "settings",
    });
    return createComponent(PluginArtTile, {
      registerIcon: page.icons.register,
      get slug() {
        return slug();
      },
      get name() {
        return slug();
      },
      get iconUrl() {
        return page.state.iconUrls[slug()];
      },
    });
  });
  const host = mounted.container;
  await waitForSolid(() =>
    expect(host.querySelector("img")?.getAttribute("src")).toBe("blob:icon-1"),
  );
  changeSlug("second");
  await waitForSolid(() =>
    expect(host.querySelector("img")?.getAttribute("src")).toBe("blob:icon-2"),
  );
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/__openclaw__/plugin-icon/first",
    "/__openclaw__/plugin-icon/second",
  ]);
  expect(revoke).not.toHaveBeenCalled();
  expect(() => mounted.unmount()).not.toThrow();
  expect(revoke.mock.calls).toEqual([["blob:icon-1"], ["blob:icon-2"]]);
});

it("loads artwork for rendered category cards and expands without per-card metadata reads", async () => {
  stubUrls();
  const fetchMock = vi.fn(async () => iconResponse());
  vi.stubGlobal("fetch", fetchMock);
  const items: PluginDiscoveryEntry[] = Array.from({ length: 12 }, (_, index) => ({
    id: `catalog-${index}`,
    catalog: {
      name: `Plugin ${index}`,
      official: false,
      categories: ["web"],
      imageUrl: `https://cdn.example.com/publisher-${index}.png`,
    },
    local: {
      present: false,
      installed: false,
      enabled: false,
      state: "not-installed",
      action: "install",
    },
  }));
  const { gateway, request } = iconGateway(async (method) =>
    method === "plugins.catalog.browse"
      ? { items, categories: [{ slug: "web", label: "Web", icon: "globe", order: 1 }] }
      : requestResult(method),
  );
  const context = createContext(gateway);
  const router = createRouter({
    routes: [definePage({ id: "plugins", path: "/plugins", component: () => ({}) })],
  });
  Object.assign(context, {
    router,
    navigate: (routeId: "plugins", location: RouteLocation) =>
      void router.navigate(routeId, context, {}, location),
  });
  await router.navigate("plugins", context);
  const { page } = await mountPage(
    context,
    createPluginsRouteData(gateway, createResult(), createPluginsRouteLocation("/plugins")),
  );
  const cards = () => page.querySelectorAll(".plugin-catalog-card");
  const images = () => page.querySelectorAll(".plugin-catalog-card img");
  await waitForSolid(() => expect(cards().length).toBeGreaterThan(0));
  const visible = cards().length;
  expect(visible).toBeLessThan(items.length);
  await waitForSolid(() => expect(fetchMock).toHaveBeenCalledTimes(visible));
  await waitForSolid(() => expect(images()).toHaveLength(visible));
  page
    .querySelector<HTMLButtonElement>(
      '[data-catalog-section="web"] .plugin-catalog-section__view-all',
    )!
    .click();
  expect(router.getState().location.search).toBe("?category=web");
  await waitForSolid(() => expect(cards()).toHaveLength(items.length));
  await waitForSolid(() => expect(images()).toHaveLength(items.length));
  expect(request.mock.calls.map(([method]) => method)).not.toContain("plugins.catalog.get");
});

it("uses late publisher enrichment after package 404 without retrying the package", async () => {
  stubUrls(() => "blob:author");
  const authorUrl = "https://cdn.example.com/publisher.png";
  const fetchMock = vi.fn(async (url: string) =>
    url.includes("/plugin-icon/")
      ? new Response(null, { status: 404, headers: { "content-type": "image/png" } })
      : iconResponse("author"),
  );
  vi.stubGlobal("fetch", fetchMock);
  const plugin = createPlugin({ hasIcon: true, catalogId: "catalog:workboard" });
  const detail = createDiscoveryDetail(plugin);
  detail.detail.author = { handle: "publisher", imageUrl: authorUrl };
  const catalog = deferred<typeof detail>();
  const result = createResult(plugin);
  const { gateway } = iconGateway(async (method) => {
    if (method === "plugins.inspect") {
      return createInspectResult();
    }
    if (method === "plugins.catalog.get") {
      return catalog.promise;
    }
    if (method === "plugins.list") {
      return result;
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { page } = await mountIcons(gateway, result, "/settings/plugins/workboard");
  await waitForSolid(() => expect(fetchMock).toHaveBeenCalledOnce());
  await waitForSolid(() =>
    expect(
      page.querySelector(".plugin-catalog-detail__hero .plugins-tile.skeleton"),
    ).not.toBeNull(),
  );
  catalog.resolve(detail);
  await waitForSolid(() =>
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/__openclaw__/plugin-icon/workboard",
      `/__openclaw__/catalog-icon/${encodeURIComponent(authorUrl)}`,
    ]),
  );
  await waitForSolid(() =>
    expect(page.querySelector(".plugin-catalog-detail__hero img")?.getAttribute("src")).toBe(
      "blob:author",
    ),
  );
});

it("keeps the monogram fallback when a proxied SVG exceeds the safe icon subset", async () => {
  const { create } = stubUrls();
  const fetchMock = vi
    .fn()
    .mockResolvedValue(
      iconResponse(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><filter id="work"><feTurbulence /></filter><path filter="url(#work)" d="M0 0h24v24H0z"/></svg>`,
        "image/svg+xml",
      ),
    );
  vi.stubGlobal("fetch", fetchMock);
  const { gateway } = iconGateway();
  const { page } = await mountIcons(
    gateway,
    createResult(createPlugin({ id: "unsafe-icon", name: "Unsafe Icon", hasIcon: true })),
  );
  await waitForSolid(() =>
    expect(
      page.querySelector('[data-plugin-id="unsafe-icon"] .plugins-tile--fallback')?.textContent,
    ).toContain("UI"),
  );
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});
function setupIcons() {
  const { gateway } = iconGateway(async () => createResult());
  const context = createContext(gateway);
  const ready: Extract<ModelSetupPageState, { phase: "ready" }> = {
    phase: "ready",
    result: {
      candidates: [],
      manualProviders: [],
      workspace: "/tmp/icon-fixture",
      setupComplete: false,
      recommendedInstalls: [
        {
          id: "fixture",
          label: "Fixture",
          hint: "Fixture",
          website: "https://example.com",
          icon: iconUrl,
        },
      ],
    },
  };
  let pageState: ModelSetupPageState = ready;
  const published = vi.fn<(urls: Record<string, string>) => void>();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  let sequence = 0;
  const { revoke } = stubUrls(() => `blob:icon-${++sequence}`);
  const loader = createModelSetupIconLoader(
    () => context,
    () => pageState,
    published,
  );
  activeLoader = loader;
  return {
    loader,
    fetchMock,
    published,
    revoke,
    eligible: (present: boolean) => {
      pageState = present
        ? ready
        : { phase: "ready", result: { ...ready.result, recommendedInstalls: [] } };
    },
  };
}

it("times out and retries a missed icon only after removal and re-add", async () => {
  vi.useFakeTimers();
  const { loader, fetchMock, published, eligible } = setupIcons();
  fetchMock
    .mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = expectDefined(init?.signal, "icon request abort signal");
          signal.addEventListener(
            "abort",
            () => reject(new Error("fixture fetch aborted", { cause: signal.reason })),
            { once: true },
          );
        }),
    )
    .mockResolvedValueOnce(iconResponse());
  loader.reconcile();
  expect(fetchMock).toHaveBeenCalledOnce();
  const signal = fetchMock.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).toBeInstanceOf(DOMException);
  expect(signal?.reason).toMatchObject({
    name: "TimeoutError",
    message: "catalog icon fetch timed out",
  });
  loader.reconcile();
  expect(fetchMock).toHaveBeenCalledOnce();
  eligible(false);
  loader.reconcile();
  eligible(true);
  loader.reconcile();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await waitForSolid(() =>
    expect(published).toHaveBeenLastCalledWith({ [iconUrl]: "blob:icon-1" }),
  );
});

it("revokes before invalidation publication and publishes both empty resets", async () => {
  const { loader, fetchMock, published, revoke } = setupIcons();
  fetchMock.mockResolvedValueOnce(iconResponse());
  loader.reconcile();
  await waitForSolid(() => expect(published).toHaveBeenCalledOnce());
  loader.invalidate(iconUrl);
  expect(revoke).toHaveBeenCalledWith("blob:icon-1");
  expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(
    expectDefined(published.mock.invocationCallOrder[1], "invalidation publication order"),
  );
  loader.reconcile();
  expect(fetchMock).toHaveBeenCalledOnce();
  loader.reset();
  loader.reset();
  expect(published.mock.calls).toEqual([[{ [iconUrl]: "blob:icon-1" }], [{}], [{}], [{}]]);
});

it("keeps a pending detail icon on its skeleton until the image loads", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = vi.fn(() => "blob:loaded-icon");
      static override revokeObjectURL = vi.fn();
    },
  );
  const response = deferred<Response>();
  const fetchMock = vi.fn(() => response.promise);
  vi.stubGlobal("fetch", fetchMock);
  const plugin = createPlugin({ hasIcon: true });
  const result = createResult(plugin);
  const { client } = createClient(async (method) =>
    method === "plugins.inspect" ? createInspectResult() : result,
  );
  const harness = createGateway(client);
  harness.gateway.connection.gatewayUrl = window.location.origin.replace(/^http/u, "ws");
  const { page } = await mountPage(
    createContext(harness.gateway),
    createPluginsRouteData(
      harness.gateway,
      result,
      createPluginsRouteLocation("/settings/plugins/workboard"),
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  const icon = () => page.querySelector(".plugin-catalog-detail__hero .plugins-tile");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(icon()?.classList.contains("skeleton")).toBe(true);
  expect(icon()?.classList.contains("plugins-tile--fallback")).toBe(false);
  response.resolve(
    new Response("image", {
      headers: { "content-type": "image/png" },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const image = icon()?.querySelector("img");
  expect(image?.getAttribute("src")).toBe("blob:loaded-icon");
  expect(icon()?.classList.contains("skeleton")).toBe(true);
  image?.dispatchEvent(new Event("load"));
  await settlePlugins();
  expect(icon()?.classList.contains("skeleton")).toBe(false);
});

it("reuses installed artwork across navigation and retires it on a new plugin generation", async () => {
  vi.useFakeTimers();
  const revokeObjectURL = vi.fn();
  let sequence = 0;
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = vi.fn(() => `blob:icon-${++sequence}`);
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  const fetchMock = vi.fn(
    async () =>
      new Response("image", {
        headers: { "content-type": "image/png" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  let result = { ...createResult(createPlugin({ hasIcon: true })), generation: 1 };
  const { client } = createClient(async (method) =>
    method === "plugins.inspect" ? createInspectResult() : result,
  );
  const harness = createGateway(client);
  harness.gateway.connection.gatewayUrl = window.location.origin.replace(/^http/u, "ws");
  const { page } = await mountPage(
    createContext(harness.gateway),
    createPluginsRouteData(harness.gateway, result),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(page.querySelector("img.plugins-icon")?.getAttribute("src")).toBe("blob:icon-1");
  const detailRoute = createPluginsRouteLocation("/settings/plugins/workboard");
  page.routeData = createPluginsRouteData(harness.gateway, result, detailRoute);
  await vi.advanceTimersByTimeAsync(0);
  expect(revokeObjectURL).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(page.querySelector(".plugin-catalog-detail__hero img")?.getAttribute("src")).toBe(
    "blob:icon-1",
  );
  result = { ...result, generation: 2 };
  harness.emit(client, true, { pluginCapabilities: createPluginCapabilities(2) });
  await vi.advanceTimersByTimeAsync(0);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:icon-1");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(page.querySelector(".plugin-catalog-detail__hero img")?.getAttribute("src")).toBe(
    "blob:icon-2",
  );
  page.remove();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:icon-2");
});
