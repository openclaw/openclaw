import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UserModelAccount } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { CyberAccessProgram, GatewayAgentRow, ModelCatalogEntry } from "../../api/types.ts";
import { resolveChatThinkingSelectState } from "../../lib/chat/thinking.ts";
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
import { loadNewSessionPreference, replaceBrowserPreference } from "./preferences.ts";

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

it("keeps last-used thinking saved when only another provider lists the default model ID", async () => {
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
  expect(control.thinkingLevel).toBe("");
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
  const { control, context, find, draw } = setup([
    { ...luna, reasoning: true },
    { ...sol, thinkingLevels: levels(["off", "high"]) },
  ]);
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
  const { control, context, find } = setup(
    [{ ...sol, thinkingLevels: levels(["off", "high"]) }],
    [],
    effortAgent,
  );
  const agent = effortAgent;
  control.load(context, "main", true, { agent, preference: { thinkingLevel: "off" } });
  await vi.waitFor(() => expect(control.thinkingLevel).toBe("off"));
  expect(find("thinking-select")?.textContent).toContain("Off");
  expect(control.selected).toBe("");
});

const rememberedAgent = {
  id: "main",
  agentRuntime: { id: "auto", source: "implicit" as const },
  model: { primary: "openai/gpt-5.6-sol" },
  thinkingLevels: levels(["off", "high"]).map((level) =>
    Object.assign(level, { fallback: true as const }),
  ),
};
function rememberedCatalog(ids: string[], fallback: string[] = []) {
  return [
    {
      ...sol,
      agentRuntime: { id: "openclaw", source: "model" as const },
      thinkingLevels: levels(ids).map((level) =>
        fallback.includes(level.id) ? Object.assign(level, { fallback: true as const }) : level,
      ),
    },
  ];
}
function setupRemembered(agent: GatewayAgentRow = rememberedAgent) {
  const gatewayUrl = "ws://remembered-effort";
  const state = contextWith(rememberedCatalog(["low", "high"]));
  state.context.config.current.newSessionModelDefaults = "last-used";
  const control = managed.make(
    () => undefined,
    (change) =>
      replaceBrowserPreference(gatewayUrl, "main", {
        ...loadNewSessionPreference(gatewayUrl, "main"),
        ...change,
      }),
  );
  onTestFinished(() => localStorage.clear());
  const load = () =>
    control.load(state.context, "main", true, {
      agent,
      preference: loadNewSessionPreference(gatewayUrl, "main"),
    });
  const publish = async (models: ModelCatalogEntry[]) => {
    const reads = state.request.mock.calls.length;
    state.request.mockResolvedValue({ models });
    state.emitCatalogChanged();
    await waitForFast(() => expect(state.request.mock.calls.length).toBeGreaterThan(reads));
    flush();
  };
  const choose = (level: string) => {
    const props = control.renderProps({
      context: state.context,
      agent,
      agentId: "main",
      sending: false,
    });
    props.onThinkingSelect?.(level, props.sessionKey);
  };
  const stored = () => loadNewSessionPreference(gatewayUrl, "main")?.thinkingLevel;
  const save = (preference: { model?: string; thinkingLevel: string }) =>
    replaceBrowserPreference(gatewayUrl, "main", preference);
  const offered = () =>
    control.renderProps({ context: state.context, agent, agentId: "main", sending: false });
  const saved = () => loadNewSessionPreference(gatewayUrl, "main");
  return { ...state, control, load, publish, choose, stored, save, offered, saved };
}

it.each(["stored", "chosen in this tab"])(
  "withholds a %s effort while a same-connection catalog omits it",
  async (origin) => {
    const { control, load, publish, choose, stored, save, offered } = setupRemembered();
    if (origin === "stored") {
      save({ thinkingLevel: "high" });
    }
    load();
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    await waitForFast(() => expect(offered().modelCatalog).toHaveLength(1));
    if (origin !== "stored") {
      choose("high");
    }
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

    await publish(rememberedCatalog(["low", "medium"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe(""));
    expect(stored()).toBe("high");

    await publish(rememberedCatalog(["low", "medium", "high"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  },
);

it("withholds a saved effort that the catalog lists only as fallback", async () => {
  const { control, load, publish, stored, save } = setupRemembered();
  save({ thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

  await publish(rememberedCatalog(["low", "medium", "high"], ["high"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
  expect(stored()).toBe("high");
});

it("withholds an effort the newly chosen model lists only as fallback", async () => {
  const { control, load, request, stored, save } = setupRemembered();
  request.mockResolvedValue({
    models: [
      ...rememberedCatalog(["low", "high"]),
      testModel("demo", "limited", {
        reasoning: true,
        thinkingLevels: [...levels(["low"]), { id: "high", label: "high", fallback: true }],
      }),
    ],
  });
  save({ thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

  control.selectModel("demo/limited");

  expect(control.selected).toBe("demo/limited");
  expect(control.thinkingLevel).toBe("");
  expect(stored()).toBe("high");
});

it("restores a withheld effort when switching to a model that confirms it", async () => {
  const { control, load, publish, stored, save } = setupRemembered();
  save({ thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  await publish([
    ...rememberedCatalog(["low", "medium"]),
    testModel("demo", "deep", { reasoning: true, thinkingLevels: levels(["low", "high"]) }),
  ]);
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));

  control.selectModel("demo/deep");

  expect(control.selected).toBe("demo/deep");
  expect(control.thinkingLevel).toBe("high");
  expect(stored()).toBe("high");
});

it("withholds an inherited effort the refreshed catalog drops from a confirmed roster", async () => {
  const { control, load, publish, stored, save } = setupRemembered({
    ...rememberedAgent,
    thinkingLevels: levels(["low", "high"]),
  });
  save({ thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
  expect(stored()).toBe("high");

  await publish(rememberedCatalog(["low", "high"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
});

const effortModels = [
  testModel("demo", "low", { reasoning: true, thinkingLevels: levels(["low", "medium"]) }),
  testModel("demo", "deep", { reasoning: true, thinkingLevels: levels(["low", "high"]) }),
];

it.each([
  { start: "openai/gpt-5.6-sol", through: "demo/low", omitted: ["low", "medium"], fallback: [] },
  { start: undefined, through: "demo/low", omitted: ["low", "high"], fallback: ["high"] },
  { start: "openai/gpt-5.6-sol", through: "", omitted: ["low", "medium"], fallback: [] },
])(
  "keeps a withheld effort across a switch before a model that confirms it %j",
  async ({ start, through, omitted, fallback }) => {
    const { control, load, publish, stored, save } = setupRemembered();
    save({ model: start, thinkingLevel: "high" });
    load();
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    await publish([...rememberedCatalog(omitted, fallback), ...effortModels]);
    await waitForFast(() => expect(control.thinkingLevel).toBe(""));

    control.selectModel(through);

    expect(control.selected).toBe(through);
    expect(control.thinkingLevel).toBe("");
    expect(stored()).toBe("high");

    control.selectModel("demo/deep");

    expect(control.thinkingLevel).toBe("high");
    expect(stored()).toBe("high");
  },
);

it.each(["agent roster", "session defaults"])(
  "honours fallback markers of the refreshed row over a confirmed %s",
  async (source) => {
    const confirmed = levels(["low", "high"]);
    const { control, context, load, publish, stored, save } = setupRemembered({
      ...rememberedAgent,
      agentRuntime: { id: "openclaw", source: "implicit" },
      thinkingLevels: source === "agent roster" ? confirmed : undefined,
    });
    if (source === "session defaults") {
      Object.assign(context.sessions.state.result!.defaults, {
        model: "gpt-5.6-sol",
        thinkingLevels: confirmed,
      });
    }
    save({ thinkingLevel: "high" });
    load();
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

    await publish(rememberedCatalog(["low", "high", "ultra"], ["low", "high"]));

    await waitForFast(() => expect(control.thinkingLevel).toBe(""));
    expect(stored()).toBe("high");
    await publish(rememberedCatalog(["low", "high"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  },
);

it.each(["agent roster", "session defaults"])(
  "keeps a saved effort out while the inherited row has no effort metadata despite a %s",
  async (source) => {
    const confirmed = levels(["low", "high"]);
    const { control, context, load, publish, stored, save } = setupRemembered({
      ...rememberedAgent,
      agentRuntime: { id: "openclaw", source: "implicit" },
      thinkingLevels: source === "agent roster" ? confirmed : undefined,
    });
    if (source === "session defaults") {
      Object.assign(context.sessions.state.result!.defaults, {
        model: "gpt-5.6-sol",
        thinkingLevels: confirmed,
      });
    }
    save({ thinkingLevel: "high" });
    load();
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

    await publish([testModel("openai", "gpt-5.6-sol", { reasoning: true })]);

    await waitForFast(() => expect(control.thinkingLevel).toBe(""));
    expect(stored()).toBe("high");
    await publish(rememberedCatalog(["low", "high"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  },
);

it.each(["before the first restore", "before a later preference write"])(
  "never writes a withdrawn effort over one saved elsewhere %s",
  async (moment) => {
    const { control, load, request, publish, stored, save, offered } = setupRemembered({
      ...rememberedAgent,
      thinkingLevels: levels(["low", "high"]),
    });
    save({ thinkingLevel: "high" });
    const read = deferred<{ models: ModelCatalogEntry[] }>();
    if (moment === "before the first restore") {
      request.mockReturnValueOnce(read.promise);
      load();
      save({ thinkingLevel: "medium" });
      read.resolve({ models: rememberedCatalog(["low", "medium"]) });
      await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    } else {
      load();
      await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
      await publish(rememberedCatalog(["low", "medium"]));
      await waitForFast(() => expect(control.thinkingLevel).toBe(""));
      save({ thinkingLevel: "medium" });
      offered().onFastModeSelect?.("on", "new-session:main");
    }

    await waitForFast(() => expect(offered().modelCatalog).toHaveLength(1));
    flush();

    expect(control.thinkingLevel).toBe("");
    expect(stored()).toBe("medium");
  },
);

it.each(["unconfirmed row", "missing row"])(
  "neither offers nor sends a cached roster effort for an %s",
  async (state) => {
    const { control, load, request, publish, stored, save, offered } = setupRemembered({
      ...rememberedAgent,
      agentRuntime: { id: "openclaw", source: "implicit" },
      thinkingLevels: levels(["low", "high"]),
      thinkingDefault: "high",
    });
    save({ thinkingLevel: "high" });
    request.mockResolvedValueOnce({
      models:
        state === "missing row"
          ? effortModels
          : [testModel("openai", "gpt-5.6-sol", { reasoning: true })],
    });
    load();
    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    await waitForFast(() => expect(offered().modelCatalogState?.status).not.toBe("loading"));
    flush();

    expect(offered().thinkingDefaults?.thinkingLevels).toBeUndefined();
    expect(control.thinkingLevel).toBe("");
    expect(stored()).toBe("high");

    await publish(rememberedCatalog(["low", "high"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  },
);

it.each(["pending", "failed"])(
  "keeps the saved effort a roster confirms while the first catalog read is %s",
  async (read) => {
    const { control, context, load, request, publish, stored, save, offered } = setupRemembered({
      ...rememberedAgent,
      thinkingLevels: levels(["low", "high"]),
    });
    context.config.current.newSessionModelDefaults = "configured";
    if (read === "failed") {
      request.mockRejectedValueOnce(new Error("unavailable"));
    } else {
      request.mockReturnValueOnce(deferred<never>().promise);
    }
    save({ thinkingLevel: "high" });
    load();

    control.restoreDraftSelection({ agentId: "main", model: "", thinkingLevel: "high" });
    if (read === "failed") {
      await waitForFast(() => expect(offered().modelCatalogState?.status).toBe("error"));
    }

    expect(control.thinkingLevel).toBe("high");
    expect(offered().thinkingDefaults?.thinkingLevels?.map((level) => level.id)).toEqual([
      "low",
      "high",
    ]);
    expect(stored()).toBe("high");

    control.invalidate(false);
    load();
    await publish(rememberedCatalog(["low", "medium"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe(""));
    expect(stored()).toBe("high");
  },
);

it.each(["confirming", "placeholder"])(
  "restores a saved effort like main after a failed first read with a %s roster",
  async (roster) => {
    const { control, load, request, stored, save } = setupRemembered(
      roster === "confirming"
        ? { ...rememberedAgent, thinkingLevels: levels(["low", "high"]) }
        : rememberedAgent,
    );
    request.mockRejectedValue(new Error("unavailable"));
    save({ thinkingLevel: "high" });

    load();

    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
    expect(stored()).toBe("high");
  },
);

it.each(["openclaw", undefined])(
  "keeps the inherited runtime on the picker without its catalog row (cron catalog: %s)",
  async (entryRuntime) => {
    const { load, publish, offered } = setupRemembered({
      ...rememberedAgent,
      agentRuntime: { id: "alternative", source: "agent" },
      thinkingLevels: levels(["low", "high"]),
    });
    load();
    await publish(
      rememberedCatalog(["low", "high"]).map((entry) =>
        Object.assign(entry, {
          agentRuntime: { id: entryRuntime ?? "primary", source: "model" },
        }),
      ),
    );

    await waitForFast(() => expect(offered().thinkingDefaults?.thinkingLevels).toBeUndefined());
    const { thinkingDefaults, thinkingSession, modelCatalog, sessionKey } = offered();
    const state = resolveChatThinkingSelectState({
      catalog: modelCatalog,
      defaults: thinkingDefaults,
      session: thinkingSession,
      sessionKey,
      sessionsResult: null,
    });
    expect(thinkingDefaults?.agentRuntime?.id).toBe("alternative");
    expect(state.options.map((option) => option.value)).not.toContain("high");
  },
);

it("drops a stale roster default that the refreshed row no longer confirms", async () => {
  const { load, publish, offered } = setupRemembered({
    ...rememberedAgent,
    thinkingLevels: undefined,
    thinkingDefault: "high",
  });
  load();
  await publish(
    rememberedCatalog(["low", "medium", "high"], ["high"]).map((entry) =>
      Object.assign(entry, { thinkingDefault: "medium" }),
    ),
  );

  await waitForFast(() => expect(offered().thinkingDefaults?.thinkingDefault).toBe("medium"));
});

it.each(["demo/low", ""])(
  "restores an active effort after a direct switch through %j",
  async (through) => {
    const { control, load, request, stored, save } = setupRemembered();
    request.mockResolvedValue({
      models: [...rememberedCatalog(["low", "medium"]), ...effortModels],
    });
    save({ model: "demo/deep", thinkingLevel: "high" });
    load();
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

    control.selectModel(through);

    expect(control.thinkingLevel).toBe("");
    expect(stored()).toBe("high");

    control.selectModel("demo/deep");

    expect(control.thinkingLevel).toBe("high");
  },
);

it("reads another model's inherited runtime only for that model", () => {
  const catalog = rememberedCatalog(["low", "high"]).map((entry) =>
    Object.assign(entry, {
      runtimeChoices: [
        {
          agentRuntime: { id: "alternative", source: "model" as const },
          thinkingLevels: levels(["low", "medium"]),
        },
      ],
    }),
  );
  const { thinkingLevel } = modelTarget.reconcileDraftModelSelection({
    model: "",
    thinkingLevel: "high",
    confirmedThinkingOnly: true,
    agent: { id: "main", model: { primary: "openai/gpt-5.6-sol" } },
    defaults: {
      modelProvider: "openai",
      model: "gpt-5.6-luna",
      contextTokens: null,
      agentRuntime: { id: "alternative", source: "defaults" },
    },
    catalog,
  });
  expect(thinkingLevel).toBe("high");
});

it("does not borrow the primary runtime's levels when the inherited row is all fallback", () => {
  const catalog = rememberedCatalog(["low", "high"]).map((entry) =>
    Object.assign(entry, {
      runtimeChoices: [
        {
          agentRuntime: { id: "alternative", source: "model" as const },
          thinkingLevels: levels(["low", "high"]).map((level) =>
            Object.assign(level, { fallback: true as const }),
          ),
        },
      ],
    }),
  );
  const { thinkingLevel } = modelTarget.reconcileDraftModelSelection({
    model: "",
    thinkingLevel: "high",
    confirmedThinkingOnly: true,
    defaults: {
      modelProvider: "openai",
      model: "gpt-5.6-sol",
      contextTokens: null,
      agentRuntime: { id: "alternative", source: "defaults" },
    },
    catalog,
  });
  expect(thinkingLevel).toBe("");
});

it("keeps confirmed Ultra of a non-reasoning model active across a catalog refresh", async () => {
  const { control, load, publish, choose, offered } = setupRemembered();
  const harness = () =>
    rememberedCatalog(["off", "ultra"]).map((entry) => Object.assign(entry, { reasoning: false }));
  load();
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  await publish(harness());
  choose("ultra");

  await publish([...harness(), ...effortModels]);
  await waitForFast(() => expect(offered().modelCatalog).toHaveLength(3));
  flush();

  expect(control.thinkingLevel).toBe("ultra");
});

it.each(["switch", "failed refresh", "roster reload"])(
  "keeps a withheld effort out of a model without effort metadata after a %s",
  async (next) => {
    const { control, load, request, emitCatalogChanged, stored, save } = setupRemembered();
    const unknown = testModel("demo", "unknown", {});
    save({ model: "demo/deep", thinkingLevel: "high" });
    request.mockResolvedValue({
      models: [...rememberedCatalog(["low", "high"]), ...effortModels, unknown],
    });
    load();
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
    control.selectModel("demo/low");

    control.selectModel("demo/unknown");
    if (next === "failed refresh") {
      const reads = request.mock.calls.length;
      request.mockRejectedValue(new Error("refresh failed"));
      emitCatalogChanged();
      control.invalidate(false);
      load();
      await waitForFast(() => expect(request.mock.calls.length).toBeGreaterThan(reads));
      await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    }
    if (next === "roster reload") {
      load();
    }
    flush();

    expect(control.thinkingLevel).toBe("");
    expect(stored()).toBe("high");
  },
);

it("keeps a saved effort out after a reload on a model without effort metadata", async () => {
  const { control, load, request, stored, save } = setupRemembered();
  request.mockResolvedValue({
    models: [...rememberedCatalog(["low", "high"]), testModel("demo", "unknown", {})],
  });
  save({ model: "demo/unknown", thinkingLevel: "high" });

  load();

  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  expect(control.selected).toBe("demo/unknown");
  expect(control.thinkingLevel).toBe("");
  expect(stored()).toBe("high");
});

it("validates effort against the personal account model after the agent default changes", async () => {
  const agent = { ...rememberedAgent, model: { primary: "openai/gpt-5.6-sol" } };
  const { control, load, publish, stored, save } = setupRemembered(agent);
  save({ thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  await control["selectDraftAccount"](
    { authProfileId: "personal:fixture", provider: "openai" } as UserModelAccount,
    "openai/gpt-5.6-sol",
  );
  agent.model.primary = "demo/deep";

  await publish([...rememberedCatalog(["low", "medium"]), ...effortModels]);

  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
  expect(control.modelForSubmission()).toBe("openai/gpt-5.6-sol@personal:fixture");
  expect(stored()).toBe("high");
});

it("keeps a saved draft effort that arrives after the catalog read failed", async () => {
  const { control, context, load, request } = setupRemembered();
  context.config.current.newSessionModelDefaults = "configured";
  request.mockRejectedValue(new Error("unavailable"));
  load();
  await waitForFast(() => expect(request).toHaveBeenCalled());
  await waitForFast(() => expect(control.hostedEnvironmentsLoading()).toBe(false));

  control.restoreDraftSelection({ agentId: "main", model: "", thinkingLevel: "high" });

  expect(control.thinkingLevel).toBe("high");
  expect(control.draftSelection("main")?.thinkingLevel).toBe("high");
});

it.each([
  { models: [], refreshFailed: true },
  { models: [], pendingProviders: ["openai"] },
  { models: effortModels, pendingProviders: ["openai"] },
  { models: effortModels, refreshFailed: true },
])("keeps a saved effort while the first catalog answer holds no real row %#", async (answer) => {
  const { control, load, request, publish, stored, save, offered } = setupRemembered({
    ...rememberedAgent,
    thinkingLevels: levels(["low", "high"]),
  });
  request.mockResolvedValue(answer);
  save({ thinkingLevel: "high" });

  load();

  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  await waitForFast(() => expect(request).toHaveBeenCalled());
  flush();
  expect(control.thinkingLevel).toBe("high");
  expect(offered().thinkingDefaults?.thinkingLevels?.map((level) => level.id)).toEqual([
    "low",
    "high",
  ]);
  expect(stored()).toBe("high");

  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
  expect(stored()).toBe("high");
});

it.each([
  { pendingProviders: ["openai"], models: effortModels },
  { refreshFailed: true, models: [] },
])("sends a withheld effort again when a later answer is partial %#", async (partial) => {
  const { control, load, request, publish, emitCatalogChanged, stored, save, offered } =
    setupRemembered({ ...rememberedAgent, thinkingLevels: levels(["low", "high"]) });
  save({ thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
  save({ thinkingLevel: "medium" });

  request.mockResolvedValue(partial);
  emitCatalogChanged();

  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  offered().onFastModeSelect?.("on", "new-session:main");
  expect(stored()).toBe("medium");
  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
});

it.each(["no switch", "a switch to the default model", "another agent"])(
  "keeps a roster-rejected effort withheld on a partial answer after %s",
  async (path) => {
    const agent = { ...rememberedAgent, thinkingLevels: levels(["off", "low"]) };
    const { context, control, load, request, publish, emitCatalogChanged, stored, save, offered } =
      setupRemembered(agent);
    save({ thinkingLevel: "high" });
    load();
    await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
    await publish(rememberedCatalog(["low", "medium"]));
    await waitForFast(() => expect(control.thinkingLevel).toBe(""));
    if (path === "a switch to the default model") {
      control.selectModel("openai/gpt-5.6-sol");
    }

    request.mockResolvedValue({ models: effortModels, pendingProviders: ["openai"] });
    emitCatalogChanged();
    await waitForFast(() => expect(offered().modelCatalog).toHaveLength(effortModels.length));
    flush();
    if (path === "a switch to the default model") {
      control.selectModel("");
    }
    if (path === "another agent") {
      const otherUrl = "ws://remembered-effort";
      replaceBrowserPreference(otherUrl, "other", { thinkingLevel: "high" });
      control.load(context, "other", true, {
        agent: { ...agent, id: "other" },
        preference: loadNewSessionPreference(otherUrl, "other"),
      });
      await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
      flush();
    }

    expect(control.thinkingLevel).toBe("");
    expect(stored()).toBe("high");
  },
);

it.each([
  { models: effortModels, pendingProviders: ["openai"] },
  { models: effortModels, refreshFailed: true },
  { models: [], refreshFailed: true },
])("keeps a saved model and effort that a partial answer omits %#", async (partial) => {
  const { control, load, request, publish, emitCatalogChanged, stored, save, offered, saved } =
    setupRemembered();
  save({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));

  request.mockResolvedValue(partial);
  emitCatalogChanged();

  await waitForFast(() => expect(offered().modelCatalog).toHaveLength(partial.models.length));
  flush();
  expect(control.selected).toBe("openai/gpt-5.6-sol");
  expect(control.thinkingLevel).toBe("");
  offered().onFastModeSelect?.("on", "new-session:main");
  expect(saved()).toMatchObject({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
  expect(stored()).toBe("high");
  await publish(rememberedCatalog(["low", "medium", "high"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  expect(control.selected).toBe("openai/gpt-5.6-sol");
});

it.each([{ pendingProviders: ["openai"] }, { refreshFailed: true }])(
  "does not repair a saved model from a partial first answer %#",
  async (partial) => {
    const { control, load, request, publish, save, saved } = setupRemembered();
    request.mockResolvedValue({ models: effortModels, ...partial });
    save({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });

    load();

    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    await waitForFast(() => expect(request).toHaveBeenCalled());
    flush();
    expect(control.selected).toBe("openai/gpt-5.6-sol");
    expect(control.thinkingLevel).toBe("");
    expect(saved()).toMatchObject({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
    await publish(effortModels);
    await waitForFast(() => expect(control.selected).toBe(""));
    expect(saved()?.model).toBeUndefined();
  },
);

it("does not send an unchecked effort for a kept model without a row", async () => {
  const { control, load, request, publish, emitCatalogChanged, save, offered, saved } =
    setupRemembered();
  save({ model: "openai/gpt-5.6-sol", thinkingLevel: "xhigh" });
  load();
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));

  request.mockResolvedValue({ models: effortModels, pendingProviders: ["openai"] });
  emitCatalogChanged();

  await waitForFast(() => expect(offered().modelCatalog).toHaveLength(effortModels.length));
  flush();
  expect(control.selected).toBe("openai/gpt-5.6-sol");
  expect(control.thinkingLevel).toBe("");
  expect(saved()).toMatchObject({ model: "openai/gpt-5.6-sol", thinkingLevel: "xhigh" });
});

it("keeps a restricted selection that a partial answer omits", async () => {
  const { control, load, request, emitCatalogChanged, save, offered, saved } = setupRemembered();
  save({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));

  request.mockResolvedValue({
    models: effortModels,
    modelSelectionPolicy: { restricted: true, defaultModel: "demo/low" },
    pendingProviders: ["openai"],
  });
  emitCatalogChanged();

  await waitForFast(() => expect(offered().modelCatalog).toHaveLength(effortModels.length));
  flush();
  expect(control.selected).toBe("openai/gpt-5.6-sol");
  expect(control.thinkingLevel).toBe("");
  expect(saved()).toMatchObject({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
});

it.each([{ pendingProviders: ["openai"] }, { refreshFailed: true }])(
  "treats a partial answer without the inherited runtime row as unanswered %#",
  async (partial) => {
    const { control, load, request, stored, save, offered } = setupRemembered({
      ...rememberedAgent,
      agentRuntime: { id: "alternative", source: "agent" },
      thinkingLevels: levels(["low", "high"]),
    });
    request.mockResolvedValue({ models: rememberedCatalog(["low", "medium"]), ...partial });
    save({ thinkingLevel: "high" });

    load();

    await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
    await waitForFast(() => expect(request).toHaveBeenCalled());
    flush();
    expect(control.thinkingLevel).toBe("high");
    expect(offered().thinkingDefaults?.thinkingLevels?.map((level) => level.id)).toEqual([
      "low",
      "high",
    ]);
    expect(stored()).toBe("high");
  },
);

it("does not move an effort to the default model when a restricted model is revoked", async () => {
  const { control, load, request, emitCatalogChanged, choose } = setupRemembered();
  const restricted = (models: ModelCatalogEntry[]) => ({
    models,
    modelSelectionPolicy: { restricted: true, defaultModel: "openai/gpt-5.6-sol" },
  });
  request.mockResolvedValue(restricted([...rememberedCatalog(["low", "high"]), ...effortModels]));
  load();
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  await waitForFast(() => expect(request).toHaveBeenCalled());
  flush();
  control.selectModel("demo/deep");
  choose("high");
  expect(control.thinkingLevel).toBe("high");

  request.mockResolvedValue(restricted(rememberedCatalog(["low", "high"])));
  emitCatalogChanged();

  await waitForFast(() => expect(control.selected).toBe(""));
  expect(control.thinkingLevel).toBe("");
});

it("remembers an effort that a restricted catalog withdraws", async () => {
  const { control, load, request, emitCatalogChanged, choose, stored, save } = setupRemembered();
  const restricted = (ids: string[]) => ({
    models: rememberedCatalog(ids),
    modelSelectionPolicy: { restricted: true, defaultModel: "openai/gpt-5.6-sol" },
  });
  request.mockResolvedValue(restricted(["low", "high"]));
  save({ model: "openai/gpt-5.6-sol", thinkingLevel: "low" });
  load();
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  choose("high");

  request.mockResolvedValue(restricted(["low", "medium"]));
  emitCatalogChanged();
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));

  request.mockResolvedValue(restricted(["low", "high"]));
  emitCatalogChanged();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  expect(stored()).toBe("high");
});

it("withholds an effort that the chosen account's catalog omits", async () => {
  const { control, load, request, stored, save } = setupRemembered();
  save({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  request.mockResolvedValue({ models: rememberedCatalog(["low", "medium"]) });

  await control["selectDraftAccount"](
    { authProfileId: "personal:fixture", provider: "openai" } as UserModelAccount,
    "openai/gpt-5.6-sol",
  );

  await waitForFast(() => expect(control.thinkingLevel).toBe(""));
  expect(stored()).toBe("high");
});

it("keeps a withheld effort out of the draft when a later refresh fails", async () => {
  const { control, load, publish, request, emitCatalogChanged, stored, save } = setupRemembered();
  save({ model: "openai/gpt-5.6-sol", thinkingLevel: "high" });
  load();
  await waitForFast(() => expect(control.thinkingLevel).toBe("high"));
  await publish(rememberedCatalog(["low", "medium"]));
  await waitForFast(() => expect(control.thinkingLevel).toBe(""));

  const reads = request.mock.calls.length;
  request.mockRejectedValue(new Error("refresh failed"));
  emitCatalogChanged();
  control.invalidate(false);
  load();
  await waitForFast(() => expect(request.mock.calls.length).toBeGreaterThan(reads));
  await waitForFast(() => expect(control.isRestoringPreference()).toBe(false));
  flush();
  expect(control.thinkingLevel).toBe("");
  expect(stored()).toBe("high");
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
    { ...sol, thinkingLevels: levels(["low", "high"]) },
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
  expect(changed).toHaveBeenLastCalledWith({ model: "", thinkingLevel: "" });
});

it("keeps xhigh remembered while a switched profile ending at high omits it", async () => {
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
  expect(changed).toHaveBeenLastCalledWith({ model: "demo/limited" });
  control.selectModel("kimi/k3");
  expect(control.thinkingLevel).toBe("xhigh");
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
      thinkingLevels: levels(["low", "high"]),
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
