/* @vitest-environment jsdom */

import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import type { ControlUiPlugin } from "../../../../src/plugin-sdk/control-ui.js";
import { loadBundledPluginFacade } from "../../../../src/test-utils/bundled-plugin-public-surface.js";
import { createApplicationConfigCapability } from "../../app/config.ts";
import { configSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import { configServerTransport } from "../../lib/config/config-suite.test-support.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { setPluginEnabled, type PluginCatalogItem } from "../../lib/plugins/index.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import * as controlUiActions from "../../plugins/control-ui-actions.ts";
import { ControlUiPluginRuntime } from "../../plugins/control-ui-runtime.ts";
import { createInertViewHost } from "../../plugins/control-ui-view.test-support.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  mountMemoryPage,
  activeEngine,
  createMemoryTestAddon as addon,
  createMemoryTestDeferred as deferred,
  createMemoryTestEngine as engine,
  createMemoryTestMutationResult as committed,
  addonStatus,
  addonSwitch,
  createMemoryPage as buildPage,
  memoryRoute,
  memoryTabRoute,
  selectEngine,
  toggleAddon,
} from "./memory-page.test-support.tsx";
import type { ConfigRouteData } from "./route-data.ts";

type PageOptions = Parameters<typeof buildPage>[0];
function createPage(
  params: Omit<PageOptions, "configObject"> & Partial<Pick<PageOptions, "configObject">> = {},
) {
  vi.mocked(setPluginEnabled).mockReset();
  const page = buildPage({ configObject: {}, ...params });
  onTestFinished(() => page.element.remove());
  mountMemoryPage(page.element);
  return page;
}

vi.mock("../../lib/plugins/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/plugins/index.ts")>();
  return { ...actual, setPluginEnabled: vi.fn() };
});

function waitText(element: HTMLElement, text: string, present = true) {
  return waitForSolid(() => {
    (present ? expect(element.textContent) : expect(element.textContent).not).toContain(text);
  });
}

function addonCatalog(activeMemory: boolean, memoryWiki: boolean) {
  return [addon("active-memory", activeMemory), addon("memory-wiki", memoryWiki)];
}

function waitAddon(element: HTMLElement, label: string, checked: boolean) {
  return waitForSolid(() => expect(addonSwitch(element, label)?.checked).toBe(checked));
}

function pressTab(element: HTMLElement, tab: string, key = "Enter") {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: key !== "ArrowRight",
  });
  element.querySelector(`#memory-tab-${tab}`)?.dispatchEvent(event);
  return event;
}

it("restores Memory Core at the switched revision if any import fails", async () => {
  const save = deferred<boolean>();
  const patches: unknown[] = [];
  let blocked: "paths" | null = null;
  const deferredWrite = configServerTransport(
    async () => ({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Config saved but deferred",
        details: {
          persistedConfig: {
            hash: "deferred",
            config: patches.length === 2 ? { plugins: { slots: { memory: "knowledge" } } } : {},
          },
          application: { status: "deferred" },
        },
      },
    }),
    () => crypto.randomUUID(),
  );
  deferredWrite.start();
  const { context, element } = buildPage({
    configObject: { plugins: { allow: ["active-memory"] } },
    routeData: memoryTabRoute("overview"),
    agents: [{ id: "main" }, { id: "ember" }],
    selectedAgentId: "ember",
    catalog: [
      engine("memory-core", true),
      { ...engine("knowledge", false), origin: "bundled" },
      { ...addon("active-memory", false), origin: "bundled" },
    ],
    settingsRequest: async (method, params) => {
      if (method === "memory.knowledgeImport.check") {
        return { blocked };
      }
      if (method === "config.patch") {
        patches.push(params);
        if (patches.length === 1 && !(await save.promise)) {
          throw new Error("Write failed");
        }
        if (patches.length === 2 || patches.length === 5) {
          return deferredWrite.request(method, params);
        }
        return { hash: "switched" };
      }
      return {};
    },
  });
  const run = vi
    .fn()
    .mockRejectedValue(
      Object.assign(new Error("Birch can’t read its notes."), { name: "MemoryImportError" }),
    );
  const signal = new AbortController().signal;
  Object.assign(context.runtimeConfig, { canPatch: true });
  context.runtimeConfig.state.configSnapshot = configSnapshot({});
  Object.assign(context.plugins, {
    refresh: async () => {},
    registrations: () => [
      {
        key: "knowledge/import-memory",
        signal,
        host: createInertViewHost(signal),
        value: { placement: "memory", run },
      },
    ],
  });
  onTestFinished(() => element.remove());
  mountMemoryPage(element);
  await waitText(element, "Switch to Knowledge");
  const button = () => element.querySelector<HTMLButtonElement>(".settings-row button")!;
  context.runtimeConfig.state.configSnapshot = configSnapshot({
    gateway: { reload: { mode: "off" } },
  });
  button().click();
  await waitText(element, "needs a restart");
  expect(button()).toBeNull();
  context.runtimeConfig.state.configSnapshot = configSnapshot({}, "with-exclusions");
  element.configObject = {};
  await waitText(element, "Switch to Knowledge");
  blocked = "paths";
  button().click();
  await waitText(element, "extra files or folders");
  expect(button()).toBeNull();
  expect(patches).toHaveLength(0);
  blocked = null;
  context.runtimeConfig.state.configSnapshot = configSnapshot({});
  element.configObject = {};
  await waitText(element, "Switch to Knowledge");
  button().click();
  button().click();
  save.resolve(false);
  await waitText(element, "Couldn’t confirm the switch");
  expect(run).not.toHaveBeenCalled();
  const slots = { memory: "knowledge" };
  expect(patches).toEqual([{ baseHash: "hash-1", raw: JSON.stringify({ plugins: { slots } }) }]);
  context.runtimeConfig.state.configSnapshot = configSnapshot(
    {
      plugins: { entries: { "active-memory": { config: { agents: [] } } } },
    },
    "hash-2",
  );
  button().click();
  await waitText(element, "Memory Core is back on. Knowledge couldn’t start");
  expect(run).not.toHaveBeenCalled();
  expect(patches[1]).toEqual({ baseHash: "hash-2", raw: JSON.stringify({ plugins: { slots } }) });
  expect(patches[2]).toEqual({
    baseHash: "deferred",
    raw: JSON.stringify({ plugins: { slots: { memory: null } } }),
  });
  button().click();
  await waitText(element, "Birch can’t read its notes.");
  await waitText(element, "Couldn’t switch to Knowledge");
  expect(element.textContent).not.toMatch(/restart/i);
  expect(button().textContent?.trim()).toBe("Try again");
  expect(patches[4]).toEqual({
    baseHash: "switched",
    raw: JSON.stringify({ plugins: { slots: { memory: null } } }),
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "ember" }));
  const running = deferred<void>();
  run.mockReturnValueOnce(running.promise);
  button().click();
  await waitForSolid(() => expect(run).toHaveBeenCalledTimes(2));
  context.settingsAgentSelection.set("main");
  element.configObject = { plugins: { slots } };
  running.resolve();
  await waitText(element, "Switching to Knowledge", false);
  expect(patches).toHaveLength(6);
  expect(context.navigate).not.toHaveBeenCalled();
  await waitText(element, "Switch to Knowledge", false);
});

async function createImportPage(
  reply?: (method: string, params: Record<string, unknown>) => Promise<unknown> | undefined,
) {
  const waiting = Promise.withResolvers<unknown>();
  const patches: Array<{ baseHash: string; raw: string }> = [];
  let stored: Record<string, unknown> = {};
  let revision = 1;
  const hash = () => `hash-${revision}`;
  const page = buildPage({
    configObject: stored,
    routeData: memoryTabRoute("overview"),
    agents: [{ id: "main" }, { id: "ember" }],
    methods: [
      "config.get",
      "config.patch",
      "config.schema",
      "plugins.controlUi.list",
      "sessions.create",
      "sessions.list",
      "plugins.sessionAction",
      "chat.send",
      "agent.wait",
    ],
    catalog: [engine("memory-core", true), { ...engine("knowledge", false), origin: "bundled" }],
    settingsRequest: async (method, payload) => {
      const params = asOptionalRecord(payload) ?? {};
      const override = reply?.(method, params);
      if (override) {
        return override;
      }
      if (method === "config.get") {
        return configSnapshot(structuredClone(stored), hash());
      }
      if (method === "config.patch") {
        assert(typeof params.baseHash === "string" && typeof params.raw === "string");
        patches.push({ baseHash: params.baseHash, raw: params.raw });
        if (params.baseHash !== hash()) {
          throw new Error("Config changed since last load");
        }
        const patch = asOptionalRecord(JSON.parse(params.raw));
        assert(patch);
        stored = { ...stored, ...patch };
        revision += 1;
        return { hash: hash() };
      }
      if (method === "config.schema.lookup") {
        return { type: "object" };
      }
      if (method === "config.schema") {
        return { schema: { type: "object", properties: {} }, uiHints: {}, version: "test" };
      }
      if (method === "memory.knowledgeImport.check") {
        return { blocked: null };
      }
      if (method === "plugins.controlUi.list") {
        return {
          revision: "knowledge-test",
          diagnostics: [],
          plugins: [
            {
              pluginId: "knowledge",
              name: "Knowledge",
              revision: "test",
              entryUrl: "/__openclaw__/plugins/control-ui/knowledge/test/index.js",
              styles: [],
            },
          ],
        };
      }
      if (method === "plugins.controlUi.report") {
        return { ok: true };
      }
      if (method === "plugins.sessionAction") {
        return {
          ok: true,
          result:
            params.actionId === "stores_snapshot"
              ? { agents: [{ id: "main", binding: "agent:main" }], stores: [] }
              : { missing: [] },
        };
      }
      if (method === "sessions.create") {
        return { key: "agent:main:dashboard:import", entry: { sessionId: "import-session" } };
      }
      if (method === "sessions.list") {
        return sessionsResult([]);
      }
      if (method === "chat.send") {
        return { runId: "import-run" };
      }
      if (method === "agent.wait") {
        return waiting.promise;
      }
      throw new Error(`Unexpected import request: ${method}`);
    },
  });
  const { context, element } = page;
  const client = context.gateway.snapshot.client;
  assert(client);
  Object.defineProperties(client, {
    gatewayUrl: { configurable: true, value: location.origin.replace(/^http/u, "ws") },
    auth: { configurable: true, get: () => context.gateway.snapshot.hello?.auth ?? null },
  });
  const config = createApplicationConfigCapability({ resourceBasePath: "" });
  const bootstrap = vi.spyOn(config, "refresh").mockResolvedValue(config.current);
  const runtimeConfig = createRuntimeConfigCapability(context.gateway);
  const plugins = new ControlUiPluginRuntime(() => context);
  plugins.loadSettingsView = context.plugins.loadSettingsView;
  Object.assign(context, {
    resourceBasePath: "",
    config,
    runtimeConfig,
    plugins,
    sessions: createTestSessionCapability(context.gateway),
  });
  const { default: knowledge } = await loadBundledPluginFacade<{ default: ControlUiPlugin }>({
    pluginId: "knowledge",
    artifactBasename: "src/control-ui.js",
  });
  const entryUrl = new URL(
    "/__openclaw__/plugins/control-ui/knowledge/test/index.js",
    window.location.href,
  ).href;
  vi.doMock(entryUrl, () => ({ default: knowledge }));
  const action = vi.spyOn(controlUiActions, "runControlUiPluginAction");
  const mutations = vi.spyOn(runtimeConfig, "runExternalMutation");
  const syncConfig = () => {
    const current = currentConfigObject(runtimeConfig.state);
    if (current) {
      element.configObject = current;
    }
  };
  const unsubscribe = runtimeConfig.subscribe(syncConfig);
  onTestFinished(() => {
    element.remove();
    unsubscribe();
    plugins.dispose();
    runtimeConfig.dispose();
    vi.doUnmock(entryUrl);
    action.mockRestore();
    mutations.mockRestore();
    bootstrap.mockRestore();
  });
  await runtimeConfig.ensureLoaded();
  mountMemoryPage(element);
  plugins.start();
  await waitForSolid(() => expect(plugins.registrations("actions")).toHaveLength(1));
  await waitText(element, "Switch to Knowledge");
  const button = element.querySelector<HTMLButtonElement>(".memory-upgrade button");
  assert(button && !button.disabled);
  button.click();
  await waitForSolid(() => expect(action).toHaveBeenCalledOnce());
  const settle = async () => {
    const result = action.mock.results[0];
    assert(result?.type === "return");
    await Promise.allSettled([result.value]);
    await Promise.allSettled(mutations.mock.results.map((entry) => entry.value));
    flush();
  };
  return {
    ...page,
    waiting,
    patches,
    mutations,
    settle,
    runtimeConfig,
    stored: () => stored,
    newerSettings: () => {
      stored = { ...stored, tools: { profile: "minimal" } };
      revision += 1;
    },
  };
}

it.each(["transport", "restart", "missing report", "missing run", "preflight"] as const)(
  "keeps Knowledge and asks for reconciliation after an unconfirmed import: %s",
  async (observation) => {
    let waitCalls = 0;
    const page = await createImportPage((method, params) => {
      if (observation === "transport" && method === "agent.wait" && waitCalls++ === 0) {
        return Promise.resolve({ status: "timeout" });
      }
      if (observation === "missing run" && method === "chat.send") {
        return Promise.resolve({});
      }
      if (
        observation === "preflight" &&
        method === "plugins.sessionAction" &&
        params.actionId === "scribe_preflight"
      ) {
        return Promise.reject(new Error("Preflight reply unavailable"));
      }
      return undefined;
    });
    if (observation !== "missing run" && observation !== "preflight") {
      await waitForSolid(() =>
        expect(page.request.mock.calls.filter(([name]) => name === "agent.wait")).toHaveLength(
          observation === "transport" ? 2 : 1,
        ),
      );
      expect(page.patches).toHaveLength(1);
      expect(page.element.textContent).toContain("Switching to Knowledge");
      if (observation === "transport") {
        page.waiting.reject(new Error("Transport reply unavailable"));
      } else {
        page.waiting.resolve(
          observation === "restart"
            ? { status: "timeout", endedAt: 123, stopReason: "restart" }
            : { status: "ok", endedAt: 123 },
        );
      }
    }
    await page.settle();
    expect(page.patches).toHaveLength(1);
    expect(page.stored()).toEqual({ plugins: { slots: { memory: "knowledge" } } });
    await waitText(page.element, "Couldn’t confirm the import");
    expect(page.context.navigate).not.toHaveBeenCalled();
    expect(page.element.textContent).toContain("Knowledge → Scribes");
    expect(page.element.textContent).not.toContain("Memory Core is back on");
  },
);

it.each(["same-client reconnect", "page teardown"] as const)(
  "does not restore Memory Core for a late wait rejection after %s",
  async (retirement) => {
    const page = await createImportPage();
    await waitForSolid(() =>
      expect(page.request.mock.calls.some(([name]) => name === "agent.wait")).toBe(true),
    );
    const client = page.context.gateway.snapshot.client;
    if (retirement === "page teardown") {
      page.element.remove();
    } else {
      page.setPhase("disconnected");
      page.setPhase("connected");
      await page.runtimeConfig.ensureLoaded();
      expect(page.context.gateway.snapshot.client).toBe(client);
    }
    page.waiting.reject(new Error("Late wait reply unavailable"));
    await page.settle();
    expect(page.patches).toHaveLength(1);
    expect(page.context.navigate).not.toHaveBeenCalled();
    expect(page.stored()).toEqual({ plugins: { slots: { memory: "knowledge" } } });
  },
);

it("rechecks the original switch before dispatching a queued failure restore", async () => {
  const page = await createImportPage();
  await waitForSolid(() =>
    expect(page.request.mock.calls.some(([name]) => name === "agent.wait")).toBe(true),
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const blocker = page.runtimeConfig.runExternalMutation(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  page.waiting.resolve({
    status: "ok",
    endedAt: 123,
    terminalReply: { text: "Scribe status: needs attention — One source could not be read." },
  });
  await waitForSolid(() => expect(page.mutations).toHaveBeenCalledTimes(3));
  page.element.remove();
  release.resolve();
  await blocker;
  await page.settle();
  expect(page.patches).toHaveLength(1);
  expect(page.stored()).toEqual({ plugins: { slots: { memory: "knowledge" } } });
  expect(page.context.navigate).not.toHaveBeenCalled();
});

it.each(["report", "user Stop", "tools", "store", "no agents", "newer settings"] as const)(
  "restores only confirmed import failure and preserves the switched revision: %s",
  async (failure) => {
    const newer = failure === "newer settings";
    const page = await createImportPage((method, params) => {
      if (method !== "plugins.sessionAction") {
        return undefined;
      }
      if (failure === "tools" && params.actionId === "scribe_preflight") {
        return Promise.resolve({ ok: true, result: { missing: ["knowledge_remember"] } });
      }
      if (
        (failure === "store" || failure === "no agents") &&
        params.actionId === "stores_snapshot"
      ) {
        return Promise.resolve({
          ok: true,
          result: {
            agents: failure === "store" ? [{ id: "main", binding: null }] : [],
            stores: [],
          },
        });
      }
      return undefined;
    });
    if (failure === "report" || failure === "user Stop" || newer) {
      await waitForSolid(() =>
        expect(page.request.mock.calls.some(([name]) => name === "agent.wait")).toBe(true),
      );
    }
    if (newer) {
      page.newerSettings();
      await page.runtimeConfig.refresh();
    }
    page.waiting.resolve(
      failure === "user Stop"
        ? { status: "timeout", endedAt: 123, stopReason: "rpc" }
        : {
            status: "ok",
            endedAt: 123,
            terminalReply: {
              text: "Scribe status: needs attention — One source could not be read.",
            },
          },
    );
    await page.settle();
    await waitText(
      page.element,
      newer ? "couldn’t confirm that Memory Core was restored" : "Memory Core is back on",
    );
    expect(page.patches).toEqual([
      { baseHash: "hash-1", raw: JSON.stringify({ plugins: { slots: { memory: "knowledge" } } }) },
      { baseHash: "hash-2", raw: JSON.stringify({ plugins: { slots: { memory: null } } }) },
    ]);
    expect(page.stored()).toEqual(
      newer
        ? { plugins: { slots: { memory: "knowledge" } }, tools: { profile: "minimal" } }
        : { plugins: { slots: { memory: null } } },
    );
    expect(page.context.navigate).not.toHaveBeenCalled();
  },
);

it("defaults to the disabled slot owner and offers Enable even when another engine is enabled", async () => {
  const setEnabled = vi.fn(() => Promise.resolve({}));
  const { element } = createPage({
    catalog: [
      engine("memory-lancedb", true, "Memory LanceDB"),
      engine("memory-core", false, "memory-core"),
    ],
    setEnabled,
  });
  await waitForSolid(() => expect(activeEngine(element)).toBe("memory-core"));
  expect(
    [
      ...(element.querySelector<HTMLSelectElement>("select[aria-label='Memory engine']")?.options ??
        []),
    ].map((option) => option.textContent?.trim()),
  ).toEqual(["OpenClaw Memory", "Memory LanceDB", "Off"]);
  await waitText(element, "This engine is disabled");
  const enable = [...element.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Enable",
  );
  enable?.click();
  await waitForSolid(() => expect(setEnabled).toHaveBeenCalled());
});

it("persists Off and drains its autosave before re-enabling memory", async () => {
  const pendingWrites = deferred<void>();
  const patchForm = vi.fn();
  const setEnabled = vi.fn(() => Promise.resolve({}));
  const { element, runExternalMutation } = createPage({
    configObject: { plugins: { slots: { memory: "memory-lancedb" } } },
    catalog: [engine("memory-core", false), engine("memory-lancedb", true)],
    patchForm,
    waitForPendingWrites: () => pendingWrites.promise,
    setEnabled,
  });
  await waitForSolid(() => expect(activeEngine(element)).toBe("memory-lancedb"));

  selectEngine(element, "");
  expect(patchForm).toHaveBeenCalledWith(["plugins", "slots", "memory"], "none");
  expect(setEnabled).not.toHaveBeenCalled();

  element.configObject = { plugins: { slots: { memory: "none" } } };
  flush();
  expect(activeEngine(element)).toBe("");

  selectEngine(element, "memory-core");
  await waitForSolid(() => expect(runExternalMutation).toHaveBeenCalledOnce());
  expect(setEnabled).not.toHaveBeenCalled();

  pendingWrites.resolve();
  await waitForSolid(() => expect(setEnabled).toHaveBeenCalledOnce());
});

it.each(["connection", "plugin publication"])(
  "drops a catalog completion superseded by %s",
  async (change) => {
    const first = deferred<{ plugins: readonly PluginCatalogItem[] }>();
    const second = deferred<{ plugins: readonly PluginCatalogItem[] }>();
    const { element, setPhase, publishPluginGeneration } = createPage({
      listCatalog: (call) => (call === 0 ? first.promise : second.promise),
    });
    if (change === "connection") {
      setPhase("disconnected");
      setPhase("connected");
    } else {
      publishPluginGeneration(1);
    }
    await waitForSolid(() => expect(addonStatus(element, "Active memory")).toBe("Loading…"));

    second.resolve({ plugins: [addon("active-memory", true)] });
    await waitAddon(element, "Active memory", true);

    first.resolve({ plugins: [addon("active-memory", false)] });
    await first.promise;
    flush();
    expect(addonSwitch(element, "Active memory")?.checked).toBe(true);
  },
);

it("recovers a catalog failure", async () => {
  const recovery = deferred<{ plugins: readonly PluginCatalogItem[] }>();
  const { element, publishPluginGeneration } = createPage({
    listCatalog: (call) =>
      call === 0 ? Promise.reject(new Error("catalog unavailable")) : recovery.promise,
  });
  await waitForSolid(() => expect(addonStatus(element, "Active memory")).toBe("Unknown"));

  publishPluginGeneration(1);
  recovery.resolve({ plugins: [engine("memory-core", true), addon("active-memory", true)] });
  await waitAddon(element, "Active memory", true);
});

it("retains catalog controls during a plugin publication refresh", async () => {
  const refresh = deferred<{ plugins: readonly PluginCatalogItem[] }>();
  const { element, publishPluginGeneration } = createPage({
    listCatalog: (call) =>
      call === 0
        ? Promise.resolve({ plugins: [engine("memory-core", true), addon("active-memory", true)] })
        : refresh.promise,
  });
  await waitAddon(element, "Active memory", true);
  const engineControl = element.querySelector<HTMLSelectElement>(
    "select[aria-label='Memory engine']",
  );
  const addonControl = addonSwitch(element, "Active memory");
  engineControl!.focus();

  publishPluginGeneration(1);
  flush();
  expect(element.querySelector("select[aria-label='Memory engine']")).toBe(engineControl);
  expect(addonSwitch(element, "Active memory")).toBe(addonControl);
  expect(document.activeElement).toBe(engineControl);

  refresh.resolve({ plugins: [engine("memory-core", true), addon("active-memory", false)] });
  await waitAddon(element, "Active memory", false);
  expect(element.querySelector("select[aria-label='Memory engine']")).toBe(engineControl);
  expect(addonSwitch(element, "Active memory")).toBe(addonControl);
});

it("falls back to read-only add-on status rows without operator.admin", async () => {
  const { element } = createPage({
    catalog: [addon("active-memory", true), addon("memory-wiki", false)],
    scopes: ["operator.read"],
  });
  await waitForSolid(() => expect(addonStatus(element, "Active memory")).toBe("Enabled"));
  expect(addonStatus(element, "Memory wiki")).toBe("Disabled");
  expect(addonSwitch(element, "Active memory")).toBeNull();
  expect(addonSwitch(element, "Memory wiki")).toBeNull();
  expect(element.querySelector("a.memory-page__nav-row")?.textContent).toContain("All plugins");
});

it("skips plugins.list and config.schema.lookup without operator.read", async () => {
  const { element, request, lookupSchemaPath, publishPluginGeneration } = createPage({
    catalog: [addon("active-memory", true)],
    scopes: ["operator.sessions.read"],
  });
  await waitForSolid(() => expect(addonStatus(element, "Active memory")).toBe("Unknown"));
  publishPluginGeneration(1);
  flush();
  expect(request.mock.calls.map(([method]) => method)).not.toContain("plugins.list");
  expect(lookupSchemaPath).not.toHaveBeenCalled();
});

it("ignores an older catalog reload from a parallel add-on mutation", async () => {
  const firstReload = deferred<{ plugins: readonly PluginCatalogItem[] }>();
  const secondReload = deferred<{ plugins: readonly PluginCatalogItem[] }>();
  const initial = addonCatalog(true, false);
  const { element, request } = createPage({
    listCatalog: (call) => {
      if (call === 0) {
        return Promise.resolve({ plugins: initial });
      }
      return call === 1 ? firstReload.promise : secondReload.promise;
    },
  });
  await waitAddon(element, "Active memory", true);
  toggleAddon(element, "Active memory", false);
  toggleAddon(element, "Memory wiki", true);
  await waitForSolid(() =>
    expect(request.mock.calls.filter(([method]) => method === "plugins.list")).toHaveLength(3),
  );

  secondReload.resolve({ plugins: addonCatalog(false, true) });
  await waitAddon(element, "Memory wiki", true);

  firstReload.resolve({ plugins: addonCatalog(false, false) });
  await firstReload.promise;
  flush();
  expect(addonSwitch(element, "Memory wiki")?.checked).toBe(true);
});

it("does not let a stale mutation supersede a reconnect catalog reload", async () => {
  const mutation = deferred<unknown>();
  const mutationReload = deferred<{ plugins: readonly PluginCatalogItem[] }>();
  const initial = addonCatalog(true, false);
  const { element, request, setPhase } = createPage({
    listCatalog: (call) =>
      call < 2 ? Promise.resolve({ plugins: initial }) : mutationReload.promise,
    setEnabled: () => mutation.promise,
  });
  await waitAddon(element, "Active memory", true);
  toggleAddon(element, "Active memory", false);
  await waitForSolid(() => expect(setPluginEnabled).toHaveBeenCalledOnce());

  setPhase("disconnected");
  setPhase("connected");
  await waitForSolid(() =>
    expect(request.mock.calls.filter(([method]) => method === "plugins.list")).toHaveLength(2),
  );

  mutation.resolve(committed("active-memory", false));
  await waitForSolid(() =>
    expect(request.mock.calls.filter(([method]) => method === "plugins.list")).toHaveLength(3),
  );

  mutationReload.resolve({ plugins: addonCatalog(false, false) });
  await waitAddon(element, "Active memory", false);
});

it("retains runtime warnings through same-boot reconnects and publications, then clears a new boot", async () => {
  const initial = addonCatalog(true, false);
  const updated = addonCatalog(true, true);
  const warning = "Review memory-wiki settings.";
  let mutations = 0;
  const { element, setPhase, setBootId, publishPluginGeneration } = createPage({
    listCatalog: (call) => Promise.resolve({ plugins: call === 0 ? initial : updated }),
    setEnabled: (pluginId, enabled) =>
      mutations++ === 0
        ? Promise.resolve(committed(pluginId, enabled, [warning]))
        : Promise.reject(new Error("follow-up rejected")),
  });
  await waitAddon(element, "Memory wiki", false);
  toggleAddon(element, "Memory wiki", true);
  await waitText(element, warning);
  expect(element.textContent).toContain("Needs attention");
  await waitAddon(element, "Memory wiki", true);

  await waitForSolid(() =>
    expect(addonSwitch(element, "Memory wiki")?.hasAttribute("disabled")).toBe(false),
  );
  toggleAddon(element, "Memory wiki", false);
  await waitText(element, "follow-up rejected");
  expect(element.textContent).toContain(warning);

  setPhase("disconnected");
  setPhase("connected");
  await waitAddon(element, "Memory wiki", true);
  expect(element.textContent).toContain(warning);
  publishPluginGeneration(2);
  flush();
  expect(element.textContent).toContain(warning);

  setBootId("memory-boot-b");
  await waitText(element, warning, false);
});

it("renders and clears mutation errors on only the affected add-on", async () => {
  const retry = deferred<unknown>();
  let attempts = 0;
  const { element } = createPage({
    catalog: addonCatalog(true, false),
    setEnabled: () =>
      attempts++ === 0 ? Promise.reject(new Error("enablement rejected")) : retry.promise,
  });
  await waitForSolid(() => expect(addonSwitch(element, "Active memory")).not.toBeNull());
  toggleAddon(element, "Active memory", false);
  await waitText(element, "enablement rejected");
  expect(addonSwitch(element, "Active memory")?.checked).toBe(true);
  expect(addonSwitch(element, "Active memory")?.hasAttribute("disabled")).toBe(false);
  expect(element.textContent).toContain("Couldn’t update Active memory. Try again.");
  expect(element.textContent).not.toContain("Couldn’t update Memory wiki. Try again.");

  toggleAddon(element, "Active memory", false);
  await waitText(element, "enablement rejected", false);
  await waitText(element, "Couldn’t update Active memory. Try again.", false);
  retry.resolve(committed("active-memory", false));
});

it("handles Space directly so the browser cannot synthesize a second navigation", async () => {
  const navigate = vi.fn();
  const { element } = createPage({
    catalog: [],
    navigate,
    routeData: memoryTabRoute("overview"),
  });
  const space = pressTab(element, "memories", " ");

  expect(space.defaultPrevented).toBe(true);
  expect(navigate).toHaveBeenCalledExactlyOnceWith("memory", {
    pathname: "/settings/memory/memories",
  });
});

it.each([
  ["/settings/memory?tab=search", "/settings/memory/settings"],
  ["/settings/memory?section=memory", "/settings/memory/settings"],
  ["/settings/memory#config-section-memory", "/settings/memory/settings#config-section-memory"],
] as const)(
  "performs at most one replace for %s and never oscillates back to a query tab",
  async (sourceUrl, expectedUrl) => {
    const replace = vi.fn();
    const navigate = vi.fn();
    const { element } = createPage({
      catalog: [],
      replace,
      navigate,
      routeData: memoryRoute(sourceUrl),
    });
    const refreshRoute = () => {
      for (let cycle = 0; cycle < 3; cycle += 1) {
        element.routeData = { ...element.routeData } as ConfigRouteData;
        flush();
      }
    };
    refreshRoute();
    pressTab(element, "overview", "ArrowRight");
    pressTab(element, "memories", "ArrowRight");

    expect(navigate).not.toHaveBeenCalled();
    const canonical = memoryRoute(expectedUrl);
    const { pathname, search, hash } = canonical;
    expect(replace).toHaveBeenCalledExactlyOnceWith("memory", { pathname, search, hash });

    element.routeData = canonical;
    flush();
    refreshRoute();
    expect(replace).toHaveBeenCalledOnce();
  },
);

it("mounts the presentation for the Settings agent and keeps it through a same-client reconnect", async () => {
  const page = createPage({
    agents: [{ id: "main" }, { id: "research" }],
    selectedAgentId: "research",
    routeData: memoryTabRoute("overview"),
  });
  const { element, settingsViews, setPhase, settingsAgentSelection } = page;
  await waitForSolid(() => expect(settingsViews.at(-1)?.snapshot.agentId).toBe("research"));
  const first = settingsViews.at(-1)!;
  expect(element.querySelectorAll("openclaw-agent-select")).toHaveLength(0);
  settingsAgentSelection.set("main");
  await waitForSolid(() => expect(settingsViews.at(-1)?.snapshot.agentId).toBe("main"));
  expect(first.context.signal.aborted).toBe(true);
  const current = settingsViews.at(-1)!;
  settingsAgentSelection.setScope(null);
  flush();
  expect(settingsViews.at(-1)).toBe(current);
  const epoch = current.snapshot.connectionEpoch;
  setPhase("disconnected");
  flush();
  expect(current.snapshot.connected).toBe(false);
  setPhase("connected");
  await waitForSolid(() => expect(current.snapshot.connected).toBe(true));
  expect(current.snapshot.connectionEpoch).toBeGreaterThan(epoch);
  expect(current.context.signal.aborted).toBe(false);
  expect(settingsViews.at(-1)).toBe(current);
  page.replaceClient();
  expect(current.context.signal.aborted).toBe(true);
  await waitForSolid(() => expect(settingsViews.at(-1)).not.toBe(current));
});

it("passes a replaced pinned engine to a new presentation", async () => {
  const { element, settingsViews } = createPage({
    configObject: { plugins: { slots: { memory: "engine-a" } } },
    catalog: [engine("engine-a", true, "Archive"), engine("engine-b", true, "Archive")],
    routeData: memoryTabRoute("overview"),
  });
  await waitForSolid(() => expect(settingsViews.at(-1)?.snapshot.engine.id).toBe("engine-a"));
  const first = settingsViews.at(-1)!;
  element.configObject = { plugins: { slots: { memory: "engine-b" } } };
  await waitForSolid(() =>
    expect(settingsViews.at(-1)?.snapshot.engine).toMatchObject({
      id: "engine-b",
      label: "Archive (engine-b)",
    }),
  );
  expect(first.context.signal.aborted).toBe(true);
});

it("publishes a completed catalog to the mounted Settings presentation", async () => {
  const catalog = deferred<{ plugins: PluginCatalogItem[] }>();
  const { settingsViews } = createPage({
    configObject: { plugins: { slots: { memory: "synthetic-memory" } } },
    routeData: memoryTabRoute("overview"),
    listCatalog: () => catalog.promise,
  });
  try {
    await waitForSolid(() =>
      expect(settingsViews.at(-1)?.snapshot.engine.availability).toBe("loading"),
    );
    const view = settingsViews.at(-1)!;
    catalog.resolve({ plugins: [] });
    await waitForSolid(() => expect(view.snapshot.engine.availability).toBe("missing"));
    expect(settingsViews.at(-1)).toBe(view);
  } finally {
    catalog.resolve({ plugins: [] });
  }
});

it("redirects a plugin's retired dreams destination to the Memory overview", async () => {
  const navigate = vi.fn();
  const { settingsViews } = createPage({ navigate, routeData: memoryTabRoute("memories") });
  await waitForSolid(() => expect(settingsViews.length).toBeGreaterThan(0));
  settingsViews.at(-1)!.context.navigate("dreams");
  expect(navigate).toHaveBeenCalledExactlyOnceWith("memory", { pathname: "/settings/memory" });
});

it("retires callbacks and pending RPCs when Config admits a same-agent Memory route", async () => {
  const reply = deferred<unknown>();
  const { element, settingsViews } = createPage({
    routeData: memoryRoute("/settings/memory?agent=main&filter=first"),
    settingsRequest: () => reply.promise,
  });
  await waitForSolid(() => expect(settingsViews.length).toBeGreaterThan(0));
  const first = settingsViews.at(-1)!;
  const pending = first.context.request("settings.test");
  element.routeData = memoryRoute("/settings/memory?agent=main&filter=second");
  expect(first.context.signal.aborted).toBe(false);
  flush();
  expect(first.context.signal.aborted).toBe(true);
  expect(() => first.context.navigate("settings")).toThrow();
  reply.resolve("obsolete");
  await expect(pending).rejects.toThrow();
  await waitForSolid(() => expect(settingsViews.at(-1)?.context).not.toBe(first.context));
  expect(settingsViews.at(-1)?.snapshot.agentId).toBe("main");
  expect(settingsViews.at(-1)?.snapshot.routeIntent).toContain("filter=second");
});

it.each([
  { tab: "overview", change: "client" },
  { tab: "memories", change: "method catalog" },
  { tab: "memories", change: "agent" },
] as const)(
  "retires $tab callbacks and pending RPCs synchronously after $change changes",
  async ({ tab, change }) => {
    const pending = deferred<unknown>();
    const fixture = createPage({
      routeData: memoryTabRoute(tab),
      agents: [{ id: "main" }, { id: "research" }],
      methods: ["memory.search", "agents.workspace.get"],
      settingsRequest: () => pending.promise,
    });
    const { element, settingsViews, request } = fixture;
    try {
      await waitForSolid(() => expect(settingsViews.length).toBeGreaterThan(0));
      const old = settingsViews.at(-1)!.context;
      expect(old.props.advertisedMethods).toContain("memory.search");
      const result = old.request("settings.test");
      const invalidate = {
        "method catalog": () => fixture.setMethods(["agents.workspace.get"]),
        agent: () => fixture.settingsAgentSelection.set("research"),
        client: () => fixture.replaceClient(),
      };
      invalidate[change]();
      expect(old.signal.aborted).toBe(true);
      expect(() => old.navigate("settings")).toThrow();
      const dispatches = request.mock.calls.length;
      await expect(old.request("settings.test")).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(dispatches);
      pending.resolve("obsolete");
      await expect(result).rejects.toThrow();
      await waitForSolid(() => expect(settingsViews.at(-1)!.context).not.toBe(old));
    } finally {
      pending.resolve("done");
      element.remove();
    }
  },
);

it.each(["plugin publication", "boot"] as const)(
  "keeps the view after %s but rejects replies to earlier requests",
  async (change) => {
    const pending = deferred<unknown>();
    const settingsRequest = vi
      .fn<(method: string) => Promise<unknown>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue("current");
    const fixture = createPage({
      routeData: memoryTabRoute("memories"),
      methods: ["memory.search", "agents.workspace.get"],
      settingsRequest,
    });
    const { settingsViews } = fixture;
    try {
      await waitForSolid(() => expect(settingsViews.length).toBeGreaterThan(0));
      const view = settingsViews.at(-1)!;
      const result = view.context.request("settings.test");
      if (change === "plugin publication") {
        fixture.publishPluginGeneration(1);
      } else {
        fixture.setBootId("memory-boot-b");
      }
      pending.resolve("obsolete");
      await expect(result).rejects.toThrow("connection changed");
      expect(view.context.signal.aborted).toBe(false);
      expect(settingsViews.at(-1)).toBe(view);
      await expect(view.context.request("settings.test")).resolves.toBe("current");
    } finally {
      pending.resolve("done");
    }
  },
);

it("passes offline state when Overview is activated after disconnecting elsewhere", async () => {
  const { element, settingsViews, setPhase } = createPage();
  setPhase("disconnected");
  element.routeData = memoryTabRoute("overview");
  await waitForSolid(() => expect(settingsViews.at(-1)?.snapshot.connected).toBe(false));
});
