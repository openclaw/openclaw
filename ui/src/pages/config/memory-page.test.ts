/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { settingsViews as memorySettingsViews } from "../../../../extensions/memory-core/browser/index.tsx";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { configSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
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

it("waits for deferred application, then restores Memory Core at the saved revision if import fails", async () => {
  const save = deferred<boolean>();
  const patches: unknown[] = [];
  let intent: {
    id: string;
    baseHash: string;
    agentId: string;
    restore: null;
    hash?: string;
    failure?: string;
  } | null = null;
  const readIntent = () => intent;
  let blocked: "paths" | null = null;
  const browserPatches: unknown[] = [];
  const patch = async (params: unknown) => {
    patches.push(params);
    if (patches.length === 1 && !(await save.promise)) {
      throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "Write rejected" });
    }
    const hash = patches.length === 2 ? "deferred" : "switched";
    const memory = JSON.parse((params as { raw: string }).raw).plugins.slots.memory;
    context.runtimeConfig.state.configSnapshot = {
      ...configSnapshot(memory ? { plugins: { slots: { memory } } } : {}, hash),
      configRevisionHash: `revision:${hash}`,
      appliedConfigHash: patches.length === 2 ? "revision:before" : `revision:${hash}`,
    };
    return { hash };
  };
  const { context, element, publishPluginGeneration } = buildPage({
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
          hash?: string;
          reason?: string;
        };
        if (p.operation === "prepare") {
          intent = {
            id: "switch-attempt",
            baseHash: p.baseHash,
            agentId: p.agentId,
            restore: null,
          };
        } else if (p.operation === "apply" && intent && !intent.hash && !intent.failure) {
          try {
            const saved = await patch({
              baseHash: intent.baseHash,
              raw: JSON.stringify({ plugins: { slots: { memory: "knowledge" } } }),
            });
            intent = { ...intent, hash: saved.hash };
          } catch {
            intent = { ...intent, failure: "Couldn’t confirm the switch" };
          }
        } else if (p.operation === "failed" && intent) {
          intent = { ...intent, failure: p.reason };
        } else if (p.operation === "finish") {
          intent = null;
        }
        return { intent };
      }
      if (method === "memory.knowledgeImport.check") {
        return { blocked };
      }
      if (method === "config.patch") {
        browserPatches.push(params);
        return patch(params);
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
  onTestFinished(() => {
    element.remove();
    vi.useRealTimers();
  });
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
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  button().click();
  await waitForSolid(() => expect(intent?.hash).toBe("deferred"));
  await waitText(element, "Switching to Knowledge");
  expect(run).not.toHaveBeenCalled();
  expect(readIntent()?.failure).toBeUndefined();
  expect(patches).toHaveLength(2);
  expect(browserPatches).toEqual([]);
  expect(patches[1]).toEqual({ baseHash: "hash-2", raw: JSON.stringify({ plugins: { slots } }) });
  context.runtimeConfig.state.configSnapshot = {
    ...configSnapshot({ plugins: { slots } }, "deferred"),
    configRevisionHash: "revision:deferred",
    appliedConfigHash: "revision:deferred",
  };
  publishPluginGeneration(2);
  await vi.advanceTimersByTimeAsync(30_000);
  await waitText(element, "Memory Core is back on. Birch can’t read its notes.");
  await waitText(element, "Couldn’t switch to Knowledge");
  expect(button().textContent?.trim()).toBe("Try again");
  expect(patches[2]).toEqual({
    baseHash: "deferred",
    raw: JSON.stringify({ plugins: { slots: { memory: null } } }),
  });
  expect(browserPatches).toEqual([patches[2]]);
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "ember" }));
  const running = deferred<void>();
  run.mockReturnValueOnce(running.promise);
  button().click();
  await waitForSolid(() => expect(run).toHaveBeenCalledTimes(2));
  context.settingsAgentSelection.set("main");
  element.configObject = { plugins: { slots } };
  running.resolve();
  await waitText(element, "Switching to Knowledge", false);
  expect(patches).toHaveLength(4);
  expect(context.navigate).not.toHaveBeenCalled();
  await waitText(element, "Switch to Knowledge", false);
});

it.each([
  "complete",
  "complete-with-pending-search",
  "new-switch-on-return",
  "config-changed",
  "config-failed",
  "session-reset",
  "action-missing",
] as const)(
  "settles recovered switches on a new Memory page without overwriting newer settings (%s)",
  async (outcome) => {
    const completes =
      outcome === "complete" ||
      outcome === "complete-with-pending-search" ||
      outcome === "new-switch-on-return";
    let started = outcome !== "new-switch-on-return";
    const pending = {
      id: "switch-resume",
      agentId: "ember",
      baseHash: "before",
      hash: outcome === "config-changed" ? undefined : "switched",
      restore: null,
      ...(outcome === "config-failed"
        ? { failure: "The Knowledge settings could not be applied." }
        : {}),
    };
    const operations: string[] = [];
    const calls: string[] = [];
    const finish = deferred<void>();
    const finishReply = deferred<void>();
    const searchReply = deferred<unknown>();
    let completed = false;
    const run = vi.fn((_context: { signal: AbortSignal }) =>
      outcome === "session-reset"
        ? Promise.reject(
            new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "The original creation incarnation is no longer available.",
            }),
          )
        : finish.promise,
    );
    const page = buildPage({
      configObject: { plugins: { slots: { memory: "knowledge" } } },
      routeData: memoryTabRoute("overview"),
      agents: [{ id: "ember" }],
      selectedAgentId: "ember",
      methods: outcome === "complete-with-pending-search" ? ["memory.search"] : undefined,
      catalog: [engine("memory-core", false), { ...engine("knowledge", true), origin: "bundled" }],
      settingsRequest: async (method, params) => {
        calls.push(method);
        if (method === "memory.search") {
          return searchReply.promise;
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
        if (method === "memory.knowledgeImport.state") {
          const p = params as { operation: string; reason?: string };
          operations.push(p.operation);
          if (p.operation === "read" && !started) {
            return { intent: null };
          }
          if (p.operation === "finish" && completes) {
            await finishReply.promise;
            completed = true;
          }
          return {
            intent:
              p.operation === "finish"
                ? null
                : {
                    ...pending,
                    ...(outcome === "config-changed" && p.operation === "apply"
                      ? {
                          failure:
                            "Memory settings changed while switching. Your newer settings were left unchanged.",
                        }
                      : p.operation === "failed"
                        ? { failure: p.reason }
                        : {}),
                  },
          };
        }
        if (
          method === "config.patch" &&
          (outcome === "action-missing" || outcome === "config-failed")
        ) {
          return { hash: "restored" };
        }
        if (method === "config.patch" && outcome === "session-reset") {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "config changed since last load",
          });
        }
        throw new Error(method);
      },
    });
    Object.assign(page.context.runtimeConfig, { canPatch: true });
    page.context.runtimeConfig.state.configSnapshot = {
      ...configSnapshot(page.element.configObject, "switched"),
      configRevisionHash: "revision:switched",
      appliedConfigHash: outcome === "config-failed" ? "revision:before" : "revision:switched",
    };
    const signal = new AbortController().signal;
    Object.assign(page.context.plugins, {
      refresh: async () => {},
      registrations: () =>
        outcome === "action-missing"
          ? []
          : [
              {
                key: "knowledge/import-memory",
                signal,
                host: createInertViewHost(signal),
                value: { placement: "memory", run },
              },
            ],
    });
    if (completes) {
      Object.assign(page.context.plugins, {
        async loadSettingsView(placement: { panel: string }, viewSignal: AbortSignal) {
          return {
            signal: viewSignal,
            view: memorySettingsViews.find((view) => view.placement.panel === placement.panel)!,
            dispose() {},
          };
        },
      });
    }
    onTestFinished(() => page.element.remove());
    mountMemoryPage(page.element);
    if (outcome === "new-switch-on-return") {
      await waitText(page.element, "This agent's store is created on first authorized use.");
      expect(run).not.toHaveBeenCalled();
      started = true;
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      onTestFinished(() => visibility.mockRestore());
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (outcome === "complete" || outcome === "new-switch-on-return") {
      await waitForSolid(() =>
        expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "ember" })),
      );
      await waitText(page.element, "Switching to Knowledge");
      expect(calls).not.toContain("config.patch");
      await waitText(page.element, "This agent's store is created on first authorized use.");
      finish.resolve();
      await waitForSolid(() => expect(operations).toContain("finish"));
      expect(page.element.textContent).toContain(
        "This agent's store is created on first authorized use.",
      );
      finishReply.resolve();
      await waitText(page.element, "Your saved memories are ready to search.");
      expect(page.element.textContent).not.toContain(
        "This agent's store is created on first authorized use.",
      );
    } else if (outcome === "complete-with-pending-search") {
      await waitForSolid(() => expect(run).toHaveBeenCalledOnce());
      page.element.routeData = memoryTabRoute("memories");
      await waitForSolid(() =>
        expect(page.element.querySelector("#memory-search-input")).not.toBeNull(),
      );
      const input = page.element.querySelector<HTMLInputElement>("#memory-search-input")!;
      input.value = "reviews";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      flush();
      input.form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
      await waitForSolid(() =>
        expect(page.request).toHaveBeenCalledWith("memory.search", {
          agentId: "ember",
          query: "reviews",
        }),
      );
      finish.resolve();
      await waitForSolid(() => expect(operations).toContain("finish"));
      finishReply.resolve();
      await waitForSolid(() => expect(run.mock.calls[0]![0].signal.aborted).toBe(true));
      searchReply.resolve({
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
      await waitText(page.element, "Juniper prefers concise reviews.");
      expect(page.element.textContent).not.toContain("Couldn’t search memories.");
    } else if (outcome === "config-changed") {
      await waitText(page.element, "newer settings were left unchanged");
      expect(run).not.toHaveBeenCalled();
    } else if (outcome === "action-missing" || outcome === "config-failed") {
      await waitText(page.element, "Memory Core is back on");
      expect(run).not.toHaveBeenCalled();
    }
    await waitForSolid(() => expect(operations).toContain("finish"));
    await waitText(page.element, "Switching to Knowledge", false);
    expect(calls.filter((method) => method === "config.patch")).toHaveLength(
      outcome === "session-reset" || outcome === "action-missing" || outcome === "config-failed"
        ? 1
        : 0,
    );
    expect(page.context.navigate).not.toHaveBeenCalled();
  },
);

async function pendingMemorySwitch(
  error: Error | null,
  interruptedOperation: "apply" | "read" = "apply",
) {
  const firstAttempt = deferred<Error | null>();
  const intent = { id: "switch-rate-limit", agentId: "ember", baseHash: "before", restore: null };
  const operations: string[] = [];
  let interrupted = false;
  let applied = false;
  let finished = false;
  const run = vi.fn(async () => {});
  const page = buildPage({
    configObject: {},
    routeData: memoryTabRoute("overview"),
    agents: [{ id: "ember" }],
    selectedAgentId: "ember",
    catalog: [engine("memory-core", true), { ...engine("knowledge", false), origin: "bundled" }],
    settingsRequest: async (method, params) => {
      if (method !== "memory.knowledgeImport.state") {
        throw new Error(method);
      }
      const p = params as { operation: string; id?: string };
      operations.push(p.operation);
      if (p.operation === "apply") {
        expect(p.id).toBe("switch-rate-limit");
      }
      if (p.operation === interruptedOperation && !interrupted) {
        interrupted = true;
        const failure = await firstAttempt.promise;
        if (failure) {
          throw failure;
        }
        return { intent };
      }
      if (p.operation === "apply") {
        applied = true;
        page.context.runtimeConfig.state.configSnapshot = {
          ...configSnapshot({ plugins: { slots: { memory: "knowledge" } } }, "switched"),
          configRevisionHash: "revision:switched",
          appliedConfigHash: "revision:switched",
        };
      } else if (p.operation === "finish") {
        finished = true;
      } else if (p.operation !== "read") {
        throw new Error(p.operation);
      }
      return { intent: finished ? null : { ...intent, ...(applied ? { hash: "switched" } : {}) } };
    },
  });
  Object.assign(page.context.runtimeConfig, { canPatch: true });
  page.context.runtimeConfig.state.configSnapshot = configSnapshot({}, "before");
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
  onTestFinished(() => {
    page.element.remove();
    vi.useRealTimers();
  });
  mountMemoryPage(page.element);
  await waitForSolid(() =>
    expect(operations).toEqual(interruptedOperation === "read" ? ["read"] : ["read", "apply"]),
  );
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  firstAttempt.resolve(error);
  await vi.advanceTimersByTimeAsync(0);
  flush();
  return {
    ...page,
    operations,
    run,
    finishElsewhere() {
      finished = true;
    },
  };
}

it.each([{ ErrorType: GatewayRequestError, retryAfterMs: 45_000, delayMs: 45_000 }])(
  "resumes a rate-limited memory switch once while idle after $delayMs ms",
  async ({ ErrorType, retryAfterMs, delayMs }) => {
    const page = await pendingMemorySwitch(
      new ErrorType({
        code: "UNAVAILABLE",
        message: "Write budget exhausted",
        retryable: true,
        retryAfterMs,
      }),
    );
    expect(page.element.textContent).toContain("Switching to Knowledge");
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(page.operations).toEqual(["read", "apply"]);
    expect(page.run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    flush();
    expect(page.operations).toEqual(["read", "apply", "read", "apply", "finish"]);
    expect(page.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "ember" }));
    expect(page.element.textContent).not.toContain("Switching to Knowledge");
    expect(page.request.mock.calls.map(([method]) => method)).not.toContain("config.patch");
    expect(page.context.navigate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300_000);
    expect(page.operations).toEqual(["read", "apply", "read", "apply", "finish"]);
    expect(page.run).toHaveBeenCalledOnce();
  },
);

it.each(["acknowledged pending apply", "state read failure"] as const)(
  "reconciles an idle memory switch after %s",
  async (outcome) => {
    const readFailed = outcome === "state read failure";
    const page = await pendingMemorySwitch(
      readFailed
        ? new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "State temporarily unavailable",
          })
        : null,
      readFailed ? "read" : "apply",
    );
    await vi.advanceTimersByTimeAsync(30_000);
    flush();
    expect(page.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "ember" }));
    expect(page.element.textContent).not.toContain("Switching to Knowledge");
    expect(page.request.mock.calls.map(([method]) => method)).not.toContain("config.patch");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(page.operations).toEqual(
      readFailed
        ? ["read", "read", "apply", "finish"]
        : ["read", "apply", "read", "apply", "finish"],
    );
    expect(page.run).toHaveBeenCalledOnce();
  },
);

it.each([
  { name: "lost transport reply", error: new Error("Completion lost") },
  {
    name: "unavailable reply without retry metadata",
    error: new GatewayRequestError({ code: "UNAVAILABLE", message: "Completion unavailable" }),
  },
])("reconciles $name without restarting a finished or cancelled switch", async ({ error }) => {
  const page = await pendingMemorySwitch(error);
  page.finishElsewhere();
  await vi.advanceTimersByTimeAsync(30_000);
  flush();
  expect(page.element.textContent).not.toContain("Switching to Knowledge");
  expect(page.run).not.toHaveBeenCalled();
  expect(page.request.mock.calls.map(([method]) => method)).not.toContain("config.patch");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(page.operations).toEqual(["read", "apply", "read"]);
  expect(page.run).not.toHaveBeenCalled();
});

it.each([
  {
    name: "definitive rejection",
    error: new GatewayRequestError({
      code: "INVALID_REQUEST",
      message: "Write rejected",
      retryable: true,
      retryAfterMs: 1,
    }),
  },
])("ends a memory switch attempt after $name without replaying it", async ({ error }) => {
  const page = await pendingMemorySwitch(error);
  await vi.advanceTimersByTimeAsync(300_000);
  flush();
  expect(page.operations).toEqual(["read", "apply"]);
  expect(page.run).not.toHaveBeenCalled();
  expect(page.request.mock.calls.map(([method]) => method)).not.toContain("config.patch");
  expect(page.element.textContent).not.toContain("Switching to Knowledge");
});

it.each(["disconnect", "replacement", "access loss", "unmount"] as const)(
  "cancels the pending memory switch retry on %s",
  async (retire) => {
    const page = await pendingMemorySwitch(
      new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Write budget exhausted",
        retryable: true,
        retryAfterMs: 45_000,
      }),
    );
    if (retire === "disconnect") {
      page.setPhase("disconnected");
    } else if (retire === "replacement") {
      page.replaceClient();
    } else if (retire === "access loss") {
      page.setScopes(["operator.read"]);
      page.setScopes(["operator.read", "operator.admin"]);
    } else {
      page.element.remove();
    }
    await vi.advanceTimersByTimeAsync(0);
    const expected =
      retire === "replacement" ? ["read", "apply", "read", "apply", "finish"] : ["read", "apply"];
    expect(page.operations).toEqual(expected);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(page.operations).toEqual(expected);
    expect(page.run).toHaveBeenCalledTimes(retire === "replacement" ? 1 : 0);
    expect(page.request.mock.calls.map(([method]) => method)).not.toContain("config.patch");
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
