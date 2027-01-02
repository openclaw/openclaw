import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { CyberAccessProgram, GatewayAgentRow, ModelCatalogEntry } from "../../api/types.ts";
import { resolveChatThinkingSelectState } from "../../lib/chat/thinking.ts";
import { invalidateModelCatalogCache } from "../../lib/model-catalog-cache.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { buildSelectedSessionCreateParams } from "./draft-create-params.ts";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";
import {
  modelOption,
  managedModelControls,
  controlElement,
  controlQueries,
  testModel,
  thinkingLevels as levels,
} from "./model-control-view-queries.test-support.ts";
import { contextWith, renderControl } from "./model-control.test-support.ts";
import type { ModelSelectionChange, NewSessionModelLoadOptions } from "./model-selection.ts";
import * as modelTarget from "./model-target.ts";
import {
  loadNewSessionPreference,
  replaceBrowserPreference,
  type NewSessionPreference,
} from "./preferences.ts";

const luna = { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai" };
const sol = { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", provider: "openai", reasoning: true };

function expectCompactTrigger(trigger: Element | null | undefined, full: string, visible: string) {
  expect(trigger?.querySelector(".chat-controls__trigger-provider-icon")).not.toBeNull();
  expect(trigger?.querySelector(".chat-controls__inline-select-label")?.textContent?.trim()).toBe(
    visible,
  );
  expect(trigger?.getAttribute("aria-label")).toContain(full);
}
const effortAgent = {
  id: "main",
  model: { primary: "openai/gpt-5.6-sol" },
  thinkingLevels: levels(["off", "high"], true),
  thinkingDefault: "high",
};
const managed = managedModelControls();
function setup(
  models: ModelCatalogEntry[],
  methods: string[] = [],
  defaultAgent?: GatewayAgentRow,
) {
  const state = contextWith(models, "openclaw", methods);
  const changed = vi.fn();
  const targetSelected = vi.fn();
  const control = managed.make(() => undefined, changed, targetSelected);
  const draw = (agent: GatewayAgentRow | null | undefined = defaultAgent) =>
    renderControl(control, state.context, "main", agent);
  const find = (attribute: string, value?: string) => controlElement(draw(), attribute, value);
  return { ...state, control, changed, targetSelected, draw, find };
}
beforeAll(() =>
  Promise.all([
    import("../chat/components/chat-model-picker-panel.tsx"),
    import("../chat/components/chat-effort-picker-panel.tsx"),
  ]),
);
afterEach(() => {
  managed.reset();
  vi.restoreAllMocks();
});

it("submits the literal namespaced model ID chosen in the picker", async () => {
  const agent = { id: "main", model: { primary: "acme/other/bar-1" } };
  const { control, context, draw } = setup(
    [
      { id: "other/bar-1", name: "Bar 1", provider: "acme" },
      { id: "acme/foo-1", name: "Foo 1", provider: "acme" },
    ],
    [],
    agent,
  );
  control.load(context, "main", true, { agent });
  const findFoo = () =>
    [...draw().querySelectorAll<HTMLButtonElement>("[data-chat-model-option]")].find(
      (option) =>
        option.querySelector(".chat-controls__model-option-name")?.textContent === "Foo 1",
    );
  await vi.waitFor(() => expect(findFoo()).toBeDefined());
  findFoo()!.click();
  expect(control.modelForSubmission()).toBe("acme/acme/foo-1");
});

it.each([
  ["shortened legacy value", "acme/foo-1", false, "acme/acme/foo-1"],
  ["exact short value in a collision", "acme/foo-1", true, "acme/foo-1"],
  ["exact qualified value in a collision", "acme/acme/foo-1", true, "acme/acme/foo-1"],
] as const)(
  "restores the %s from stored last-used preferences",
  async (_label, stored, sibling, expected) => {
    const gatewayUrl = "ws://namespaced-upgrade.example";
    const storageKey = `openclaw.new-session.preferences.v1:${gatewayUrl}`;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        agents: { main: { model: stored, thinkingLevel: "low" } },
      }),
    );
    try {
      const models = [
        testModel("acme", "other/bar-1"),
        testModel("acme", "acme/foo-1", { reasoning: true, thinkingLevels: levels(["low"]) }),
        ...(sibling
          ? [testModel("acme", "foo-1", { reasoning: true, thinkingLevels: levels(["low"]) })]
          : []),
      ];
      const { context } = contextWith(models);
      context.config.current.newSessionModelDefaults = "last-used";
      const onSave = vi.fn<ModelSelectionChange>((change) =>
        replaceBrowserPreference(gatewayUrl, "main", {
          ...loadNewSessionPreference(gatewayUrl, "main"),
          ...change,
        }),
      );
      const control = managed.make(() => undefined, onSave);
      control.load(context, "main", true, {
        agent: { id: "main", model: { primary: "acme/other/bar-1" } },
        preference: loadNewSessionPreference(gatewayUrl, "main"),
      });
      await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
      expect(control.modelForSubmission()).toBe(expected);
      expect(control.thinkingLevel).toBe("low");
      expect(loadNewSessionPreference(gatewayUrl, "main")).toMatchObject({
        thinkingLevel: "low",
        model: stored,
      });
      expect(onSave).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem(storageKey);
    }
  },
);

it("keeps last-used thinking when only another provider lists the default model ID", async () => {
  const { context, control, changed } = setup([
    testModel("two", "fast-model", { reasoning: false }),
  ]);
  context.config.current.newSessionModelDefaults = "last-used";
  const defaults = context.sessions.state.result!.defaults!;
  defaults.modelProvider = "one";
  defaults.model = "fast-model";

  control.load(context, "main", true, {
    agent: { id: "main" },
    preference: { thinkingLevel: "high" },
  });
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  expect(control.thinkingLevel).toBe("high");
  expect(changed).not.toHaveBeenCalled();
});

it("reuses runtime resolution until model inputs change, including mutable defaults", async () => {
  const local = { id: "local", source: "model" as const };
  const hosted = { id: "hosted", source: "model" as const };
  const { control, context, request } = setup([
    { ...luna, agentRuntime: local },
    { ...sol, agentRuntime: hosted },
  ]);
  const agent = { id: "main", model: { primary: "openai/gpt-5.6-luna" } };
  control.load(context, "main", true, { agent });
  await vi.waitFor(() => expect(control.resolveAgentRuntime()?.id).toBe("local"));
  const resolve = vi.spyOn(modelTarget, "resolveDraftAgentRuntime");
  for (let index = 0; index < 50; index += 1) {
    expect(control.resolveAgentRuntime()?.id).toBe("local");
  }
  expect(resolve).not.toHaveBeenCalled();

  agent.model.primary = "openai/gpt-5.6-sol";
  expect(control.resolveAgentRuntime()?.id).toBe("hosted");
  expect(resolve).toHaveBeenCalledTimes(1);
  control.selectModel("openai/gpt-5.6-luna");
  expect(control.resolveAgentRuntime()?.id).toBe("local");

  control.selectModel("");
  delete (agent as { model?: unknown }).model;
  const defaults = context.sessions.state.result!.defaults!;
  defaults.model = "gpt-5.6-sol";
  defaults.modelProvider = "openai";
  expect(control.resolveAgentRuntime()?.id).toBe("hosted");
  defaults.model = "gpt-5.6-luna";
  expect(control.resolveAgentRuntime()?.id).toBe("local");

  request.mockResolvedValue({ models: [{ ...luna, agentRuntime: hosted }] });
  invalidateModelCatalogCache(context.gateway.snapshot.client!);
  control.invalidate();
  control.load(context, "main", true, { agent });
  await vi.waitFor(() => expect(control.resolveAgentRuntime()?.id).toBe("hosted"));
  control.reset();
  expect(control.resolveAgentRuntime()?.id).not.toBe("hosted");
});

it("does not borrow a provider for an ambiguous draft target", async () => {
  await import("../chat/components/chat-model-picker-panel.tsx");
  const { control, context, changed } = setup([
    testModel("openai", "model", {
      reasoning: true,
      thinkingLevels: levels(["high"]),
      thinkingDefault: "high",
    }),
    testModel("alternate-fixture", "model", { reasoning: true }),
  ]);
  Object.assign(context.sessions.state.result!.defaults, {
    model: "other",
    modelProvider: "openai",
  });
  const agent = { id: "main", model: { primary: "model" } };
  control.load(context, "main", true, { agent });
  const { find: agentOption } = controlQueries(control, context, "main", agent);
  await vi.waitFor(() => expect(agentOption("model-option", "openai/model")).not.toBeNull());
  expect(agentOption("thinking-option", "high")).toBeNull();
  expect(agentOption("thinking-slider")).toBeNull();
  expect(changed).not.toHaveBeenCalled();
});

it("waits for selected-agent defaults after catalog hydration", async () => {
  const { control, context, find, draw } = setup([{ ...luna, reasoning: true }, sol]);
  control.load(context, "main", true);
  await vi.waitFor(() => expect(find("model-option", "openai/gpt-5.6-luna")).not.toBeNull());
  const loading = draw(null);
  const trigger = loading.querySelector("[data-chat-model-select]")!;
  expect(trigger.getAttribute("aria-busy")).not.toBe("true");
  expect(trigger.getAttribute("aria-label")).not.toContain("Loading models");
  expect(trigger.querySelector(".skeleton")).toBeNull();
  expect(trigger.textContent).not.toContain("Loading models");
  expect(controlElement(loading, "thinking-select")?.dataset.chatThinkingDisabled).toBe("true");
  const ready = draw(effortAgent);
  expect(controlElement(ready, "model-default", "true")?.textContent).toContain(sol.name);
  expectCompactTrigger(controlElement(ready, "model-select"), sol.name, "5.6 Sol");
  expect(controlElement(ready, "thinking-select")?.textContent).toContain("High");
  await vi.waitFor(() =>
    expect(
      controlElement(draw(effortAgent), "thinking-slider")?.dataset.chatThinkingValues,
    ).toContain("high"),
  );
  expect(control).toMatchObject({ selected: "", thinkingLevel: "" });
});

it("preserves an explicitly remembered Off effort", async () => {
  const { control, context, find } = setup([sol], [], effortAgent);
  const agent = effortAgent;
  control.load(context, "main", true, { agent, preference: { thinkingLevel: "off" } });
  await vi.waitFor(() => expect(control.thinkingLevel).toBe("off"));
  expect(find("thinking-select")?.textContent).toContain("Off");
  expect(control.selected).toBe("");
});

it("keeps an all-cold catalog disabled with provider setup", async () => {
  const { control, context, draw, find, navigate } = setup(
    [luna, sol].map((model) =>
      Object.assign({}, model, {
        available: false,
        unavailableReason: "missing-auth",
      } satisfies Pick<ModelCatalogEntry, "available" | "unavailableReason">),
    ),
  );
  control.load(context, "main", true);
  await vi.waitFor(() =>
    expect(draw().querySelector("[data-chat-model-auth-state]")).not.toBeNull(),
  );
  const container = draw();
  expectCompactTrigger(container.querySelector("[data-chat-model-select]"), luna.name, "5.6 Luna");
  const options = [...container.querySelectorAll<HTMLElement>("[data-chat-model-option]")];
  expect(options).toHaveLength(2);
  expect(options[0]?.getAttribute("aria-label")).toContain("Sign-in needed");
  expect(options.every((option) => option.getAttribute("aria-disabled") === "true")).toBe(true);
  expect(container.querySelector("[data-chat-model-auth-state]")?.textContent).toContain(
    "Sign-in needed",
  );
  find("model-setup", "true")!.click();
  expect(context.settingsAgentSelection.state.selectedId).toBe("main");
  expect(navigate).toHaveBeenCalledWith("model-providers", {
    search: "?provider=openai&connect=1",
  });
});

it("does not restore a stale preference when picker-open recovery succeeds", async () => {
  const { control, context, request, find, draw } = setup([luna, sol]);
  const refresh = deferred<{ models: ModelCatalogEntry[] }>();
  const options = {
    agent: { id: "main", model: { primary: "openai/gpt-5.6-luna" } },
    preference: { model: "openai/gpt-5.6-luna" },
  };
  control.load(context, "main", true, options);
  await vi.waitFor(() =>
    expect(draw().querySelectorAll("[data-chat-model-option]")).toHaveLength(2),
  );
  request.mockReturnValueOnce(refresh.promise);
  invalidateModelCatalogCache(context.gateway.snapshot.client!);
  control.invalidate(false);
  control.load(context, "main", true, options);
  expect(find("model-catalog-state")).toBeNull();
  expect(find("model-option", "openai/gpt-5.6-sol")?.getAttribute("aria-disabled")).toBeNull();
  find("model-option", "openai/gpt-5.6-sol")!.click();
  expect(control.selected).toBe("openai/gpt-5.6-sol");
  refresh.reject(new Error("refresh failed"));
  await vi.waitFor(() => expect(find("model-catalog-state", "error")).not.toBeNull());
  expect(draw().querySelectorAll("[data-chat-model-option]")).toHaveLength(2);
  expectCompactTrigger(find("model-select"), sol.name, "5.6 Sol");
  const picker = draw().querySelector<HTMLDetailsElement>(".chat-controls__model-picker")!;
  picker.open = true;
  picker.dispatchEvent(new Event("toggle"));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(find("model-catalog-state")).toBeNull());
  expect(draw().querySelectorAll("[data-chat-model-option]")).toHaveLength(2);
  expect(control.selected).toBe("openai/gpt-5.6-sol");
});

it("drops a stored model and reasoning when manual selection is denied", async () => {
  const { control, context, request, changed } = setup([
    sol,
    testModel("anthropic", "retired-model", { manualSelectionAllowed: false }),
  ]);
  control.load(context, "main", true, {
    preference: { model: "openai/gpt-5.6-sol", thinkingLevel: "high" },
  });
  await vi.waitFor(() => expect(control.selected).toBe("openai/gpt-5.6-sol"));
  expect(control.thinkingLevel).toBe("high");
  control.load(context, "main", true, {
    preference: { model: "anthropic/retired-model", thinkingLevel: "high" },
  });
  expect(request).toHaveBeenCalledOnce();
  expect(control).toMatchObject({ selected: "", thinkingLevel: "" });
  expect(changed).toHaveBeenLastCalledWith({ model: "", thinkingLevel: "" }, expect.any(Function));
});

it("clears xhigh when an interactive model switch targets a profile ending at high", async () => {
  const { control, context, find, draw, changed } = setup([
    testModel("kimi", "k3", {
      reasoning: true,
      thinkingLevels: levels(["off", "low", "medium", "high", "xhigh"]),
      thinkingDefault: "high",
    }),
    testModel("demo", "limited", {
      reasoning: true,
      thinkingLevels: levels(["off", "low", "medium", "high"]),
      thinkingDefault: "medium",
    }),
  ]);
  control.load(context, "main", true);
  await vi.waitFor(() => expect(find("model-option", "kimi/k3")).not.toBeNull());
  control.selected = "kimi/k3";
  control.thinkingLevel = "xhigh";
  const search = draw().querySelector<HTMLInputElement>("[data-chat-model-search]")!;
  search.value = "demo/limited";
  search.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  find("model-option", "demo/limited")!.click();
  expect(control).toMatchObject({ selected: "demo/limited", thinkingLevel: "" });
  expect(changed).toHaveBeenLastCalledWith({
    model: "demo/limited",
    agentRuntime: "",
    thinkingLevel: "",
  });
});
const catalog = (id: string, startTerminal = true) => ({
  id,
  label: id,
  capabilities: { startTerminal },
  hosts: [],
});
it("retries failed discovery from the error action without refreshing models", async () => {
  const { control, context, request, find, draw, targetSelected } = setup(
    [luna],
    ["sessions.catalog.list"],
  );
  const catalogs = vi
    .fn()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue({
      catalogs: [catalog("anthropic"), catalog("history-only", false)],
    });
  request.mockImplementation((method: string) =>
    method === "sessions.catalog.list" ? catalogs() : Promise.resolve({ models: [luna] }),
  );
  control.load(context, "main", true);
  control.loadCatalogTargets(context, "main", true);
  await vi.waitFor(() => expect(find("model-provider-toggle", "target:cliAgents")).not.toBeNull());
  find("model-provider-toggle", "target:cliAgents")!.click();
  flush();
  await vi.waitFor(() => expect(find("model-target-retry", "cliAgents")).not.toBeNull());
  expect(
    draw().querySelector(
      '[data-chat-model-target-group="cliAgents"] [data-chat-model-catalog-state="error"] .chat-controls__model-catalog-state-label',
    )?.textContent,
  ).toBe("Couldn’t load CLI agents.");
  control.loadCatalogTargets(context, "main", true);
  expect(catalogs).toHaveBeenCalledOnce();
  find("model-target-retry", "cliAgents")!.click();
  await vi.waitFor(() =>
    expect(
      draw().querySelector(
        '[data-chat-model-target-group="cliAgents"] [data-chat-model-catalog-state="error"]',
      ),
    ).toBeNull(),
  );
  await vi.waitFor(() => expect(find("model-target", "anthropic")).not.toBeNull());
  expect(catalogs).toHaveBeenCalledTimes(2);
  expect(request.mock.calls.filter(([method]) => method === "models.list")).toHaveLength(1);
  expect(request.mock.calls.some(([, params]) => params?.refresh)).toBe(false);
  expect(find("model-target", "history-only")).toBeNull();
  find("model-target", "anthropic")!.click();
  expect(targetSelected).toHaveBeenCalledExactlyOnceWith("anthropic");
  control.loadCatalogTargets(context, "main", true);
  expect(catalogs).toHaveBeenCalledTimes(2);
});

it("ignores a late catalog response after the same client switches agents", async () => {
  const main = deferred<{ catalogs: ReturnType<typeof catalog>[] }>();
  const { control, context, request, find } = setup([luna], ["sessions.catalog.list"]);
  request.mockImplementation((_method: string, params: { agentId: string }) =>
    params.agentId === "main" ? main.promise : Promise.resolve({ catalogs: [catalog("research")] }),
  );
  control.loadCatalogTargets(context, "main", true);
  control.loadCatalogTargets(context, "research", true);
  await vi.waitFor(() => expect(find("model-target", "research")).not.toBeNull());
  main.resolve({ catalogs: [catalog("stale")] });
  await main.promise;
  expect(find("model-target", "research")).not.toBeNull();
  expect(find("model-target", "stale")).toBeNull();
});

it("omits a completed CLI group with no terminal-capable targets", async () => {
  const discovery = deferred<{ catalogs: ReturnType<typeof catalog>[] }>();
  const { control, context, request, draw } = setup([luna], ["sessions.catalog.list"]);
  request.mockImplementation(() => discovery.promise);
  control.loadCatalogTargets(context, "main", true);
  await vi.waitFor(() =>
    expect(draw().querySelector('[data-chat-model-target-group="cliAgents"]')).not.toBeNull(),
  );
  discovery.resolve({ catalogs: [catalog("history-only", false)] });
  await vi.waitFor(() =>
    expect(draw().querySelector('[data-chat-model-target-group="cliAgents"]')).toBeNull(),
  );
});

it("retires the first discovery when the same client switches A to B to A", async () => {
  const retired = deferred<{ catalogs: ReturnType<typeof catalog>[] }>();
  const current = deferred<{ catalogs: ReturnType<typeof catalog>[] }>();
  const { control, context, request, find } = setup([luna], ["sessions.catalog.list"]);
  request
    .mockImplementationOnce(() => retired.promise)
    .mockResolvedValueOnce({ catalogs: [catalog("research")] })
    .mockImplementationOnce(() => current.promise);
  control.loadCatalogTargets(context, "main", true);
  control.loadCatalogTargets(context, "research", true);
  control.loadCatalogTargets(context, "main", true);
  current.resolve({ catalogs: [catalog("current")] });
  await vi.waitFor(() => expect(find("model-target", "current")).not.toBeNull());
  retired.resolve({ catalogs: [catalog("stale")] });
  await retired.promise;
  flush();
  expect(find("model-target", "current"), "Retired A must not replace current A").not.toBeNull();
  expect(find("model-target", "stale")).toBeNull();
});
it.each([true, false])("checks cloud execution support: %s", (supported) => {
  const executionModes = supported ? (["worker-turn", "remote-exec"] as const) : undefined;
  const { control } = setup([]);
  vi.spyOn(control, "resolveAgentRuntime").mockReturnValue({
    id: "codex",
    source: "model",
    cloudPlacementSupported: supported,
    cloudPlacementExecutionMode: "remote-exec",
  });
  expect(
    control.cloudRuntimeUnsupportedReason({ id: "aws", providerId: "crabbox", executionModes }),
  ).toBe(supported ? undefined : "The codex harness doesn’t support cloud devices.");
});
it.each([true, false])(
  "requires device-placement metadata despite a support flag: %s",
  (supported) => {
    const { control } = setup([]);
    vi.spyOn(control, "resolveAgentRuntime").mockReturnValue({
      id: "codex",
      source: "model",
      devicePlacementSupported: true,
      devicePlacement: supported
        ? { requiredNodeCommands: [], consumesWorkerSlot: false }
        : undefined,
    });
    expect(control.devicePlacementUnsupportedReason()).toBe(
      supported ? undefined : "This harness doesn’t support paired devices.",
    );
  },
);
describe("configured defaults", () => {
  const models = ["default-model", "other-model"].map((id) =>
    testModel("openai", id, {
      reasoning: true,
      supportsFastMode: true,
    }),
  );
  const agent = { id: "main", model: { primary: "openai/default-model" }, thinkingDefault: "high" };
  const preference = {
    model: "openai/other-model",
    thinkingLevel: "low",
    fastMode: true,
    cyberAccessProgram: "daybreak_red" as const,
  };
  const savedDraft = {
    agentId: "main",
    model: preference.model,
    thinkingLevel: "low",
    cyberAccessProgram: "daybreak_blue" as const,
  };
  function setupDefaults() {
    const state = setup(models, [], agent);
    Object.assign(state.context, {
      config: { ...state.context.config, current: { newSessionModelDefaults: "configured" } },
    });
    return {
      ...state,
      load: (options: NewSessionModelLoadOptions = {}, id = "main") =>
        state.control.load(state.context, id, true, { agent, preference, ...options }),
      settled: () => waitForFast(() => expect(state.control.isRestoringPreference()).toBe(false)),
    };
  }

  it("keeps an explicit model link distinct from a case variant when defaults arrive again", async () => {
    const { control, load, settled } = setupDefaults();
    const initialModel = "openai/OTHER-MODEL";
    load({ initialModel });
    await settled();
    expect(control.modelForSubmission()).toBe(initialModel);
    load({ initialModel });
    await settled();
    expect(control.modelForSubmission()).toBe(initialModel);
  });

  it.each([false, true])(
    "uses a ready default alias without overriding a pinned runtime (reversed: %s)",
    async (reversed) => {
      const aliases = [
        testModel("codex", "default-model", {
          available: false,
          unavailableReason: "missing-auth",
          agentRuntime: { id: "codex", source: "provider" },
        }),
        testModel("openai", "default-model", {
          available: true,
          agentRuntime: { id: "openclaw", source: "provider" },
        }),
      ];
      const orderedAliases = reversed ? aliases.toReversed() : aliases;
      const { control, context } = setup(orderedAliases, [], agent);
      control.load(context, "main", true, { agent });
      await control.metadataRead;
      expect(control.modelSelectionBlockedReason(agent)).toBeUndefined();
      const target = (runtime: string) =>
        modelTarget.resolveDraftModelTarget(
          "openai/default-model",
          undefined,
          orderedAliases,
          runtime,
        )?.entry;
      expect(target("codex")?.unavailableReason).toBe("missing-auth");
      expect(target("openclaw")?.available).toBe(true);
    },
  );

  it.each([false, true])(
    "checks the linked model's account before Send (reversed: %s)",
    async (reversed) => {
      const rows = [
        testModel("fixture", "Voice", { available: false, unavailableReason: "missing-auth" }),
        testModel("fixture", "voice", { available: true }),
      ];
      const { control, context } = setup(reversed ? rows.toReversed() : rows);
      control.load(context, "main", true, { agent, initialModel: "fixture/Voice" });
      await control.metadataRead;
      expect(control.modelForSubmission()).toBe("fixture/Voice");
      expect(control.modelSelectionBlockedReason(agent)).toContain("No account is available");
      control.selectModel("fixture/voice");
      expect(control.modelForSubmission()).toBe("fixture/voice");
      expect(control.modelSelectionBlockedReason(agent)).toBeUndefined();
    },
  );

  it("keeps the linked model when only effort changed before a defaults refresh", async () => {
    const initialModel = "openai/OTHER-MODEL";
    const { control, context } = setup(
      [
        ...models,
        testModel("openai", "OTHER-MODEL", {
          reasoning: true,
          thinkingLevels: levels(["low", "high"]),
        }),
      ],
      [],
      agent,
    );
    control.load(context, "main", true, { agent, initialModel });
    await control.metadataRead;
    expect(control.modelForSubmission()).toBe(initialModel);
    const props = control.renderProps({ context, agent, agentId: "main", sending: false });
    props.onThinkingSelect?.("low", props.sessionKey);
    control.load(context, "main", true, { agent });
    expect(control.thinkingLevel).toBe("low");
    expect(control.modelForSubmission()).toBe(initialModel);
  });

  it("keeps the linked model while restoring late speed and Access preferences", async () => {
    const { control, load, settled } = setupDefaults();
    const initialModel = agent.model.primary;
    load({ initialModel, preference: null });
    await settled();
    load();
    await settled();
    expect({
      model: control.modelForSubmission(),
      fastMode: control.fastMode,
      access: control.accessProgramForSubmission(),
    }).toEqual({ model: initialModel, fastMode: true, access: preference.cyberAccessProgram });
  });

  it("preserves URL intent until the next agent", async () => {
    const { control, load, settled } = setupDefaults();
    load({ initialModel: preference.model });
    await settled();
    expect(control.selected).toBe(preference.model);
    expect(control.modelForSubmission()).toBe(preference.model);
    load();
    await settled();
    expect(control.selected).toBe(preference.model);
    load({ agent: { ...agent, id: "other" } }, "other");
    await settled();
    expect(control.selected).toBe("");
  });

  it("withholds unavailable model metadata while preserving the saved Access choice", async () => {
    const { request, control, load, settled } = setupDefaults();
    request.mockRejectedValue(new Error("offline"));
    load({ preference: { ...preference, agentRuntime: "stale-runtime" } });
    await settled();
    expect(control).toMatchObject({
      selected: "",
      agentRuntime: undefined,
      thinkingLevel: "",
      cyberAccessProgram: "daybreak_red",
    });
  });

  it.each(["optional", "required", "required-after-hydration"])(
    "restores a deliberate same-route draft choice after %s hydration",
    async (placement) => {
      const { control, load, settled } = setupDefaults();
      control.restoreDraftSelection(savedDraft);
      load({
        initialModel: "openai/default-model",
        configuredDefaults: placement === "required",
      });
      await settled();
      expect(control).toMatchObject({
        selected: "openai/other-model",
        thinkingLevel: "low",
        cyberAccessProgram: "daybreak_blue",
      });
      expect(control.draftSelection("main")).toMatchObject({
        model: "openai/other-model",
        thinkingLevel: "low",
        cyberAccessProgram: "daybreak_blue",
      });
      load({
        configuredDefaults: placement !== "optional",
      });
      expect(control).toMatchObject({ selected: "openai/other-model", thinkingLevel: "low" });
    },
  );

  it("hydrates late Fast Mode preferences independently of a restored model", async () => {
    const { request, control, find, load, settled } = setupDefaults();
    const catalogRead = deferred<{ models: typeof models }>();
    request.mockReturnValue(catalogRead.promise);
    load({ preference: null });
    control.restoreDraftSelection(savedDraft);
    load();
    catalogRead.resolve({ models });
    await settled();
    expect(control.fastMode).toBe(true);
    find("speed-option", "off")!.click();
    expect(control.fastMode).toBe(false);
    load();
    expect(control.fastMode).toBe(false);
  });

  it("hydrates late Access preferences after an effort choice", async () => {
    const { control, context, load, settled } = setupDefaults();
    load({ preference: null });
    await settled();
    const props = control.renderProps({ context, agent, agentId: "main", sending: false });
    props.onThinkingSelect?.("low", props.sessionKey);
    load();
    await settled();
    expect(control.thinkingLevel).toBe("low");
    expect(control.cyberAccessProgram).toBe("daybreak_red");
  });

  it("retires a consumed restored choice but preserves a newer deliberate choice", async () => {
    const { control, find, load, settled } = setupDefaults();
    load();
    await settled();
    control.restoreDraftSelection(savedDraft);
    expect(control.selected).toBe(savedDraft.model);
    control.restoreDraftSelection(undefined);
    expect(control).toMatchObject({
      selected: "",
      thinkingLevel: "",
      agentRuntime: undefined,
      fastMode: true,
    });
    expect(control.draftSelection("main")).toBeUndefined();
    control.restoreDraftSelection(savedDraft);
    find("model-option", "openai/default-model")!.click();
    control.restoreDraftSelection(undefined);
    expect(control.draftSelection("main")).toMatchObject({ model: "", thinkingLevel: "low" });
  });
});
it.each(["auto", "ultrafast"] as const)(
  "restores a standalone speed preference %s",
  async (fastMode) => {
    const { context, control, draw } = setup([
      {
        ...luna,
        reasoning: true,
        available: true,
        serviceTiers: ["ultrafast"],
      },
    ]);
    control.load(context, "main", true, { preference: { fastMode } });
    expect(control.isRestoringPreference()).toBe(true);
    await waitForFast(() => expect(control.fastMode).toBe(fastMode));
    const selected = fastMode === "auto" ? undefined : "ultrafast";
    const options = Array.from(
      draw().querySelectorAll<HTMLButtonElement>("[data-chat-speed-option]"),
    );
    expect(options).toHaveLength(3);
    for (const option of options) {
      expect(option.getAttribute("aria-checked")).toBe(
        String(option.dataset.chatSpeedOption === selected),
      );
    }
    control.load(context, "other", true);
    expect(control.fastMode).toBeUndefined();
  },
);

it("keeps a saved Fast preference without offering it on a route that excludes priority", async () => {
  const { context, control, draw, find } = setup([
    {
      ...luna,
      reasoning: true,
      available: true,
      supportsFastMode: true,
      supportsServiceTierRecovery: true,
      serviceTiers: ["default", "ultrafast"],
    },
  ]);
  control.load(context, "main", true, { preference: { fastMode: true } });
  await waitForFast(() => expect(control.fastMode).toBe(true));
  draw();
  expect(find("speed-option", "on")).toBeNull();
  expect(find("speed-option", "off")?.getAttribute("aria-checked")).toBe("true");
  expect(find("speed-option", "ultrafast")?.getAttribute("aria-checked")).toBe("false");
  expect(control.fastMode).toBe(true);
  find("speed-option", "ultrafast")!.click();
  draw();
  expect(control.fastMode).toBe("ultrafast");
  expect(find("speed-option", "on")).toBeNull();
  expect(find("speed-option", "ultrafast")?.getAttribute("aria-checked")).toBe("true");
  find("speed-option", "off")!.click();
  expect(control.fastMode).toBe(false);
});

it.each(["model", "runtime"] as const)(
  "clears an Ultrafast draft only on an explicit unsupported %s switch",
  async (switchKind) => {
    const agent = { id: "main", model: { primary: "openai/gpt-5.6-luna" } };
    const { context, control, find } = setup([
      {
        ...luna,
        reasoning: true,
        available: true,
        supportsFastMode: true,
        serviceTiers: ["default", "priority"],
      },
      {
        ...sol,
        available: true,
        supportsFastMode: true,
        serviceTiers: ["default", "priority", "ultrafast"],
        agentRuntime: { id: "openclaw", source: "model" },
        runtimeChoices: [
          {
            agentRuntime: { id: "codex", source: "model" },
            available: true,
            supportsFastMode: true,
            serviceTiers: ["default", "priority"],
          },
        ],
      },
    ]);
    control.load(context, "main", true, { agent, preference: { fastMode: "ultrafast" } });
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    expect(control.fastMode).toBe("ultrafast");
    control.selectModel("");
    expect(control.fastMode).toBe("ultrafast");

    control.selectModel("openai/gpt-5.6-sol");
    expect(control.fastMode).toBe("ultrafast");
    if (switchKind === "model") {
      find("model-option", "openai/gpt-5.6-luna")!.click();
    } else {
      find("model-runtime", "codex")!.click();
    }
    expect(control.modelForSubmission()).toBe(switchKind === "model" ? "" : "openai/gpt-5.6-sol");
    expect(control.agentRuntime).toBe(switchKind === "model" ? undefined : "codex");
    expect(control.fastMode).toBeUndefined();
    expect(find("speed-option", "off")?.getAttribute("aria-checked")).toBe("true");
  },
);

it.each(["unsupported", "supported", "unknown", "runtime", "proxy", "default"] as const)(
  "submits a restored Ultrafast preference without rewriting it (%s)",
  async (route) => {
    const model = "openai/speed-fixture";
    const { context } = contextWith([
      testModel("openai", "speed-fixture", {
        supportsFastMode: true,
        supportsServiceTierRecovery: route !== "proxy",
        ...(route === "unknown"
          ? {}
          : { serviceTiers: route === "supported" ? ["ultrafast"] : ["default", "priority"] }),
        ...(route === "runtime"
          ? {
              serviceTiers: ["ultrafast"],
              runtimeChoices: [
                {
                  agentRuntime: { id: "codex", source: "model" },
                  supportsFastMode: true,
                  serviceTiers: ["default", "priority"],
                },
              ],
            }
          : {}),
      }),
    ]);
    context.config.current.newSessionModelDefaults = "last-used";
    if (route === "default") {
      Object.assign(context.sessions.state.result!.defaults!, {
        model: "speed-fixture",
        modelProvider: "openai",
      });
    }
    const { state, persistModelPreference } = createRepositoryFixture();
    const control = managed.track(state.modelControl);
    const preference = {
      model: route === "default" ? "" : model,
      fastMode: "ultrafast" as const,
      ...(route === "runtime" ? { agentRuntime: "codex" } : {}),
    };
    control.load(context, "main", true, { preference });
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    const params = buildSelectedSessionCreateParams(state, {
      message: "Restored speed proof",
      visibility: "normal",
    });
    expect(params.model).toBe(route === "default" ? undefined : model);
    expect(params.fastMode).toBe("ultrafast");
    expect(control.fastMode).toBe("ultrafast");
    expect(preference.fastMode).toBe("ultrafast");
    expect(persistModelPreference).not.toHaveBeenCalled();
  },
);

it("keeps a fresh explicit speed choice in the create request after catalog refresh", async () => {
  const model = testModel("openai", "speed-fixture", {
    available: true,
    supportsFastMode: true,
    serviceTiers: ["default", "ultrafast"],
  });
  const { context, request } = contextWith([model]);
  const { state } = createRepositoryFixture();
  const control = managed.track(state.modelControl);
  control.load(context, "main", true);
  await control.metadataRead;
  control.selectModel("openai/speed-fixture");
  controlElement(renderControl(control, context, "main"), "speed-option", "ultrafast")!.click();
  request.mockResolvedValue({ models: [{ ...model, serviceTiers: ["default", "priority"] }] });
  invalidateModelCatalogCache(context.gateway.snapshot.client!);
  control.invalidate();
  control.load(context, "main", true);
  await control.metadataRead;
  expect(
    buildSelectedSessionCreateParams(state, {
      message: "Explicit speed proof",
      visibility: "normal",
    }),
  ).toMatchObject({ model: "openai/speed-fixture", fastMode: "ultrafast" });
});

it("clears speed when switching to a provider without a wire mapping", async () => {
  const { context, control, find } = setup([
    { ...luna, reasoning: true },
    testModel("ollama", "llama-4", { thinkingLevels: levels(["low", "high"], true) }),
  ]);
  control.load(context, "main", true);

  await vi.waitFor(() => expect(find("model-provider-toggle", "ollama")).not.toBeNull());
  find("model-provider-toggle", "ollama")!.click();
  flush();
  expect(find("model-option", "ollama/llama-4")).not.toBeNull();
  find("speed-option", "on")?.click();
  expect(control.fastMode).toBe(true);

  find("model-option", "ollama/llama-4")?.click();

  expect(control).toMatchObject({ selected: "ollama/llama-4", fastMode: undefined });
  expect(find("speed-option")).toBeNull();
});
it.each(["blue", "red"])(
  "applies supported speed choices when switching a Fast draft to Daybreak %s",
  async (color) => {
    const id = "gpt-daybreak-" + color + "-latest";
    const { context, control, draw, find } = setup([
      {
        ...luna,
        reasoning: true,
        supportsFastMode: true,
      },
      {
        id,
        name: "Daybreak",
        provider: "openai",
        reasoning: true,
        supportsFastMode: color === "blue",
        supportsServiceTierRecovery: true,
        serviceTiers: color === "blue" ? ["default", "priority"] : ["default"],
        effectiveFastMode: "ultrafast",
      },
    ]);
    control.load(context, "main", true);
    await waitForFast(() => {
      const container = draw();
      expect(modelOption(container, "openai/" + id)).not.toBeNull();
      expect(container.querySelector('[data-chat-speed-option="on"]')).not.toBeNull();
    });
    find("speed-option", "on")!.click();
    expect(control.fastMode).toBe(true);
    find("model-option", "openai/" + id)!.click();
    const container = draw();
    expect(control.selected).toBe("openai/" + id);
    if (color === "blue") {
      expect(find("speed-option", "on")?.getAttribute("aria-checked")).toBe("true");
    } else {
      expect(control.fastMode).toBeUndefined();
      expect(find("speed-option", "off")?.getAttribute("aria-checked")).toBe("false");
      expect(find("speed-option", "on")).toBeNull();
    }
    expect(find("speed-option", "ultrafast")).toBeNull();
    expect(container.querySelector("[data-chat-speed-option]:disabled")).toBeNull();
    expect(find("thinking-slider")?.disabled).not.toBe(true);
  },
);

describe("runtime choices", () => {
  const agent: GatewayAgentRow = { id: "main", model: { primary: "openai/gpt-5.6-sol" } };
  const runtime = (id: string, cloudPlacementExecutionMode: "worker-turn" | "remote-exec") => ({
    id,
    source: "model" as const,
    cloudPlacementSupported: true,
    cloudPlacementExecutionMode,
  });
  const models: ModelCatalogEntry[] = [
    {
      id: sol.id,
      provider: sol.provider,
      name: sol.name,
      available: true,
      contextWindow: 1_000_000,
      agentRuntime: runtime("openclaw", "worker-turn"),
      thinkingLevels: levels(["medium"], true),
      thinkingDefault: "medium",
      supportsTools: true,
      runtimeChoices: [
        {
          agentRuntime: runtime("codex", "remote-exec"),
          available: true,
          contextWindow: 200_000,
          contextWindows: [
            { id: "64k", label: "64K", contextWindow: 64_000 },
            { id: "200k", label: "200K", contextWindow: 200_000 },
          ],
          contextWindowDefault: "200k",
          thinkingLevels: levels(["high"], true),
          thinkingDefault: "high",
        },
      ],
    },
  ];

  it("persists the same-name runtime and its capabilities, then restores the configured runtime", async () => {
    const { context } = contextWith(models);
    const gatewayUrl = "ws://runtime-choice.example";
    const changed = vi.fn((selection) =>
      replaceBrowserPreference(gatewayUrl, "main", {
        ...loadNewSessionPreference(gatewayUrl, "main"),
        ...selection,
      }),
    );
    const control = managed.make(() => undefined, changed);
    const { draw, find } = controlQueries(control, context, "main", agent);
    control.load(context, "main", true, { agent });
    try {
      await vi.waitFor(() => expect(find("model-runtime", "codex")).not.toBeNull());
      find("model-runtime", "codex")!.click();
      expect(control).toMatchObject({ selected: "openai/gpt-5.6-sol", agentRuntime: "codex" });
      const container = draw();
      const picker = container.querySelector<HTMLDetailsElement>(".chat-controls__model-picker")!;
      if (!picker.open) {
        picker.querySelector("summary")!.click();
        flush();
      }
      container.querySelector<HTMLButtonElement>(".chat-controls__context-trigger")!.click();
      flush();
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
        .find((item) => item.textContent?.trim() === "64K")!
        .click();
      expect(control.contextWindow).toBe("64k");
      const changesBeforeReselect = changed.mock.calls.length;
      find("model-runtime", "codex")!.click();
      expect(control.contextWindow).toBe("64k");
      expect(changed).toHaveBeenCalledTimes(changesBeforeReselect);
      expect(control.resolveAgentRuntime({ agent, context })?.cloudPlacementExecutionMode).toBe(
        "remote-exec",
      );
      expect(
        control.cloudRuntimeUnsupportedReason({
          id: "worker",
          providerId: "example",
          executionModes: ["worker-turn"],
        }),
      ).toContain("codex runtime");
      const selected = draw();
      expect(
        selected.querySelectorAll('[data-chat-model-option][aria-selected="true"]'),
      ).toHaveLength(1);
      expect(find("model-runtime", "codex")?.getAttribute("aria-selected")).toBe("true");
      expect(find("thinking-option", "medium")).toBeNull();
      expect(loadNewSessionPreference(gatewayUrl, "main")).toMatchObject({
        model: "openai/gpt-5.6-sol",
        agentRuntime: "codex",
      });
      const { state } = createRepositoryFixture();
      managed.track(state.modelControl);
      state.modelControl.agentRuntime = control.agentRuntime;
      vi.spyOn(state.modelControl, "modelForSubmission").mockReturnValue(
        control.modelForSubmission(),
      );
      expect(
        buildSelectedSessionCreateParams(state, {
          message: "hello",
          visibility: "normal",
        }),
      ).toMatchObject({ model: "openai/gpt-5.6-sol", agentRuntime: "codex" });
      control.reset();
      control.load(context, "main", true, {
        agent,
        preference: loadNewSessionPreference(gatewayUrl, "main"),
      });
      await vi.waitFor(() => expect(control.agentRuntime).toBe("codex"));
      picker.querySelector("summary")!.click();
      flush();
      find("model-runtime", "openclaw")!.click();
      expect(control.modelForSubmission()).toBe("");
      expect(control.agentRuntime).toBeUndefined();
      expect(loadNewSessionPreference(gatewayUrl, "main")?.agentRuntime).toBeUndefined();
    } finally {
      control.reset();
      localStorage.removeItem(`openclaw.new-session.preferences.v1:${gatewayUrl}`);
    }
  });

  it("blocks a saved runtime that is no longer offered instead of silently selecting the default", async () => {
    const { runtimeChoices: _choices, ...base } = models[0]!;
    const { context } = contextWith([base]);
    const changed = vi.fn();
    const control = managed.make(() => undefined, changed);
    control.load(context, "main", true, {
      agent,
      preference: { model: "openai/gpt-5.6-sol", agentRuntime: "codex" },
    });

    await vi.waitFor(() =>
      expect(control.modelSelectionBlockedReason(agent)).toBe("Models unavailable"),
    );
    expect(control.agentRuntime).toBe("codex");
    expect(control.modelForSubmission()).toBe("openai/gpt-5.6-sol");
    expect(changed).not.toHaveBeenCalled();
  });
});

it("preserves an explicit Access choice across model and catalog changes", async () => {
  const availableAccessPrograms: ModelCatalogEntry["availableAccessPrograms"] = {
    cyber: ["standard", "daybreak_blue", "daybreak_red"],
  };
  const { context, control, changed, request } = setup([
    { ...luna, availableAccessPrograms },
    { ...sol, availableAccessPrograms },
  ]);
  const preference = { cyberAccessProgram: "daybreak_blue" as const };
  control.load(context, "main", true, { preference });
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  expect(control.cyberAccessProgram).toBe("daybreak_blue");
  const controls = control.renderProps({ agentId: "main", context, sending: false });
  expect(controls.requestedAccessProgram).toBe("daybreak_blue");
  controls.onAccessProgramSelect?.("daybreak_red", controls.sessionKey);
  expect(changed).toHaveBeenLastCalledWith(
    expect.objectContaining({ cyberAccessProgram: "daybreak_red" }),
  );
  control.selectModel("openai/gpt-5.6-sol");
  expect(control.draftSelection("main")).toMatchObject({ cyberAccessProgram: "daybreak_red" });
  request.mockResolvedValue({ models: [] });
  invalidateModelCatalogCache(context.gateway.snapshot.client!);
  control.invalidate();
  control.load(context, "main", true, { preference });
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  expect(control.cyberAccessProgram).toBe("daybreak_red");
  control.load(context, "other", true);
  expect(control.cyberAccessProgram).toBeUndefined();
});

it.each(["configured", null, "last-used"] as const)(
  "keeps Access separate from model-default policy (%s)",
  async (policy) => {
    const model = {
      ...luna,
      availableAccessPrograms: {
        cyber: [
          "standard",
          "daybreak_blue",
          "daybreak_red",
        ] satisfies import("../../api/types.ts").CyberAccessProgram[],
      },
      cyberAccessProgramDefault: "daybreak_blue" as const,
    };
    const { context, control } = setup([model]);
    context.config.current.newSessionModelDefaults = policy;
    control.load(context, "main", true, {
      preference: { cyberAccessProgram: "daybreak_red" },
    });
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    expect(control.accessProgramForSubmission()).toBe("daybreak_red");
    const props = control.renderProps({ context, agentId: "main", sending: false });
    props.onAccessProgramSelect?.("standard", props.sessionKey);
    expect(control.accessProgramForSubmission()).toBe("standard");
  },
);

const daybreakMainline: ModelCatalogEntry = {
  ...luna,
  availableAccessPrograms: { cyber: ["standard", "daybreak_blue"] },
  cyberAccessProgramDefault: "standard",
};
const daybreakCyber: ModelCatalogEntry = {
  ...sol,
  availableAccessPrograms: { cyber: ["daybreak_red"] },
  cyberAccessProgramDefault: "standard",
};

it.each([
  { programs: { cyber: ["standard"] }, expected: "standard" },
  { programs: { cyber: [] }, expected: "standard" },
  { programs: undefined, expected: "daybreak_blue" },
] satisfies {
  programs: ModelCatalogEntry["availableAccessPrograms"];
  expected: CyberAccessProgram | undefined;
}[])("submits a compatible draft choice with advertised programs $programs", async (scenario) => {
  const model: ModelCatalogEntry = {
    ...sol,
    availableAccessPrograms: scenario.programs,
    cyberAccessProgramDefault: "daybreak_blue",
  };
  const { context, control } = setup([daybreakMainline, model]);
  const agent = { id: "main", model: { primary: `openai/${model.id}` } };
  control.load(context, "main", true, {
    agent,
    preference: { cyberAccessProgram: "daybreak_blue" },
  });
  await control.metadataRead;
  expect(control.accessProgramForSubmission()).toBe(scenario.expected);
  control.selectModel(`openai/${daybreakMainline.id}`);
  expect(control.draftSelection("main")?.cyberAccessProgram).toBe(scenario.expected);
});

it("never escalates to Daybreak Red on model switch, and downgrades explicit Red back to Blue", async () => {
  const { context, control, changed } = setup([daybreakMainline, daybreakCyber]);
  const agent = { id: "main", model: { primary: "openai/" + daybreakMainline.id } };
  control.load(context, "main", true, { agent });
  await control.metadataRead;
  changed.mockClear();
  control.selectModel("openai/" + daybreakCyber.id);
  expect(changed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      model: "openai/" + daybreakCyber.id,
    }),
  );
  expect(control.accessProgramForSubmission()).toBe("standard");
  const props = control.renderProps({ context, agentId: "main", agent, sending: false });
  props.onAccessProgramSelect?.("daybreak_red", props.sessionKey);
  expect(control.accessProgramForSubmission()).toBe("daybreak_red");
  control.selectModel("openai/" + daybreakMainline.id);
  expect(control.draftSelection("main")?.cyberAccessProgram).toBe("daybreak_blue");
});

it("keeps a configured Daybreak default on when switching to a Standard-default model", async () => {
  const configuredBlue: ModelCatalogEntry = {
    ...sol,
    availableAccessPrograms: { cyber: ["standard", "daybreak_blue"] },
    cyberAccessProgramDefault: "daybreak_blue",
  };
  const { context, control } = setup([configuredBlue, daybreakMainline]);
  const agent = { id: "main", model: { primary: "openai/" + configuredBlue.id } };
  control.load(context, "main", true, { agent });
  await control.metadataRead;
  expect(control.accessProgramForSubmission()).toBe("daybreak_blue");
  control.selectModel("openai/" + daybreakMainline.id);
  expect(control.accessProgramForSubmission()).toBe("daybreak_blue");
});

it("downgrades an explicit Red draft to Blue when switching to a Blue model", async () => {
  const { context, control } = setup([daybreakMainline, daybreakCyber]);
  const agent = { id: "main", model: { primary: "openai/" + daybreakCyber.id } };
  control.load(context, "main", true, {
    agent,
    preference: { cyberAccessProgram: "daybreak_red" },
  });
  await control.metadataRead;
  expect(control.accessProgramForSubmission()).toBe("daybreak_red");
  control.selectModel("openai/" + daybreakMainline.id);
  expect(control.accessProgramForSubmission()).toBe("daybreak_blue");
});

it.each([
  { model: daybreakMainline, expected: "standard" },
  {
    model: { ...daybreakMainline, cyberAccessProgramDefault: "daybreak_blue" },
    expected: "daybreak_blue",
  },
  { model: daybreakCyber, expected: "standard" },
] satisfies { model: ModelCatalogEntry; expected: string }[])(
  "commits the displayed first-use Access as $expected",
  async ({ model, expected }) => {
    const { context, control, changed } = setup([model]);
    const agent = { id: "main", model: { primary: "openai/" + model.id } };
    control.load(context, "main", true, { agent });
    await control.metadataRead;
    expect(
      control.renderProps({ context, agentId: "main", agent, sending: false })
        .requestedAccessProgram,
    ).toBe(expected);
    expect(control.accessProgramForSubmission()).toBe(expected);
    control.initializeAccessProgram();
    expect(changed).toHaveBeenLastCalledWith(
      expect.objectContaining({ cyberAccessProgram: expected }),
    );
  },
);

const placeholderLevels = (ids: string[]) => [
  ...levels(ids).map((level) => Object.assign(level, { fallback: true as const })),
  ...levels(["ultra"]),
];
const startupRoster = {
  id: "main",
  model: { primary: "openai/gpt-5.6-sol" },
  agentRuntime: { id: "auto", source: "implicit" as const },
  thinkingLevels: placeholderLevels(["off", "minimal", "low", "medium", "high"]),
};
const recoveredSol = {
  ...sol,
  agentRuntime: { id: "openclaw", source: "model" as const },
  thinkingLevels: levels(["low", "medium", "high", "xhigh", "ultra"]),
  thinkingDefault: "medium",
};
function setupRecovered(
  preference: { model?: string; thinkingLevel?: string; fastMode?: boolean },
  models: ModelCatalogEntry[] = [recoveredSol],
  agent: GatewayAgentRow = startupRoster,
) {
  const state = contextWith(models);
  state.context.config.current.newSessionModelDefaults = "last-used";
  const changed = vi.fn<ModelSelectionChange>();
  const control = managed.make(() => undefined, changed);
  control.load(state.context, "main", true, { agent, preference });
  const slider = () =>
    renderControl(control, state.context, "main", agent).querySelector<HTMLElement>(
      "[data-chat-thinking-slider]",
    )?.dataset.chatThinkingValues;
  return { control, changed, slider, context: state.context, agent, state };
}

it("shows the recovered effort slider over a startup fallback roster", async () => {
  const { control, changed, slider } = setupRecovered({ thinkingLevel: "high" });
  await waitForFast(() => expect(slider()).toBe("default,low,medium,high,xhigh,ultra"));
  expect(control.thinkingLevel).toBe("high");
  expect(changed).not.toHaveBeenCalled();
});

it.each([
  { roster: "a placeholder roster", agent: startupRoster, stops: "low,medium,high,xhigh,ultra" },
  {
    roster: "an inherited roster of another runtime",
    agent: { ...startupRoster, agentRuntime: { id: "codex", source: "implicit" as const } },
    stops: "default,ultra",
  },
  {
    roster: "a roster sharing only placeholders and Ultra",
    agent: { ...startupRoster, thinkingLevels: placeholderLevels(["off"]) },
    stops: "low,medium,high,xhigh,ultra",
  },
])("keeps every level offered over $roster through the next load", async ({ agent, stops }) => {
  const offCatalog = {
    ...recoveredSol,
    thinkingLevels: [
      ...levels(["off"]).map((level) => Object.assign(level, { fallback: true as const })),
      ...recoveredSol.thinkingLevels,
    ],
  };
  const { control, changed, slider, context } = setupRecovered({}, [offCatalog], agent);
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  await waitForFast(() =>
    expect(
      control.renderProps({ context, agent, agentId: "main", sending: false }).modelCatalog,
    ).toHaveLength(1),
  );
  flush();
  expect(slider()).toBe(stops);
  for (const level of stops.split(",").filter((stop) => stop !== "default")) {
    const props = control.renderProps({ context, agent, agentId: "main", sending: false });
    props.onThinkingSelect?.(level, props.sessionKey);
    control.load(context, "main", true, { agent, preference: { thinkingLevel: level } });
    flush();
    expect(control.thinkingLevel).toBe(level);
    expect(changed.mock.lastCall?.[0]).toMatchObject({ thinkingLevel: level });
  }
});

it("offers the whole catalog ladder for an explicitly selected model", async () => {
  const { slider } = setupRecovered({ model: "openai/gpt-5.6-sol" });
  await waitForFast(() => expect(slider()).toBe("low,medium,high,xhigh,ultra"));
});

it("leaves the slider of a different concrete runtime unchanged", async () => {
  const { slider } = setupRecovered({}, [recoveredSol], {
    ...startupRoster,
    agentRuntime: { id: "codex", source: "implicit" },
    thinkingLevels: undefined,
    thinkingDefault: "medium",
  });
  await waitForFast(() => expect(slider()).toBe("low,medium,high,xhigh,ultra"));
});

it("keeps a saved Extra high that the recovered catalog offers", async () => {
  const { control, changed, slider } = setupRecovered({ thinkingLevel: "xhigh" });
  await waitForFast(() => expect(slider()).toBe("default,low,medium,high,xhigh,ultra"));
  expect(control.thinkingLevel).toBe("xhigh");
  expect(changed).not.toHaveBeenCalled();
});

it.each([
  { recoverEffortLevels: false, expected: ["off", "minimal", "low", "medium", "high", "ultra"] },
  { recoverEffortLevels: true, expected: ["low", "medium", "high", "xhigh", "ultra"] },
])("recovers effort levels only when the caller asks %j", ({ recoverEffortLevels, expected }) => {
  const { thinkingDefaults } = modelTarget.resolveDraftModelControls({
    model: "",
    selection: { contextWindow: "", thinkingLevel: "" },
    metadata: {
      ...modelTarget.createEmptyDraftModelMetadata(),
      hasSnapshot: true,
      catalog: [recoveredSol],
    },
    agent: startupRoster,
    recoverEffortLevels,
  });
  expect(thinkingDefaults.thinkingLevels?.map(({ id }) => id)).toEqual(expected);
});

it.each([
  { picker: "the recovered default model", model: "", recover: true, expected: ",low,ultra" },
  { picker: "a caller without recovery", model: "", recover: false, expected: ",ultra" },
  {
    picker: "another model with its own stops",
    model: "openai/demo",
    recover: true,
    expected: "low,medium,ultra",
  },
])("adds Default only when recovery removed it from $picker", ({ model, recover, expected }) => {
  const rows = [
    { ...recoveredSol, thinkingLevels: levels(["low", "ultra"]) },
    { ...recoveredSol, id: "demo", thinkingLevels: levels(["low", "medium", "ultra"]) },
  ];
  const { thinkingDefaults, thinkingSession } = modelTarget.resolveDraftModelControls({
    model,
    selection: { contextWindow: "", thinkingLevel: "ultra" },
    metadata: { ...modelTarget.createEmptyDraftModelMetadata(), hasSnapshot: true, catalog: rows },
    agent: { ...startupRoster, thinkingLevels: placeholderLevels(["off", "low", "ultra"]) },
    recoverEffortLevels: recover,
  });
  const { options } = resolveChatThinkingSelectState({
    catalog: rows,
    defaults: thinkingDefaults,
    session: thinkingSession,
    sessionKey: "",
    sessionsResult: null,
  });
  expect(options.map(({ value }) => value).join(",")).toBe(expected);
});

function openCreate(
  reply: object,
  preference: { model?: string; thinkingLevel?: string },
  agent: GatewayAgentRow = startupRoster,
) {
  const animate = () => ({ cancel: () => undefined });
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
  onTestFinished(() => void Reflect.deleteProperty(Element.prototype, "animate"));
  const { context, request, emitCatalogChanged } = contextWith([]);
  context.config.current.newSessionModelDefaults = "last-used";
  request.mockResolvedValueOnce(reply);
  const { state } = createRepositoryFixture();
  const control = managed.track(state.modelControl);
  control.load(context, "main", true, { agent, preference });
  const render = () => renderControl(control, context, "main", agent);
  const slider = () => render().querySelector<HTMLInputElement>("[data-chat-thinking-slider]");
  const stops = () => slider()?.dataset.chatThinkingValues?.split(",") ?? [];
  const settle = async () => {
    await control.metadataRead?.catch(() => undefined);
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  };
  return {
    stops,
    settle,
    onlyStop: () => render().querySelector<HTMLButtonElement>("[data-chat-thinking-option]"),
    refresh: async (next: Promise<object>) => {
      const calls = request.mock.calls.length;
      request.mockImplementationOnce(() => next);
      emitCatalogChanged();
      await waitForFast(() => expect(request.mock.calls.length).toBeGreaterThan(calls));
      await settle();
    },
    pick: (stop: string) => {
      const input = slider()!;
      input.value = String(stops().indexOf(stop));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      flush();
    },
    sent: () =>
      buildSelectedSessionCreateParams(state, { message: "Effort", visibility: "normal" })
        .thinkingLevel,
  };
}

const confirmedRoster = {
  ...startupRoster,
  agentRuntime: recoveredSol.agentRuntime,
  thinkingLevels: levels(["low", "high"]),
};

it.each([
  {
    name: "a recovered default model with a saved level",
    saved: "high",
    stops: ["default", "low", "medium", "high", "xhigh", "ultra"],
  },
  {
    name: "a default model with mandatory reasoning and a saved level",
    saved: "xhigh",
    row: { reasoning: false },
    stops: ["default", "low", "medium", "high", "xhigh", "ultra"],
  },
  {
    name: "a model without reasoning that lists Ultra",
    model: "openai/gpt-5.6-sol",
    row: { reasoning: false, thinkingLevels: levels(["off", "ultra"]) },
    stops: ["off", "ultra"],
  },
  {
    name: "the default model over a roster with more levels",
    agent: confirmedRoster,
    row: { thinkingLevels: levels(["low"]) },
    stops: ["low", "high"],
  },
  {
    name: "the default model picked by name over a roster with more levels",
    model: "openai/gpt-5.6-sol",
    agent: confirmedRoster,
    row: { thinkingLevels: levels(["low"]) },
    stops: ["low", "high"],
  },
])("sends every level the slider offers for $name", async ({ model, saved, agent, row, stops }) => {
  const draft = openCreate(
    { models: [{ ...recoveredSol, ...row }] },
    { model, thinkingLevel: saved },
    agent,
  );
  await draft.settle();
  expect(draft.stops()).toEqual(stops);
  expect(draft.sent()).toBe(saved);
  const sent = stops.map((stop) => {
    draft.pick(stop);
    return draft.sent() ?? "default";
  });
  expect(sent).toEqual(stops);
});

it.each([
  { caller: "a scheduled job", recoverEffortLevels: undefined, reasoning: true, expected: "" },
  { caller: "New Session", recoverEffortLevels: true, reasoning: true, expected: "xhigh" },
  {
    caller: "New Session with mandatory reasoning",
    recoverEffortLevels: true,
    reasoning: false,
    expected: "xhigh",
  },
])("checks a level for $caller", ({ recoverEffortLevels, reasoning, expected }) => {
  const { thinkingLevel } = modelTarget.reconcileDraftModelSelection({
    model: "",
    thinkingLevel: "xhigh",
    agent: startupRoster,
    catalog: [{ ...recoveredSol, reasoning }],
    recoverEffortLevels,
  });
  expect(thinkingLevel).toBe(expected);
});

it("sends a picked level through a partial list and a failed refresh", async () => {
  const draft = openCreate({ models: [recoveredSol] }, {});
  await draft.settle();
  draft.pick("xhigh");
  await draft.refresh(
    Promise.resolve({ models: [testModel("demo", "low")], pendingProviders: ["openai"] }),
  );
  expect(draft.stops()).toEqual(["default", "ultra"]);
  expect(draft.sent()).toBe("xhigh");
  await draft.refresh(Promise.reject(new Error("refresh failed")));
  expect(draft.sent()).toBe("xhigh");
});

it("sends a saved level while the first list lacks the default model", async () => {
  const draft = openCreate(
    { models: [testModel("demo", "low")], pendingProviders: ["openai"] },
    { thinkingLevel: "xhigh" },
  );
  await draft.settle();
  expect(draft.sent()).toBe("xhigh");
  await draft.refresh(Promise.resolve({ models: [recoveredSol] }));
  expect(draft.stops()).toContain("xhigh");
  expect(draft.sent()).toBe("xhigh");
});

it("sends a saved level while a listed default model still has placeholder levels", async () => {
  const provisional = {
    ...recoveredSol,
    thinkingLevels: placeholderLevels(["off", "low", "medium", "high"]),
  };
  const draft = openCreate(
    { models: [provisional], pendingProviders: ["openai"] },
    { thinkingLevel: "xhigh" },
  );
  await draft.settle();
  expect(draft.sent()).toBe("xhigh");
  await draft.refresh(Promise.resolve({ models: [recoveredSol] }));
  expect(draft.sent()).toBe("xhigh");
});

it.each([
  { saved: "medium", pending: [], expected: undefined },
  { saved: "medium", pending: ["other"], expected: undefined },
  { saved: "medium", pending: ["openai"], expected: undefined },
  { saved: "high", pending: [], expected: "high" },
  { saved: "high", pending: ["other"], expected: "high" },
])(
  "restores only a confirmed level of a mandatory model: $saved, pending $pending",
  async (row) => {
    const mandatory = {
      ...recoveredSol,
      reasoning: false,
      thinkingLevels: [...placeholderLevels(["medium"]), ...levels(["high", "ultra"])],
    };
    const draft = openCreate(
      { models: [mandatory], pendingProviders: row.pending },
      { model: "openai/gpt-5.6-sol", thinkingLevel: row.saved },
    );
    await draft.settle();
    expect(draft.sent()).toBe(row.expected);
  },
);

it.each([
  { pending: ["openai"], expected: "xhigh" },
  { pending: ["other"], expected: undefined },
])("keeps a level over placeholders only while $pending is the model's provider", async (row) => {
  const provisional = { ...recoveredSol, thinkingLevels: placeholderLevels(["low", "high"]) };
  const draft = openCreate(
    { models: [provisional], pendingProviders: row.pending },
    { model: "openai/gpt-5.6-sol", thinkingLevel: "xhigh" },
  );
  await draft.settle();
  expect(draft.sent()).toBe(row.expected);
});

it.each([
  { reasoning: false, saved: "high", offered: levels(["off", "ultra"]) },
  { reasoning: false, saved: "ultra", offered: levels(["off", "ultra"]) },
  { reasoning: false, saved: "high", offered: [] },
  { reasoning: false, saved: "high", offered: placeholderLevels(["low"]) },
  { reasoning: false, saved: "xhigh", offered: levels(["low", "xhigh"]) },
  {
    reasoning: false,
    saved: "high",
    offered: levels(["high", "ultra"]),
    sent: "high",
    named: "high",
  },
  { reasoning: true, saved: "xhigh", offered: levels(["low", "xhigh"]), named: "xhigh" },
  { reasoning: true, saved: "high", offered: levels(["low", "xhigh"]), sent: "high" },
])("checks a saved $saved over an older roster, reasoning $reasoning, $offered", (row) => {
  const models = [{ ...recoveredSol, reasoning: row.reasoning, thinkingLevels: row.offered }];
  for (const pendingProviders of [[], ["other"], ["openai"]]) {
    for (const model of ["", "openai/gpt-5.6-sol"]) {
      const { thinkingLevel } = modelTarget.reconcileDraftModelSelection({
        model,
        thinkingLevel: row.saved,
        agent: confirmedRoster,
        catalog: models,
        pendingProviders,
        recoverEffortLevels: true,
      });
      const { thinkingDefaults, thinkingSession } = modelTarget.resolveDraftModelControls({
        model,
        selection: { contextWindow: "", thinkingLevel },
        metadata: {
          ...modelTarget.createEmptyDraftModelMetadata(),
          hasSnapshot: true,
          catalog: models,
          pendingProviders,
        },
        agent: confirmedRoster,
        recoverEffortLevels: true,
      });
      const { options } = resolveChatThinkingSelectState({
        catalog: models,
        defaults: thinkingDefaults,
        session: thinkingSession,
        sessionKey: "",
        sessionsResult: null,
      });
      expect(options.map(({ value }) => value)).toEqual(["low", "high"]);
      expect(thinkingLevel).toBe((model ? row.named : row.sent) ?? "");
    }
  }
});

it.each([
  { model: undefined, saved: "high", offered: ["high", "ultra"], expected: "high" },
  { model: "openai/gpt-5.6-sol", saved: "xhigh", offered: ["low", "xhigh"], expected: undefined },
])("sends $expected for a saved $saved over an older roster", async (row) => {
  const draft = openCreate(
    { models: [{ ...recoveredSol, reasoning: false, thinkingLevels: levels(row.offered) }] },
    { model: row.model, thinkingLevel: row.saved },
    confirmedRoster,
  );
  await draft.settle();
  expect(draft.stops()).toEqual(["low", "high"]);
  expect(draft.sent()).toBe(row.expected);
});

it.each([
  { pending: ["openai"], expected: "xhigh" },
  { pending: ["other"], expected: undefined },
])("keeps a restricted model's level while $pending is loading", async ({ pending, expected }) => {
  const provisional = { ...recoveredSol, thinkingLevels: placeholderLevels(["low", "high"]) };
  const modelSelectionPolicy = { restricted: true, defaultModel: "openai/gpt-5.6-sol" };
  const draft = openCreate(
    { models: [provisional], pendingProviders: pending, modelSelectionPolicy },
    { model: "openai/gpt-5.6-sol", thinkingLevel: "xhigh" },
  );
  await draft.settle();
  expect(draft.sent()).toBe(expected);
});

it("clears a picked Off with Default once the model lists only Off", async () => {
  const row = { ...recoveredSol, reasoning: false };
  const draft = openCreate({ models: [{ ...row, thinkingLevels: levels(["off", "low"]) }] }, {});
  await draft.settle();
  draft.pick("off");
  await draft.refresh(Promise.resolve({ models: [{ ...row, thinkingLevels: levels(["off"]) }] }));
  expect(draft.sent()).toBe("off");
  expect(draft.onlyStop()?.disabled).toBe(false);
  draft.onlyStop()?.click();
  expect(draft.sent()).toBeUndefined();
});

it.each([
  { offered: ["off"], expected: undefined },
  { offered: ["off", "ultra"], expected: "off" },
])("restores a saved Off of a model without reasoning that lists $offered", async (row) => {
  const draft = openCreate(
    { models: [{ ...recoveredSol, reasoning: false, thinkingLevels: levels(row.offered) }] },
    { thinkingLevel: "off" },
  );
  await draft.settle();
  expect(draft.sent()).toBe(row.expected);
});

it("keeps a saved level that the recovered list omits until Default clears it", async () => {
  const draft = openCreate(
    { models: [{ ...recoveredSol, thinkingLevels: levels(["low", "medium"]) }] },
    { thinkingLevel: "high" },
  );
  await draft.settle();
  expect(draft.stops()).toEqual(["default", "low", "medium"]);
  expect(draft.sent()).toBe("high");
  draft.pick("default");
  expect(draft.sent()).toBeUndefined();
});

describe("Effort edits and the remembered model", () => {
  const row = (provider: string, id: string, efforts = ["low", "high", "xhigh"]) =>
    testModel(provider, id, { reasoning: true, thinkingLevels: levels(efforts) });
  const fallback = row("example", "default");
  const remembered = row("remembered", "a");
  const agent = { id: "main", model: { primary: "example/default" } };
  const partial = { models: [fallback], pendingProviders: ["remembered"] };
  const failed = { models: [fallback], refreshFailed: true };
  const complete = { models: [fallback, remembered] };
  const removed = { models: [fallback] };
  const rememberedHigh = { model: "remembered/a", thinkingLevel: "high" };

  function remember(saved: NewSessionPreference, policy: "last-used" | "configured" = "last-used") {
    const state = contextWith([fallback]);
    state.context.config.current.newSessionModelDefaults = policy;
    const store = { main: { ...saved } } as Record<string, NewSessionPreference>;
    let agentId = "main";
    const control = managed.make(
      () => undefined,
      (patch, patchSaved) => {
        const change = patchSaved ? patchSaved(store[agentId]) : patch;
        store[agentId] = { ...store[agentId], ...change };
      },
    );
    const load = (id = agentId) => {
      agentId = id;
      control.load(state.context, id, true, {
        agent: { ...agent, id },
        preference: { ...store[id] },
      });
    };
    const props = () =>
      control.renderProps({ context: state.context, agent, agentId, sending: false });
    return {
      control,
      store,
      load,
      effort: (level: string) => props().onThinkingSelect?.(level, props().sessionKey),
      speed: () => props().onFastModeSelect?.("on", props().sessionKey),
      open: async (result: object) => {
        state.request.mockResolvedValue(result);
        load();
        await control.metadataRead;
      },
      reconnect: async (result: object) => {
        const snapshot: { client: unknown } = state.context.gateway.snapshot;
        snapshot.client = { request: state.request };
        state.request.mockResolvedValue(result);
        load();
        await control.metadataRead;
      },
      publish: async (result: object) => {
        const calls = state.request.mock.calls.length;
        state.request.mockImplementation(async () => {
          if (result instanceof Error) {
            throw result;
          }
          return result;
        });
        state.emitCatalogChanged();
        await waitForFast(() => expect(state.request.mock.calls.length).toBeGreaterThan(calls));
        await control.metadataRead?.catch(() => undefined);
      },
    };
  }
  type Draft = ReturnType<typeof remember>;

  it.each<[string, NewSessionPreference, (draft: Draft) => unknown, NewSessionPreference]>([
    [
      "keeps both while a provider is pending",
      rememberedHigh,
      async (draft) => {
        await draft.open(partial);
        draft.effort("low");
        expect(draft.control.thinkingLevel).toBe("low");
      },
      rememberedHigh,
    ],
    [
      "keeps both after a failed refresh",
      rememberedHigh,
      async (draft) => {
        await draft.open(failed);
        draft.effort("low");
      },
      rememberedHigh,
    ],
    [
      "keeps both through a second edit after the model returns",
      rememberedHigh,
      async (draft) => {
        await draft.open(partial);
        draft.effort("low");
        await draft.publish(complete);
        draft.effort("xhigh");
      },
      rememberedHigh,
    ],
    [
      "keeps both when the reloaded draft level is unsupported",
      rememberedHigh,
      async (draft) => {
        await draft.open(partial);
        draft.effort("xhigh");
        draft.load();
        await draft.publish({ models: [row("example", "default", ["low"]), remembered] });
      },
      rememberedHigh,
    ],
    [
      "keeps a picked model that a reconnect no longer lists",
      { thinkingLevel: "high" },
      async (draft) => {
        await draft.open(complete);
        draft.control.selectModel("remembered/a");
        expect(draft.store.main).toMatchObject(rememberedHigh);
        await draft.reconnect(partial);
        draft.effort("low");
      },
      rememberedHigh,
    ],
    [
      "leaves a confirmed removal to the next draft after an Effort edit",
      rememberedHigh,
      async (draft) => {
        await draft.open(partial);
        draft.effort("low");
        await draft.publish(removed);
        expect(draft.control.thinkingLevel).toBe("low");
      },
      rememberedHigh,
    ],
    [
      "keeps both when an access policy hides the model",
      rememberedHigh,
      async (draft) => {
        const modelSelectionPolicy = { restricted: true, defaultModel: "example/default" };
        await draft.open({ ...removed, modelSelectionPolicy });
        expect(draft.control.selected).toBe("");
      },
      rememberedHigh,
    ],
    [
      "keeps a Default saved elsewhere when the removal is confirmed",
      rememberedHigh,
      async (draft) => {
        await draft.open(partial);
        draft.store.main = { model: "", thinkingLevel: "high" };
        await draft.publish(removed);
      },
      { model: "", thinkingLevel: "high" },
    ],
    [
      "keeps the level of the same model saved with another runtime",
      { ...rememberedHigh, agentRuntime: "openclaw" },
      async (draft) => {
        const agentRuntime = { id: "openclaw", source: "model" };
        await draft.open({ models: [fallback, { ...remembered, agentRuntime }] });
        draft.effort("low");
        expect(draft.store.main).toMatchObject({ agentRuntime: "openclaw", thinkingLevel: "low" });
        draft.store.main = { ...rememberedHigh, agentRuntime: "codex" };
        draft.effort("xhigh");
      },
      { ...rememberedHigh, agentRuntime: "codex" },
    ],
    [
      "saves Effort on Default after removal and a later partial reply",
      rememberedHigh,
      async (draft) => {
        await draft.open(removed);
        await draft.publish(partial);
        draft.effort("low");
      },
      { model: "", thinkingLevel: "low" },
    ],
    [
      "saves Effort on a remembered Default while an unrelated provider is pending",
      { thinkingLevel: "high" },
      async (draft) => {
        await draft.open(partial);
        draft.effort("low");
      },
      { thinkingLevel: "low" },
    ],
    [
      "keeps a bare model ID while it resolves provisionally",
      { model: "a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open({ ...complete, pendingProviders: ["late"] });
        draft.effort("low");
      },
      { model: "a", thinkingLevel: "high" },
    ],
    [
      "keeps a bare model ID that a rejected refresh puts back",
      { model: "a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open(complete);
        await draft.publish(new Error("refresh failed"));
        expect(draft.control.selected).toBe("a");
        draft.effort("low");
      },
      { model: "a", thinkingLevel: "high" },
    ],
    [
      "saves Effort once a bare model ID is confirmed",
      { model: "a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open({ ...complete, pendingProviders: ["late"] });
        draft.effort("low");
        await draft.publish(complete);
        draft.effort("xhigh");
      },
      { model: "remembered/a", thinkingLevel: "xhigh" },
    ],
    [
      "saves Effort once a bare model ID still in the draft is confirmed",
      { model: "a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open(complete);
        await draft.publish(new Error("refresh failed"));
        draft.effort("low");
        await draft.publish(complete);
        expect(draft.control.selected).toBe("a");
        draft.effort("xhigh");
      },
      { model: "remembered/a", thinkingLevel: "xhigh" },
    ],
    [
      "keeps a bare model ID still in the draft when two providers list it",
      { model: "a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open(complete);
        await draft.publish(new Error("refresh failed"));
        draft.effort("low");
        await draft.publish({
          models: [...complete.models, { ...remembered, provider: "other" }],
        });
        draft.effort("xhigh");
      },
      { model: "a", thinkingLevel: "high" },
    ],
    [
      "saves Effort on a provider name in another case after a rejected refresh",
      { model: "Remembered/a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open(complete);
        await draft.publish(new Error("refresh failed"));
        expect(draft.control.selected).toBe("Remembered/a");
        draft.effort("low");
      },
      { model: "Remembered/a", thinkingLevel: "low" },
    ],
    [
      "saves Effort on a provider name in another case while a provider is pending",
      { model: "Remembered/a", thinkingLevel: "high" },
      async (draft) => {
        await draft.open({ ...complete, pendingProviders: ["late"] });
        draft.effort("low");
      },
      { model: "Remembered/a", thinkingLevel: "low" },
    ],
    [
      "saves Effort on the remembered model",
      rememberedHigh,
      async (draft) => {
        await draft.open(complete);
        draft.effort("low");
      },
      { model: "remembered/a", thinkingLevel: "low" },
    ],
    [
      "saves Effort on Default after an explicit Default pick",
      rememberedHigh,
      async (draft) => {
        await draft.open(complete);
        draft.control.selectModel("");
        await draft.publish(partial);
        draft.effort("low");
      },
      { model: "", thinkingLevel: "low" },
    ],
    [
      "changes only Speed while a provider is pending",
      rememberedHigh,
      async (draft) => {
        await draft.open(partial);
        draft.speed();
      },
      { ...rememberedHigh, fastMode: true },
    ],
  ])("%s", async (_name, saved, act, expected) => {
    const draft = remember(saved);
    await act(draft);
    expect(draft.store.main).toMatchObject(expected);
  });

  it("restores Effort after replacing a missing pinned model with an Automatic pick", async () => {
    const draft = remember({ ...rememberedHigh, agentRuntime: "openclaw" });
    const other = { ...row("example", "other"), agentRuntime: { id: "openclaw", source: "model" } };
    const models = [fallback, other];
    await draft.open({ ...partial, models });
    expect(draft.control.selected).toBe("");
    draft.control.selectModel("example/other");
    draft.effort("low");

    const reopened = remember(draft.store.main ?? {});
    await reopened.open({ models });
    expect(reopened.control).toMatchObject({
      selected: "example/other",
      agentRuntime: undefined,
      thinkingLevel: "low",
    });
  });

  it("does not carry a confirmed removal to another agent", async () => {
    const draft = remember(rememberedHigh);
    draft.store.other = { ...rememberedHigh };
    await draft.open(removed);
    draft.load("other");
    await draft.publish(partial);
    draft.effort("low");
    expect(draft.store.other).toEqual(rememberedHigh);
  });

  it("keeps remembered history while configured defaults are in use", async () => {
    const draft = remember(rememberedHigh, "configured");
    await draft.open(partial);
    draft.effort("low");
    await draft.publish(removed);
    draft.effort("xhigh");
    expect(draft.store.main).toEqual(rememberedHigh);
  });
});
