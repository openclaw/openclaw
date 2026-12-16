/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { configSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
import { configServerTransport } from "../../lib/config/config-suite.test-support.ts";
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

function dreamingInput(element: HTMLElement) {
  const input = element.querySelector<HTMLInputElement>('input[aria-label="Schedule (cron)"]');
  if (!input) {
    throw new Error("Missing Schedule (cron)");
  }
  return input;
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
            config: { plugins: { slots: { memory: "knowledge" } } },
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
        if (patches.length === 2) {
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
  await waitText(element, "Knowledge couldn’t start");
  expect(run).not.toHaveBeenCalled();
  expect(patches[1]).toEqual({ baseHash: "hash-2", raw: JSON.stringify({ plugins: { slots } }) });
  expect(patches[2]).toEqual({
    baseHash: "deferred",
    raw: JSON.stringify({ plugins: { slots: { memory: null } } }),
  });
  button().click();
  await waitText(element, "Memory Core is back on. Birch can’t read its notes.");
  await waitText(element, "Couldn’t switch to Knowledge");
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

it("recovers a catalog failure without replacing the Dreaming draft", async () => {
  const recovery = deferred<{ plugins: readonly PluginCatalogItem[] }>();
  const { element, publishPluginGeneration } = createPage({
    listCatalog: (call) =>
      call === 0 ? Promise.reject(new Error("catalog unavailable")) : recovery.promise,
  });
  const frequency = dreamingInput(element);
  frequency.value = "0 4 * * *";
  frequency.focus();
  await waitForSolid(() => expect(addonStatus(element, "Active memory")).toBe("Unknown"));
  expect(dreamingInput(element)).toBe(frequency);
  expect(frequency.value).toBe("0 4 * * *");

  publishPluginGeneration(1);
  recovery.resolve({ plugins: [engine("memory-core", true), addon("active-memory", true)] });
  await waitAddon(element, "Active memory", true);
  expect(dreamingInput(element)).toBe(frequency);
  expect(frequency.value).toBe("0 4 * * *");
  expect(document.activeElement).toBe(frequency);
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

it("keeps Dreams empty when no configured agent is available", async () => {
  const { element } = createPage({
    agents: [],
    routeData: memoryTabRoute("dreams"),
  });
  expect(element.querySelector("openclaw-agent-memory-panel")).toBeNull();
  expect(element.querySelector("openclaw-agent-select")).toBeNull();
  expect(element.textContent).not.toContain("Schedule (cron)");
});

it("keeps Dreaming off at startup and drops a confirmation when memory turns off", async () => {
  const { element, context } = createPage({
    routeData: memoryTabRoute("dreams"),
    methods: ["config.patch"],
    bootstrapConfig: { plugins: { slots: { memory: "memory-core" } } },
  });
  const toggle = await waitForSolid(() => {
    const input = element.querySelector<HTMLInputElement>("[role='switch']");
    expect(input?.checked).toBe(false);
    return input!;
  });
  toggle.click();
  await waitForSolid(() => expect(element.querySelector("openclaw-modal-dialog")).not.toBeNull());
  const off = { plugins: { slots: { memory: "none" } } };
  context.runtimeConfig.state.configSnapshot = configSnapshot(off);
  element.configObject = off;
  await waitForSolid(() => expect(element.querySelector("openclaw-modal-dialog")).toBeNull());
});

it("keeps live Dreaming status and refresh without offering an unsupported switch", async () => {
  const diary = deferred<{ found: false }>();
  let holdDiary = false;
  const saved = { plugins: { slots: { memory: "knowledge" } } };
  const { element, context, publishPluginGeneration, setPhase } = buildPage({
    configObject: {},
    routeData: memoryTabRoute("dreams"),
    methods: ["doctor.memory.status", "doctor.memory.dreamDiary", "config.patch"],
    settingsRequest: async (method) =>
      method === "doctor.memory.status"
        ? { dreaming: { enabled: true, timezone: "Europe/Vienna" } }
        : method === "doctor.memory.dreamDiary" && holdDiary
          ? diary.promise
          : {},
  });
  onTestFinished(() => element.remove());
  context.runtimeConfig.patch = vi.fn(async () => true);
  const firstRead = deferred<null>();
  const lookup = vi.mocked(context.runtimeConfig.lookupSchemaPath);
  const supported = { schema: { additionalProperties: false }, children: [{ key: "dreaming" }] };
  lookup.mockReturnValueOnce(firstRead.promise).mockResolvedValue(supported);
  context.runtimeConfig.state.configSnapshot = configSnapshot(saved);
  mountMemoryPage(element);
  await waitText(element, "Europe/Vienna");
  expect(
    lookup.mock.calls.filter(([path]) => path === "plugins.entries.knowledge.config"),
  ).toHaveLength(1);
  expect(element.querySelector("[role='switch']")).toBeNull();
  expect(element.querySelector("button[aria-label='Refresh']")).not.toBeNull();
  firstRead.resolve(null);
  await firstRead.promise;
  flush();
  expect(element.querySelector("[role='switch']")).toBeNull();
  setPhase("disconnected");
  setPhase("connected");
  const toggle = await waitForSolid(() => {
    const control = element.querySelector<HTMLInputElement>("[role='switch']");
    expect(control?.disabled).toBe(false);
    return control!;
  });
  toggle.click();
  await waitForSolid(() => expect(element.querySelector("openclaw-modal-dialog")).not.toBeNull());
  const recheck = deferred<Awaited<ReturnType<typeof context.runtimeConfig.lookupSchemaPath>>>();
  lookup.mockImplementationOnce(() => recheck.promise);
  const reads = lookup.mock.calls.length;
  publishPluginGeneration(2);
  await waitForSolid(() => expect(lookup.mock.calls.length).toBeGreaterThan(reads));
  expect(element.querySelector("[role='switch']")).toBe(toggle);
  recheck.resolve(supported);
  await waitForSolid(() => {
    expect(element.querySelector("[role='switch']")).toBe(toggle);
    expect(element.querySelector("openclaw-modal-dialog")).not.toBeNull();
  });
  lookup.mockRejectedValueOnce(new Error("Disconnected"));
  publishPluginGeneration(3);
  const confirmButton = () =>
    waitForSolid(() => {
      const button = element.querySelector<HTMLButtonElement>(
        ".oc-dialog__footer button:last-child",
      );
      expect(button?.disabled).toBe(false);
      return button!;
    });
  await waitForSolid(() => expect(element.querySelector("[role='switch']")).toBeNull());
  (await confirmButton()).click();
  await waitForSolid(() => expect(element.querySelector("openclaw-modal-dialog")).toBeNull());
  expect(context.runtimeConfig.patch).toHaveBeenCalledOnce();
  const refresh = element.querySelector<HTMLButtonElement>("button[aria-label='Refresh']")!;
  holdDiary = true;
  refresh.focus();
  refresh.click();
  await waitForSolid(() => expect(refresh.getAttribute("aria-busy")).toBe("true"));
  expect(refresh.disabled).toBe(false);
  expect(document.activeElement).toBe(refresh);
  diary.resolve({ found: false });
  await waitForSolid(() => expect(element.querySelector("[role='switch']")).not.toBeNull());
  expect(document.activeElement).toBe(refresh);

  element.querySelector<HTMLInputElement>("[role='switch']")!.click();
  const saveLookup = deferred<typeof supported>();
  lookup.mockReturnValueOnce(saveLookup.promise);
  const beforeSave = lookup.mock.calls.length;
  (await confirmButton()).click();
  await waitForSolid(() => expect(lookup.mock.calls.length).toBeGreaterThan(beforeSave));
  lookup.mockResolvedValueOnce({ schema: { additionalProperties: false }, children: [] });
  publishPluginGeneration(4);
  await waitForSolid(() => expect(element.querySelector("[role='switch']")).toBeNull());
  expect(element.textContent).toContain("Europe/Vienna");
  expect(element.querySelector("openclaw-modal-dialog")).toBeNull();
  publishPluginGeneration(5);
  await waitForSolid(() => expect(element.querySelector("[role='switch']")).not.toBeNull());
  element.querySelector<HTMLInputElement>("[role='switch']")!.click();
  const nextConfirm = await confirmButton();
  saveLookup.resolve(supported);
  await saveLookup.promise;
  expect(await confirmButton()).toBe(nextConfirm);
  expect(context.runtimeConfig.patch).toHaveBeenCalledOnce();
  expect(element.querySelector(".oc-dialog [role='alert']")).toBeNull();
});

it("loads each Dreams target once when the existing agent key changes", async () => {
  const { element, request, settingsAgentSelection } = createPage({
    agents: [{ id: "main" }, { id: "support" }],
    selectedAgentId: "main",
    routeData: memoryTabRoute("dreams"),
    methods: ["doctor.memory.status", "doctor.memory.dreamDiary"],
    settingsRequest: async (method) =>
      method === "doctor.memory.status" ? { dreaming: null } : { found: false, path: "DREAMS.md" },
  });
  const memoryCalls = () =>
    request.mock.calls.filter(
      ([method]) => method === "doctor.memory.status" || method === "doctor.memory.dreamDiary",
    );
  await waitForSolid(() => expect(memoryCalls()).toHaveLength(2));
  const originalPanel = element.querySelector("openclaw-agent-memory-panel");
  expect(originalPanel).not.toBeNull();

  settingsAgentSelection.set("support");
  await waitForSolid(() => expect(memoryCalls()).toHaveLength(4));
  expect(element.querySelector("openclaw-agent-memory-panel")).not.toBe(originalPanel);
  for (const agentId of ["main", "support"]) {
    expect(memoryCalls()).toEqual(
      expect.arrayContaining([
        ["doctor.memory.status", { agentId }],
        ["doctor.memory.dreamDiary", { agentId }],
      ]),
    );
  }
});

it("handles Space directly so the browser cannot synthesize a second navigation", async () => {
  const navigate = vi.fn();
  const { element } = createPage({
    catalog: [],
    navigate,
    routeData: memoryTabRoute("overview"),
  });
  const space = pressTab(element, "dreams", " ");

  expect(space.defaultPrevented).toBe(true);
  expect(navigate).toHaveBeenCalledExactlyOnceWith("memory", {
    pathname: "/settings/memory/dreams",
  });
});

it.each([
  ["/settings/memory?tab=dreaming", "/settings/memory/dreams"],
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
    pressTab(element, "dreams", "ArrowRight");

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

it("makes a previously unsupported Dreaming schema unknown while a fresh probe is pending", async () => {
  const refresh = deferred<unknown>();
  const { element, lookupSchemaPath, publishPluginGeneration } = createPage({
    lookupSchemaPath: (call) =>
      call === 0
        ? Promise.resolve({ schema: { additionalProperties: false }, children: [] })
        : refresh.promise,
  });
  try {
    await waitText(element, "Not available for this engine");
    expect(element.querySelector('input[aria-label="Schedule (cron)"]')).toBeNull();

    publishPluginGeneration(1);
    await waitForSolid(() => {
      expect(lookupSchemaPath).toHaveBeenCalledTimes(2);
      expect(dreamingInput(element).isConnected).toBe(true);
      expect(element.textContent).not.toContain("Not available for this engine");
    });
  } finally {
    refresh.resolve({ schema: { type: "object" }, children: [{ key: "dreaming" }] });
  }
});

it.each(["reconnect", "plugin publication"])(
  "re-probes after %s and drops the abandoned capability result",
  async (change) => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const { element, lookupSchemaPath, setPhase, publishPluginGeneration } = createPage({
      lookupSchemaPath: (call) => (call === 0 ? first.promise : second.promise),
    });
    try {
      await waitForSolid(() => expect(lookupSchemaPath).toHaveBeenCalledTimes(1));

      if (change === "reconnect") {
        setPhase("disconnected");
        setPhase("connected");
      } else {
        publishPluginGeneration(1);
      }
      await waitForSolid(() => expect(lookupSchemaPath).toHaveBeenCalledTimes(2));

      first.resolve({ schema: { type: "object", additionalProperties: false }, children: [] });
      await first.promise;
      flush();
      expect(element.textContent).not.toContain("Not available for this engine");

      second.resolve({ type: "object" });
      await second.promise;
      flush();
      expect(element.textContent).not.toContain("Not available for this engine");
    } finally {
      first.resolve({ type: "object" });
      second.resolve({ type: "object" });
      element.remove();
    }
  },
);

it.each([
  { configOwner: "custom-memory", catalog: "unavailable" },
  { configOwner: "memory-core", catalog: "same-ID override" },
])(
  "shows settings while $configOwner support is unknown and names it when unsupported ($catalog catalog)",
  async ({ configOwner, catalog }) => {
    const schema = deferred<unknown>();
    const patchForm = vi.fn();
    const config = { dreaming: { phases: { light: { limit: 0, enabled: false } } } };
    const entries = { [configOwner]: { config } };
    const { element, runtimeConfig } = createPage({
      configObject: { plugins: { slots: { memory: configOwner }, entries } },
      listCatalog: () =>
        catalog === "unavailable"
          ? Promise.reject(new Error("catalog unavailable"))
          : Promise.resolve({
              plugins: [{ ...engine("memory-core", true, "Local Memory"), origin: "local" }],
            }),
      lookupSchemaPath: () => schema.promise,
      patchForm,
    });
    try {
      if (catalog === "unavailable") {
        await waitForSolid(() => expect(addonStatus(element, "Active memory")).toBe("Unknown"));
      }
      const frequency = dreamingInput(element);
      expect(element.textContent).toContain(configOwner);
      expect(element.textContent).toContain("REM phase");
      const limit = element.querySelector<HTMLInputElement>('input[aria-label="Limit"]');
      expect(limit?.value).toBe("0");
      expect(patchForm).not.toHaveBeenCalled();
      const frequencyPath = ["plugins", "entries", configOwner, "config", "dreaming", "frequency"];
      frequency.value = "0 4 * * *";
      frequency.dispatchEvent(new Event("change"));
      expect(patchForm).toHaveBeenLastCalledWith(frequencyPath, "0 4 * * *");
      frequency.value = "";
      frequency.dispatchEvent(new Event("change"));
      expect(runtimeConfig.removeFormValue).toHaveBeenCalledWith(frequencyPath);
      schema.resolve({ schema: { type: "object", additionalProperties: false }, children: [] });
      await waitText(element, "Not available for this engine");
      expect(
        [...element.querySelectorAll(".settings-row__desc")].map((row) => row.textContent),
      ).toContain(
        `The ${configOwner} plugin can’t save Dreaming settings. If you can change the memory engine, choose one that supports Dreaming.`,
      );
      expect(element.querySelector('input[aria-label="Schedule (cron)"]')).toBeNull();
    } finally {
      schema.resolve({ type: "object" });
      element.remove();
    }
  },
);

it.each(["owner", "disconnect", "read-only", "unmount"] as const)(
  "rejects an already mounted edit after %s changes",
  async (change) => {
    const patchForm = vi.fn();
    const { element, runtimeConfig, setPhase, setScopes } = createPage({ patchForm });
    try {
      const input = await waitForSolid(() => dreamingInput(element));
      const invalidate = {
        owner: () => {
          runtimeConfig.state.configForm = { plugins: { slots: { memory: "custom-memory" } } };
        },
        disconnect: () => setPhase("disconnected"),
        "read-only": () => setScopes(["operator.read"]),
        unmount: () => element.remove(),
      };
      invalidate[change]();
      input.value = "0 5 * * *";
      input.dispatchEvent(new Event("change"));
      expect(patchForm).not.toHaveBeenCalled();
      expect(runtimeConfig.removeFormValue).not.toHaveBeenCalled();
    } finally {
      if (element.isConnected) {
        element.remove();
      }
    }
  },
);
