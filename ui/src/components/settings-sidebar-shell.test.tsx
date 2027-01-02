/* @vitest-environment jsdom */

import { createRouter, definePage } from "@openclaw/uirouter";
import { onSettled } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { GatewayBrowserClient } from "../api/gateway.ts";
import { ShellOwner } from "../app/app-host.tsx";
import { bootstrapApplication } from "../app/bootstrap.ts";
import { mountRouterOutlet } from "../app/router-outlet.test-support.tsx";
import { i18n, t } from "../i18n/index.ts";
import { configSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { createGatewayHarness } from "../lib/config/config-test-harness.ts";
import { createRuntimeConfigCapability } from "../lib/config/runtime-config-capability.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { ShellSettingsSidebar } from "./settings-sidebar-shell.tsx";

beforeEach(async () => {
  vi.stubGlobal("localStorage", createStorageMock());
  await i18n.setLocale("en");
});
afterEach(() => vi.unstubAllGlobals());

function mountSearchSidebar(
  gateway: Parameters<typeof createRuntimeConfigCapability>[0],
  runtimeConfig: ReturnType<typeof createRuntimeConfigCapability>,
) {
  const runtime = bootstrapApplication();
  Object.assign(runtime.context, { gateway, runtimeConfig });
  let owner: ShellOwner;
  const view = mountSolid(() => {
    owner = new ShellOwner(document.createElement("openclaw-app-shell"), runtime);
    onSettled(() => runtimeConfig.subscribe(() => owner.invalidate()));
    return (
      <ShellSettingsSidebar
        host={owner}
        sidebarProps={{
          activeRouteId: "appearance",
          connectionStatus: null,
          onExit: () => {},
          canAdmin: true,
        }}
      />
    );
  });
  return {
    runtime,
    view,
    shellRevision: () => owner.shellRevision(),
    async search(this: void, query: string) {
      await waitForSolid(() => expect(view.queryByRole("searchbox")).not.toBeNull());
      const input = view.getByRole<HTMLInputElement>("searchbox");
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
  };
}

it("keeps known search results with pending schema and retains its failure after config settles", async () => {
  const config = createDeferred<unknown>();
  const schema = createDeferred<unknown>();
  const retrySchema = createDeferred<unknown>();
  const refreshSchema = createDeferred<unknown>();
  let attempts = 0;
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "config.get"
      ? config.promise
      : ++attempts === 1
        ? schema.promise
        : attempts === 2
          ? retrySchema.promise
          : attempts === 3
            ? refreshSchema.promise
            : { schema: { type: "object" }, uiHints: {}, version: "recovered" },
  );
  const { gateway, publish } = createGatewayHarness(createTestGatewayClient(request));
  publish(false, undefined, null);
  const runtimeConfig = createRuntimeConfigCapability(gateway);
  const { runtime, view, search } = mountSearchSidebar(gateway, runtimeConfig);
  try {
    await search("Unmatched schema field");
    await waitForSolid(() =>
      expect(view.container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe(
        "Unmatched schema field",
      ),
    );
    await waitForSolid(() => expect(view.queryByText(t("common.loading"))).not.toBeNull());
    expect(view.queryByText(t("nav.settingsSearchNoResults"))).toBeNull();
    await search("Appearance");
    await waitForSolid(() => expect(view.queryByText("Appearance")).not.toBeNull());
    publish(true);
    await waitForSolid(() => expect(request).toHaveBeenCalledWith("config.schema", {}));
    // Static results can render before the lazy search blocks that gate the schema alert.
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(view.queryByText(t("common.loading"))).not.toBeNull());
    expect(view.queryByText("Appearance")).not.toBeNull();
    schema.reject(new Error("Synthetic schema unavailable"));
    await waitForSolid(() =>
      expect(view.queryByRole("alert"), "initial schema failure").not.toBeNull(),
    );
    config.resolve(configSnapshot({ count: 1 }, "initial", '{"count":1}'));
    await runtimeConfig.ensureLoaded();
    flush();
    expect(view.getByRole("alert").textContent).toContain(t("nav.settingsLoadFailed"));
    expect(view.queryByText("Appearance")).not.toBeNull();
    view.getByText(t("common.retry")).click();
    await waitForSolid(() =>
      expect(view.queryByText(t("common.loading")), "schema retry loading").not.toBeNull(),
    );
    expect(view.queryByRole("alert")).toBeNull();
    retrySchema.resolve({ schema: { type: "object" }, uiHints: {}, version: "ready" });
    await waitForSolid(() => expect(view.queryByRole("alert")).toBeNull());
    await waitForSolid(() => expect(view.queryByText(t("common.loading"))).toBeNull());
    expect(attempts).toBe(2);
    expect(view.queryByText(t("common.loading"))).toBeNull();
    const refreshing = runtimeConfig.refreshSchema();
    refreshSchema.reject(new Error("Synthetic refresh failure"));
    await refreshing;
    await waitForSolid(() =>
      expect(view.queryByRole("alert"), "schema refresh failure").not.toBeNull(),
    );
    expect(view.queryByText("Appearance")).not.toBeNull();
    view.getByText(t("common.retry")).click();
    await waitForSolid(() => expect(view.queryByRole("alert")).toBeNull());
    expect(attempts).toBe(4);
    await search("Unmatched schema field");
    await waitForSolid(() =>
      expect(view.queryByText(t("nav.settingsSearchNoResults"))).not.toBeNull(),
    );
  } finally {
    schema.resolve({ schema: {}, uiHints: {}, version: "ready" });
    retrySchema.resolve({ schema: {}, uiHints: {}, version: "ready" });
    refreshSchema.resolve({ schema: {}, uiHints: {}, version: "ready" });
    config.resolve(configSnapshot({}, "cleanup", "{}"));
    await runtimeConfig.ensureLoaded();
    view.unmount();
    runtimeConfig.dispose();
    runtime.stop();
  }
});

it("updates static search without invalidating the shell when schema read access is unavailable", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => configSnapshot({}, "initial", "{}"));
  const client = createTestGatewayClient(request);
  const hello = gatewayHelloForMethods(["config.schema"], ["operator.pairing"]);
  vi.spyOn(client, "auth", "get").mockReturnValue(hello.auth);
  const { gateway, publish } = createGatewayHarness(client);
  publish(true, client, hello);
  const runtimeConfig = createRuntimeConfigCapability(gateway);
  const { runtime, view, search, shellRevision } = mountSearchSidebar(gateway, runtimeConfig);
  try {
    await waitForSolid(() => expect(view.queryByRole("searchbox")).not.toBeNull());
    const beforeSearch = shellRevision();
    await search("Unmatched schema field");
    await waitForSolid(() =>
      expect(view.queryByText(t("nav.settingsSearchNoResults"))).not.toBeNull(),
    );
    expect(view.queryByText(t("common.loading"))).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(shellRevision()).toBe(beforeSearch);
  } finally {
    view.unmount();
    runtimeConfig.dispose();
    runtime.stop();
  }
});

it("retires prior schema links while replacement connection search is incomplete", async () => {
  const nextConfig = createDeferred<unknown>();
  const nextSchema = createDeferred<unknown>();
  const initialClient = createTestGatewayClient(async (method) =>
    method === "config.get"
      ? configSnapshot({}, "initial", "{}")
      : {
          schema: {
            type: "object",
            properties: {
              gateway: {
                type: "object",
                properties: { port: { type: "number", title: "Census needle" } },
              },
            },
          },
          uiHints: {},
          version: "initial",
        },
  );
  const replacementRequest = vi.fn<GatewayRequestHandler>((method) =>
    method === "config.get" ? nextConfig.promise : nextSchema.promise,
  );
  const replacementClient = createTestGatewayClient(replacementRequest);
  const { gateway, publish } = createGatewayHarness(initialClient);
  const runtimeConfig = createRuntimeConfigCapability(gateway);
  const { runtime, view, search } = mountSearchSidebar(gateway, runtimeConfig);
  const oldLink = () => view.container.querySelector('a[href*="section=gateway"]');
  try {
    await search("Census needle");
    await waitForSolid(() => expect(oldLink(), "initial schema link").not.toBeNull());
    publish(false);
    await waitForSolid(() => expect(oldLink(), "retired schema link").toBeNull());
    expect(view.queryByText(t("nav.settingsSearchNoResults"))).toBeNull();
    expect(view.queryByText(t("common.loading"))).not.toBeNull();
    publish(true, replacementClient);
    await waitForSolid(() => expect(replacementRequest).toHaveBeenCalledWith("config.schema", {}));
    await search("Appearance");
    await waitForSolid(() =>
      expect(view.queryByText("Appearance"), "static search during reconnect").not.toBeNull(),
    );
    await search("Census needle");
    await waitForSolid(() =>
      expect(view.queryByText(t("common.loading")), "replacement schema loading").not.toBeNull(),
    );
    expect(oldLink()).toBeNull();
    expect(view.getByRole<HTMLInputElement>("searchbox").value).toBe("Census needle");
    expect(oldLink()).toBeNull();
    expect(view.queryByText(t("nav.settingsSearchNoResults"))).toBeNull();
    nextSchema.resolve({
      schema: {
        type: "object",
        properties: {
          logging: {
            type: "object",
            properties: { level: { type: "string", title: "Census needle" } },
          },
        },
      },
      uiHints: {},
      version: "replacement",
    });
    await waitForSolid(() =>
      expect(
        view.container.querySelector('a[href*="section=logging"]'),
        "replacement schema link before config",
      ).not.toBeNull(),
    );
    expect(oldLink()).toBeNull();
    await waitForSolid(() => expect(view.queryByText(t("common.loading"))).toBeNull());
    nextConfig.resolve(configSnapshot({}, "replacement", "{}"));
    await runtimeConfig.ensureLoaded();
    expect(
      replacementRequest.mock.calls.filter(([method]) => method === "config.schema"),
    ).toHaveLength(1);
  } finally {
    nextConfig.resolve(configSnapshot({}, "cleanup", "{}"));
    nextSchema.resolve({ schema: {}, uiHints: {}, version: "cleanup" });
    await runtimeConfig.ensureLoaded();
    view.unmount();
    runtimeConfig.dispose();
    runtime.stop();
  }
});

async function setup() {
  const held = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method) => {
    if (method === "config.set") {
      return held.promise;
    }
    return configSnapshot({ count: 1 }, "initial", '{"count":1}');
  });
  const client = createTestGatewayClient(request);
  const { gateway, publish } = createGatewayHarness(client);
  const runtimeConfig = createRuntimeConfigCapability(gateway);
  await runtimeConfig.ensureLoaded();
  runtimeConfig.patchForm(["count"], 2);
  runtimeConfig.state.configAutoSaveStatus = "paused";
  const runtime = bootstrapApplication();
  const lifecycle = new AbortController();
  const router = createRouter({
    routes: [
      definePage({
        id: "appearance",
        path: "/settings/appearance",
        component: () => ({ renderSolid: () => <p>Appearance content</p> }),
      }),
      definePage({
        id: "advanced",
        path: "/settings/advanced",
        component: () => ({ renderSolid: () => <p>Advanced content</p> }),
      }),
    ],
  });
  const context = Object.assign(runtime.context, {
    gateway,
    runtimeConfig,
    router,
    lifecycleAbortSignal: lifecycle.signal,
  });
  const outlet = mountRouterOutlet({ router, retryContext: context });
  await router.navigate("appearance", context);
  const view = mountSolid(() => {
    const owner = new ShellOwner(document.createElement("openclaw-app-shell"), runtime);
    onSettled(() => runtimeConfig.subscribe(() => owner.invalidate()));
    return (
      <ShellSettingsSidebar
        host={owner}
        sidebarProps={{
          presentation: "embed-page",
          activeRouteId: "appearance",
          connectionStatus: null,
          onExit: () => {},
          canAdmin: true,
        }}
      />
    );
  });
  await waitForSolid(() => expect(view.queryByText("Save")).not.toBeNull());
  view.getByText("Save").click();
  await waitForSolid(() => {
    expect(request).toHaveBeenCalledWith("config.set", expect.anything());
    expect(view.queryByText("Saving…")).toBeNull();
  });
  return {
    view,
    request,
    outlet,
    router,
    context,
    publish,
    lifecycle,
    held,
    runtimeConfig,
    async dispose() {
      lifecycle.abort();
      held.resolve({ config: { count: 2 }, hash: "saved" });
      await held.promise.catch(() => undefined);
      flush();
      view.unmount();
      outlet.dispose();
      router.stop();
      runtimeConfig.dispose();
      runtime.stop();
    },
  };
}

it("saves an unconfirmed draft again only after returning to the Gateway that owns it", async () => {
  const page = await setup();
  const { view, publish } = page;
  const button = (label: string) =>
    [...view.container.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === label,
    );
  const other = new GatewayBrowserClient({ url: "ws://other.test.invalid" });
  const otherRequest = vi.fn<GatewayRequestHandler>(async () =>
    configSnapshot({ count: 9 }, "other", '{"count":9}'),
  );
  const stub = createTestGatewayClient(otherRequest);
  other.request = stub.request.bind(stub);
  try {
    publish(true, other);
    await waitForSolid(() => expect(view.container.textContent).toContain("a different Gateway"));
    expect(page.runtimeConfig.state.configForm).toEqual({ count: 2 });
    expect(button("Discard changes")?.disabled).toBe(false);
    expect(button("Retry")).toBeUndefined();
    expect(otherRequest).not.toHaveBeenCalledWith("config.set", expect.anything());

    publish(true, createTestGatewayClient(page.request));
    const saves = () => page.request.mock.calls.filter(([method]) => method === "config.set");
    await waitForSolid(() => expect(saves()).toHaveLength(2), { timeout: 5_000 });
    expect(saves()[1]?.[1]).toEqual(saves()[0]?.[1]);
    expect(otherRequest).not.toHaveBeenCalledWith("config.set", expect.anything());
    expect(button("Retry")).toBeUndefined();
    expect(view.container.textContent).not.toContain("a different Gateway");
    expect(page.runtimeConfig.state.configForm).toEqual({ count: 2 });
  } finally {
    await page.dispose();
  }
});

it("does not send an unconfirmed draft again as another person on the same Gateway", async () => {
  const page = await setup();
  const retry = () =>
    [...page.view.container.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === "Retry",
    );
  const otherPerson = createTestGatewayClient(page.request);
  Object.defineProperty(otherPerson, "recoveryScope", { get: () => "another-person" });
  try {
    page.publish(true, otherPerson);
    await waitForSolid(() => expect(retry()).toBeDefined(), { timeout: 5_000 });
    const saves = () => page.request.mock.calls.filter(([method]) => method === "config.set");
    expect(saves()).toHaveLength(1);
    expect(page.runtimeConfig.state.configForm).toEqual({ count: 2 });
    retry()?.click();
    await waitForSolid(() => expect(saves()).toHaveLength(2));
  } finally {
    await page.dispose();
  }
});

describe("Settings save command lifetime", () => {
  it.each(["route", "connection", "shutdown"] as const)(
    "releases a held Save on %s retirement and consumes its late failure",
    async (retirement) => {
      const page = await setup();
      try {
        if (retirement === "route") {
          await page.router.navigate("advanced", page.context);
          await waitForSolid(() => expect(page.outlet.textContent).toContain("Advanced content"));
        } else if (retirement === "connection") {
          page.publish(false);
        } else {
          page.lifecycle.abort();
        }
        await waitForSolid(() =>
          expect(page.view.container.querySelector('[aria-busy="true"]')).toBeNull(),
        );
        page.held.reject(new Error("Synthetic retired settings save failed"));
        await page.held.promise.catch(() => undefined);
        flush();
        expect(page.view.container.querySelector('[role="alert"]')).toBeNull();
      } finally {
        await page.dispose();
      }
    },
  );
});
