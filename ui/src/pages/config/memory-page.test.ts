/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { settingsViews as memorySettingsViews } from "../../../../extensions/memory-core/browser/index.tsx";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { configSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
import { configServerTransport } from "../../lib/config/config-suite.test-support.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { setPluginEnabled, type PluginCatalogItem } from "../../lib/plugins/index.ts";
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
  let intent: {
    id: string;
    agentId: string;
    baseHash: string;
    restore: null;
    hash?: string;
    rollback?: string;
  } | null = null;
  let persistedSnapshot: ReturnType<typeof configSnapshot> | undefined;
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
      if (method === "memory.knowledgeImport.state") {
        const p = params as {
          operation: string;
          baseHash: string;
          agentId: string;
          hash: string;
          reason: string;
          rollback?: boolean;
        };
        if (p.operation === "prepare") {
          intent ??= {
            id: "switch-attempt",
            baseHash: p.baseHash,
            agentId: p.agentId,
            restore: null,
          };
        } else if (p.operation === "saved" && intent) {
          intent = { ...intent, hash: intent.hash ?? p.hash };
        } else if (p.operation === "rollback" && intent?.hash) {
          intent = { ...intent, rollback: intent.rollback ?? p.reason };
        } else if (p.operation === "finish") {
          expect(p.rollback === true).toBe(Boolean(intent?.rollback));
          intent = null;
        }
        return { intent };
      }
      if (method === "memory.knowledgeImport.check") {
        return { blocked };
      }
      if (method === "config.patch") {
        patches.push(params);
        if (patches.length === 1 && !(await save.promise)) {
          throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "Write failed" });
        }
        const config = JSON.parse(context.runtimeConfig.state.configSnapshot?.raw ?? "{}");
        config.plugins ??= {};
        config.plugins.slots ??= {};
        const memory = JSON.parse((params as { raw: string }).raw).plugins.slots.memory;
        if (memory === null) {
          delete config.plugins.slots.memory;
        } else {
          config.plugins.slots.memory = memory;
        }
        persistedSnapshot = configSnapshot(
          config,
          patches.length === 2 || patches.length === 5 ? "deferred" : "switched",
        );
        if (patches.length === 2 || patches.length === 5) {
          return deferredWrite.request(method, params);
        }
        return { hash: "switched" };
      }
      return {};
    },
    refresh: async () => {
      if (persistedSnapshot) {
        context.runtimeConfig.state.configSnapshot = persistedSnapshot;
        persistedSnapshot = undefined;
      }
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

it.each(["overview", "memories", "failed-import"] as const)(
  "resumes after losing the save acknowledgment without overwriting newer settings (%s)",
  async (panel) => {
    const saved = deferred<void>();
    const finished = Promise.withResolvers<void>();
    const search = deferred<unknown>();
    let intent: {
      id: string;
      agentId: string;
      baseHash: string;
      restore: null;
      hash?: string;
      rollback?: string;
    } | null = null;
    let switched = false;
    let completed = false;
    const patches: unknown[] = [];
    let holdStateRead: (() => Promise<unknown>) | undefined;
    const run = vi.fn((_input: { agentId: string }) => finished.promise);
    const settingsRequest: PageOptions["settingsRequest"] = async (method, params) => {
      if (method === "memory.knowledgeImport.check") {
        return { blocked: null };
      }
      if (method === "memory.knowledgeImport.state") {
        const p = params as {
          operation: string;
          agentId: string;
          baseHash: string;
          reason?: string;
          rollback?: boolean;
        };
        if (p.operation === "read" && holdStateRead) {
          return holdStateRead();
        }
        if (p.operation === "prepare") {
          intent = { id: "switch-resume", agentId: p.agentId, baseHash: p.baseHash, restore: null };
        } else if (p.operation === "rollback" && intent && p.reason) {
          intent = { ...intent, rollback: intent.rollback ?? p.reason };
        } else if (p.operation === "finish") {
          expect(p.rollback === true).toBe(Boolean(intent?.rollback));
          intent = null;
          completed = true;
        }
        return { intent };
      }
      if (method === "config.patch") {
        patches.push(params);
        await saved.promise;
        switched = true;
        return { hash: "switched" };
      }
      if (method === "doctor.memory.status") {
        return {
          agentId: "ember",
          provider: "knowledge",
          embedding: { ok: false, checked: false },
          health: {
            status: "ready",
            message: completed
              ? "Your saved memories are ready to search."
              : "This agent's store is created on first authorized use.",
          },
        };
      }
      if (method === "memory.search") {
        return search.promise;
      }
      throw new Error(method);
    };
    const open = () => {
      const config = switched ? { plugins: { slots: { memory: "knowledge" } } } : {};
      const page = buildPage({
        configObject: config,
        routeData: memoryTabRoute("overview"),
        agents: [{ id: "ember" }],
        selectedAgentId: "ember",
        methods: ["memory.search"],
        listCatalog: async () => ({
          plugins: [
            engine("memory-core", !switched),
            { ...engine("knowledge", switched), origin: "bundled" },
          ],
        }),
        setEnabled: async (pluginId, enabled) => {
          switched = pluginId !== "memory-core" || !enabled;
          if (!switched) {
            page.context.runtimeConfig.state.configSnapshot = configSnapshot({}, "before");
            page.element.configObject = {};
          }
          return committed(pluginId, enabled);
        },
        settingsRequest,
      });
      Object.assign(page.context.runtimeConfig, { canPatch: true });
      page.context.runtimeConfig.state.configSnapshot = configSnapshot(
        config,
        switched ? "switched" : "before",
      );
      const signal = new AbortController().signal;
      Object.assign(page.context.plugins, {
        refresh: async () => {},
        registrations: () => [
          {
            key: "knowledge/import-memory",
            signal,
            host: createInertViewHost(signal),
            value: { placement: "memory", run },
          },
        ],
        async loadSettingsView(placement: { panel: string }, viewSignal: AbortSignal) {
          return {
            signal: viewSignal,
            view: memorySettingsViews.find((view) => view.placement.panel === placement.panel)!,
            dispose() {},
          };
        },
      });
      onTestFinished(() => page.element.remove());
      mountMemoryPage(page.element);
      return page;
    };
    const first = open();
    await waitText(first.element, "Switch to Knowledge");
    first.element.querySelector<HTMLButtonElement>(".settings-row button")!.click();
    await waitForSolid(() => expect(patches).toHaveLength(1));
    expect(intent).toMatchObject({ id: "switch-resume", baseHash: "before", agentId: "ember" });
    first.element.remove();
    saved.resolve();
    await waitForSolid(() => expect(switched).toBe(true));
    expect(run).not.toHaveBeenCalled();
    const reopened = open();
    await waitForSolid(() =>
      expect(run.mock.calls.map(([input]) => input.agentId)).toEqual(["ember"]),
    );
    await waitText(reopened.element, "This agent's store is created on first authorized use.");
    if (panel === "memories") {
      reopened.element.routeData = memoryTabRoute("memories");
      await waitForSolid(() =>
        expect(reopened.element.querySelector("#memory-search-input")).not.toBeNull(),
      );
      const input = reopened.element.querySelector<HTMLInputElement>("#memory-search-input")!;
      input.value = "reviews";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      flush();
      input.form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
      await waitForSolid(() =>
        expect(reopened.request).toHaveBeenCalledWith("memory.search", {
          agentId: "ember",
          query: "reviews",
        }),
      );
    }
    if (panel === "failed-import") {
      finished.reject(
        Object.assign(new Error("Birch can’t read its notes."), { name: "MemoryImportError" }),
      );
      await waitText(reopened.element, "open the Settings tab and choose OpenClaw Memory");
      expect(intent).toMatchObject({ id: "switch-resume", baseHash: "before" });
      expect(intent).not.toHaveProperty("hash");
      expect(completed).toBe(false);
      expect(patches).toHaveLength(1);
      reopened.element.routeData = memoryTabRoute("settings");
      await waitForSolid(() => expect(activeEngine(reopened.element)).toBe("knowledge"));
      const pendingRead = deferred<unknown>();
      let readStarted = false;
      holdStateRead = () => {
        readStarted = true;
        return pendingRead.promise;
      };
      onTestFinished(() => pendingRead.resolve({ intent }));
      selectEngine(reopened.element, "memory-core");
      await waitForSolid(() => {
        expect(setPluginEnabled).toHaveBeenCalledWith(
          reopened.context.gateway.snapshot.client,
          "memory-core",
          true,
        );
        expect(activeEngine(reopened.element)).toBe("memory-core");
        expect(
          reopened.element
            .querySelector("select[aria-label='Memory engine']")
            ?.getAttribute("aria-busy"),
        ).not.toBe("true");
      });
      expect(reopened.element.textContent).not.toContain("This engine is disabled");
      expect(reopened.context.runtimeConfig.state.configSnapshot?.hash).toBe("before");
      await waitForSolid(() => expect(readStarted).toBe(true));
      expect(intent).not.toBeNull();
      expect(completed).toBe(false);
      reopened.element.remove();
      holdStateRead = undefined;
      pendingRead.resolve({ intent });
      const returned = open();
      await waitForSolid(() => expect(completed || patches.length > 1).toBe(true));
      expect(patches).toHaveLength(1);
      expect(run.mock.calls.map(([input]) => input.agentId)).toEqual(["ember"]);
      expect(intent).toBeNull();
      expect(completed).toBe(true);
      expect(switched).toBe(false);
      expect(returned.context.runtimeConfig.state.configSnapshot?.hash).toBe("before");
      await waitText(returned.element, "Memory Core is back on. Birch can’t read its notes.");
      returned.element.routeData = memoryTabRoute("settings");
      await waitForSolid(() => expect(activeEngine(returned.element)).toBe("memory-core"));
      expect(returned.element.textContent).not.toContain("This engine is disabled");
      expect(returned.context.navigate).not.toHaveBeenCalled();
      return;
    }
    finished.resolve();
    await waitForSolid(() => expect(completed).toBe(true));
    await waitText(reopened.element, "Switching to Knowledge", false);
    if (panel === "overview") {
      await waitText(reopened.element, "Your saved memories are ready to search.");
      expect(reopened.element.textContent).not.toContain(
        "This agent's store is created on first authorized use.",
      );
    } else {
      search.resolve({
        agentId: "ember",
        provider: "knowledge",
        searchMode: "fts-only",
        results: [
          {
            path: "memory/preferences.md",
            startLine: 1,
            endLine: 1,
            score: 1,
            source: "memory",
            snippet: "Juniper prefers concise reviews.",
          },
        ],
      });
      await waitText(reopened.element, "Juniper prefers concise reviews.");
      expect(
        reopened.request.mock.calls.filter(([method]) => method === "memory.search"),
      ).toHaveLength(1);
    }
    expect(patches).toHaveLength(1);
    expect(intent).toBeNull();
    expect(reopened.context.navigate).not.toHaveBeenCalled();
  },
);

it.each(["not-applied", "already-applied"] as const)(
  "resumes a failed import rollback after closing before restoration settles (%s)",
  async (restorationState) => {
    const restoration = Promise.withResolvers<unknown>();
    let intent: {
      id: string;
      agentId: string;
      baseHash: string;
      hash: string;
      restore: null;
      rollback?: string;
    } | null = {
      id: "switch-rollback",
      agentId: "ember",
      baseHash: "before",
      hash: "switched",
      restore: null,
    };
    const patches: unknown[] = [];
    const reason = "Birch can’t read its notes.";
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error(reason), { name: "MemoryImportError" }))
      .mockResolvedValue(undefined);
    let restored = false;
    const open = () => {
      const config = restored ? {} : { plugins: { slots: { memory: "knowledge" } } };
      const page = buildPage({
        configObject: config,
        routeData: memoryTabRoute("overview"),
        agents: [{ id: "ember" }],
        selectedAgentId: "ember",
        catalog: [
          engine("memory-core", restored),
          { ...engine("knowledge", !restored), origin: "bundled" },
        ],
        settingsRequest: async (method, params) => {
          if (method === "memory.knowledgeImport.state") {
            const p = params as { operation: string; reason: string; rollback?: boolean };
            if (p.operation === "rollback" && intent) {
              intent = { ...intent, rollback: intent.rollback ?? p.reason };
            } else if (p.operation === "finish") {
              expect(p.rollback === true).toBe(Boolean(intent?.rollback));
              intent = null;
            }
            return { intent };
          }
          if (method === "config.patch") {
            patches.push(params);
            return patches.length === 1 ? restoration.promise : { hash: "before" };
          }
          throw new Error(method);
        },
      });
      Object.assign(page.context.runtimeConfig, { canPatch: true });
      page.context.runtimeConfig.state.configSnapshot = configSnapshot(
        config,
        restored ? "before" : "switched",
      );
      const signal = new AbortController().signal;
      Object.assign(page.context.plugins, {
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
      onTestFinished(() => page.element.remove());
      mountMemoryPage(page.element);
      return page;
    };
    const first = open();
    await waitForSolid(() => expect(patches).toHaveLength(1));
    expect(intent).toMatchObject({ id: "switch-rollback", hash: "switched" });
    first.element.remove();
    if (restorationState === "already-applied") {
      restored = true;
      restoration.resolve({ hash: "before" });
    } else {
      restoration.reject(new Error("Connection closed before restoration"));
    }
    const reopened = open();
    await waitForSolid(() => expect(intent).toBeNull());
    expect(run.mock.calls.map(([input]) => input.agentId)).toEqual(["ember"]);
    await waitText(reopened.element, "Memory Core is back on. Birch can’t read its notes.");
    const patch = {
      baseHash: "switched",
      raw: JSON.stringify({ plugins: { slots: { memory: null } } }),
    };
    expect(patches).toEqual(restored ? [patch] : [patch, patch]);
    expect(intent).toBeNull();
  },
);

it("continues a stale forward save in the same visit without losing its intent", async () => {
  const winningSave = Promise.withResolvers<{ hash: string }>();
  const staleSave = Promise.withResolvers<never>();
  const imported = Promise.withResolvers<void>();
  onTestFinished(() => imported.resolve());
  let intent: { id: string; agentId: string; baseHash: string; restore: null } | null = null;
  let switched = false;
  const patches: unknown[] = [];
  const run = vi.fn().mockReturnValue(imported.promise);
  const settingsRequest: PageOptions["settingsRequest"] = async (method, params) => {
    if (method === "memory.knowledgeImport.check") {
      return { blocked: null };
    }
    if (method === "memory.knowledgeImport.state") {
      const p = params as { operation: string; agentId: string; baseHash: string };
      if (p.operation === "prepare") {
        intent ??= {
          id: "switch-two-tabs",
          agentId: p.agentId,
          baseHash: p.baseHash,
          restore: null,
        };
      } else if (p.operation === "finish") {
        intent = null;
      }
      return { intent };
    }
    if (method === "config.patch") {
      patches.push(params);
      return patches.length === 1 ? winningSave.promise : staleSave.promise;
    }
    throw new Error(method);
  };
  const config = () => (switched ? { plugins: { slots: { memory: "knowledge" } } } : {});
  const snapshot = () => configSnapshot(config(), switched ? "switched" : "before");
  const open = () => {
    const page = buildPage({
      configObject: config(),
      routeData: memoryTabRoute("overview"),
      agents: [{ id: "ember" }],
      selectedAgentId: "ember",
      catalog: [
        engine("memory-core", !switched),
        { ...engine("knowledge", switched), origin: "bundled" },
      ],
      settingsRequest,
      refresh: async () => {
        page.context.runtimeConfig.state.configSnapshot = snapshot();
      },
    });
    Object.assign(page.context.runtimeConfig, { canPatch: true });
    page.context.runtimeConfig.state.configSnapshot = snapshot();
    const signal = new AbortController().signal;
    Object.assign(page.context.plugins, {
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
    onTestFinished(() => page.element.remove());
    mountMemoryPage(page.element);
    return page;
  };
  const winning = open();
  await waitText(winning.element, "Switch to Knowledge");
  winning.element.querySelector<HTMLButtonElement>(".settings-row button")!.click();
  await waitForSolid(() => expect(patches).toHaveLength(1));
  const losing = open();
  await waitForSolid(() => expect(patches).toHaveLength(2));
  switched = true;
  staleSave.reject(
    new GatewayRequestError({
      code: "INVALID_REQUEST",
      message: "config changed since last load; re-run config.get and retry",
    }),
  );
  await waitForSolid(() =>
    expect(
      run.mock.calls.length > 0 ||
        losing.element.textContent?.includes("Couldn’t confirm the switch"),
    ).toBe(true),
  );
  expect(run.mock.calls.length).toBe(1);
  expect(run.mock.calls.map(([input]) => input.agentId)).toEqual(["ember"]);
  expect(intent).toMatchObject({ id: "switch-two-tabs", baseHash: "before" });
  expect(losing.context.runtimeConfig.state.configSnapshot).toMatchObject({ hash: "switched" });
  expect(losing.request).toHaveBeenLastCalledWith("memory.knowledgeImport.state", {
    operation: "read",
  });
  expect(intent).not.toHaveProperty("hash");
  await waitText(losing.element, "Switching to Knowledge");
  winning.element.remove();
  winningSave.resolve({ hash: "switched" });
  await winning.runExternalMutation.mock.results[0]!.value;
  expect(winning.request).not.toHaveBeenCalledWith("memory.knowledgeImport.state", {
    operation: "saved",
    id: "switch-two-tabs",
    hash: "switched",
  });
  expect(intent).toMatchObject({ id: "switch-two-tabs", baseHash: "before" });
  expect(intent).not.toHaveProperty("hash");
  imported.resolve();
  await waitForSolid(() => expect(intent).toBeNull());
  await waitText(losing.element, "Switching to Knowledge", false);
  expect(run.mock.calls.map(([input]) => input.agentId)).toEqual(["ember"]);
  expect(losing.context.runtimeConfig.refresh).toHaveBeenCalledOnce();
  expect(losing.element.textContent).not.toContain("Couldn’t confirm the switch");
  const patch = {
    baseHash: "before",
    raw: JSON.stringify({ plugins: { slots: { memory: "knowledge" } } }),
  };
  expect(patches).toEqual([patch, patch]);
  expect(losing.context.navigate).not.toHaveBeenCalled();
});

it.each([
  {
    scenario: "newer memory settings",
    config: { plugins: { slots: { memory: "none" } } },
    currentHash: "newer",
    savedHash: undefined,
  },
  {
    scenario: "the original settings after a confirmed switch",
    config: {},
    currentHash: "before",
    savedHash: "switched",
  },
  {
    scenario: "Knowledge saved by another tab",
    config: { plugins: { slots: { memory: "knowledge" } } },
    currentHash: "switched",
    savedHash: "switched",
    cachedConfig: {},
    cachedHash: "before",
    imports: true,
  },
  {
    scenario: "Memory Core selected after the cached Knowledge snapshot",
    config: {},
    currentHash: "newer",
    savedHash: "switched",
    cachedConfig: { plugins: { slots: { memory: "knowledge" } } },
    cachedHash: "switched",
  },
  {
    scenario: "an unavailable refresh of the cached Knowledge snapshot",
    config: {},
    currentHash: "newer",
    savedHash: "switched",
    cachedConfig: { plugins: { slots: { memory: "knowledge" } } },
    cachedHash: "switched",
    refreshFails: true,
  },
])(
  "does not replay a pending switch over $scenario",
  async ({
    config,
    currentHash,
    savedHash,
    cachedConfig = config,
    cachedHash = currentHash,
    imports = false,
    refreshFails = false,
  }) => {
    const prepared = {
      id: "switch-resume",
      agentId: "ember",
      baseHash: "before",
      restore: null,
      hash: savedHash,
    };
    let pending: typeof prepared | null = prepared;
    const read = Promise.withResolvers<ReturnType<typeof configSnapshot>>();
    const run = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn(() => Promise.resolve());
    const page = buildPage({
      configObject: cachedConfig,
      routeData: memoryTabRoute("overview"),
      agents: [{ id: "ember" }],
      selectedAgentId: "ember",
      catalog: [engine("memory-core", true), { ...engine("knowledge", false), origin: "bundled" }],
      methods: ["config.get", "config.patch", "config.schema"],
      settingsRequest: async (method, params) => {
        if (method === "memory.knowledgeImport.state") {
          if ((params as { operation: string }).operation === "finish") {
            pending = null;
          }
          return { intent: pending };
        }
        if (method === "config.get") {
          return read.promise;
        }
        if (method === "config.schema") {
          return { schema: { type: "object" }, uiHints: {}, version: "test" };
        }
        throw new Error(method);
      },
    });
    const runtimeConfig = createRuntimeConfigCapability(page.context.gateway);
    runtimeConfig.state.configSnapshot = configSnapshot(cachedConfig, cachedHash);
    Object.assign(page.context, { runtimeConfig });
    const signal = new AbortController().signal;
    Object.assign(page.context.plugins, {
      refresh,
      registrations: () => [
        {
          key: "knowledge/import-memory",
          signal,
          host: createInertViewHost(signal),
          value: { placement: "memory", run },
        },
      ],
    });
    onTestFinished(() => {
      page.element.remove();
      runtimeConfig.dispose();
      read.resolve(configSnapshot(config, currentHash));
    });
    mountMemoryPage(page.element);
    await waitForSolid(() => expect(page.request).toHaveBeenCalledWith("config.get", {}));
    await waitText(page.element, "Switching to Knowledge");
    if (refreshFails) {
      read.reject(new Error("Config refresh unavailable"));
    } else {
      read.resolve(configSnapshot(config, currentHash));
    }
    await waitText(page.element, "Switching to Knowledge", false);
    if (refreshFails) {
      expect(runtimeConfig.state.configReadFailed).toBe(true);
      expect(runtimeConfig.state.configSnapshot?.hash).toBe(cachedHash);
      expect(pending).toEqual(prepared);
      await waitText(page.element, "Couldn’t confirm the switch");
    } else {
      expect(pending).toBeNull();
      expect(runtimeConfig.state.configSnapshot).toMatchObject({ config, hash: currentHash });
    }
    expect(page.request.mock.calls.filter(([method]) => method === "config.get")).toHaveLength(1);
    expect(page.request.mock.calls.map(([method]) => method)).not.toContain("config.patch");
    if (imports) {
      expect(run.mock.calls.map(([input]) => input.agentId)).toEqual(["ember"]);
      expect(refresh).toHaveBeenCalledOnce();
    } else {
      expect(run.mock.calls.length).toBe(0);
      expect(refresh).not.toHaveBeenCalled();
    }
    if (!imports && !refreshFails) {
      await waitText(page.element, "Your newer settings were left unchanged.");
    }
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
