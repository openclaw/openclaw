import { afterEach, assert, expect, it, vi } from "vitest";
import { choosePickerValue, updatePickers } from "../../test-helpers/select-picker.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createAgentViewTestProps as createProps } from "./agents-view.test-helpers.ts";
import { Agents, type AgentsProps } from "./view.tsx";

afterEach(() => document.body.replaceChildren());

const inheritedAgentModel = "openai/gpt-5.4";
const existingFallback = "anthropic/claude-sonnet-4-6";
const nextFallback = "google/gemini-3-pro";
const resolvedAgentWorkspace = "/tmp/agents/beta";
const agentConfig = (defaults: Record<string, unknown>, beta: Record<string, unknown> = {}) => ({
  agents: { defaults, entries: { beta } },
});
const contextConfig = (model: Record<string, unknown>) =>
  agentConfig(
    {
      workspace: "/tmp/agents",
      skills: ["github", "weather"],
      model: { primary: inheritedAgentModel, fallbacks: ["openai/global-fallback"] },
    },
    { model },
  );
const data = createProps().readData();
const contextValue = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll("dt"))
    .find((term) => term.textContent?.trim() === label)
    ?.nextElementSibling?.textContent?.trim();
function openAdvanced(container: Element) {
  container
    .querySelector<HTMLButtonElement>('[data-models-more-settings][aria-expanded="false"]')
    ?.click();
  flush();
}
function openChain(container: HTMLElement, label = "Fallback model") {
  openAdvanced(container);
  overviewRow(container, label)
    ?.querySelector<HTMLButtonElement>(".model-settings__edit-chain")!
    .click();
  flush();
}
function segments(container: Element, group = "Effort") {
  return Array.from(
    container.querySelectorAll<HTMLInputElement>(
      `[role="radiogroup"][aria-label="${group}"] input`,
    ),
  );
}
const segmentLabel = (radio: HTMLInputElement) => radio.closest("label")?.textContent?.trim();
const overviewRow = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll<HTMLElement>(".settings-row")).find(
    (row) => row.querySelector(".settings-row__title")?.textContent?.trim() === label,
  );

type ViewOverrides = Omit<Partial<AgentsProps>, "access" | "overview"> & {
  access?: Partial<AgentsProps["access"]>;
  overview?: Partial<AgentsProps["overview"]>;
  configForm?: Record<string, unknown>;
};
function renderAgents({ configForm, ...overrides }: ViewOverrides = {}) {
  const container = document.body.appendChild(document.createElement("div"));
  const defaults = createProps();
  return mountSolid(
    Agents,
    {
      ...defaults,
      ...overrides,
      config: overrides.config ?? { ...defaults.config, configForm: configForm ?? null },
      access: { ...defaults.access, ...overrides.access },
      overview: { ...defaults.overview, ...overrides.overview },
    },
    container,
  ).container;
}

it.each([
  ["channels", { fallbacks: [] }, inheritedAgentModel],
  ["cron", { primary: existingFallback }, existingFallback],
] as const)(
  "shows authoritative workspace, skills and effective model on %s",
  async (panel, model, expectedModel) => {
    const container = renderAgents({
      configForm: contextConfig(model),
      readData: () => ({
        ...data,
        agentsPanel: panel,
        agentsList: {
          ...data.agentsList!,
          agents: [
            {
              id: "beta",
              workspace: resolvedAgentWorkspace,
              model: { primary: "openai/stale-roster-model", fallbacks: ["openai/stale-fallback"] },
            },
          ],
        },
      }),
    });
    await waitForSolid(() => {
      expect(contextValue(container, "Workspace")).toBe(resolvedAgentWorkspace);
      expect(contextValue(container, "Primary model")).toBe(expectedModel);
      expect(contextValue(container, "Skills filter")).toBe("2 selected");
    });
  },
);

function renderOverview(agent: Record<string, unknown> = {}) {
  const onSelectPanel = vi.fn();
  const container = renderAgents({
    configForm: contextConfig({ fallbacks: [nextFallback] }),
    onSelectPanel,
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [{ id: "beta", workspace: resolvedAgentWorkspace, ...agent }],
      },
    }),
  });
  return { container, onSelectPanel };
}

it("shares the Models row order and opens advanced choices without changing config", () => {
  const onModelChange = vi.fn();
  const container = renderAgents({ configForm: agentConfig({}), overview: { onModelChange } });
  const rows = () =>
    [
      ...container.querySelectorAll(
        ".agent-overview .model-providers__defaults .settings-row__title",
      ),
    ].map(
      (title) =>
        title.querySelector(".model-providers__label-with-help > span")?.textContent ??
        title.textContent,
    );
  expect(rows()).toEqual(["Model", "Effort", "Speed", "More settings"]);
  container.querySelector<HTMLButtonElement>("[data-models-more-settings]")!.click();
  flush();
  expect(rows().slice(4)).toEqual([
    "Fallback model",
    "Subagent model",
    "Utility model",
    "Utility fallback model",
    "Decision model",
  ]);
  expect(
    container
      .querySelector("#agent-decision-help")
      ?.closest("openclaw-tooltip")
      ?.querySelector('[slot="content"]')?.textContent,
  ).toBe("Use the global decision model, choose an override, or disable decisions for this agent.");
  expect(onModelChange).not.toHaveBeenCalled();
});

it("shows Overview context as rows that open their owning tabs", async () => {
  const { container, onSelectPanel } = renderOverview();
  await waitForSolid(() =>
    expect(container.querySelector(".agent-overview__workspace")?.textContent).toBe(
      resolvedAgentWorkspace,
    ),
  );
  expect(container.querySelector(".settings-kv")).toBeNull();
  const primaryModel = overviewRow(container, "Model");
  assert(primaryModel);
  expect(primaryModel.querySelector(".model-picker")).not.toBeNull();
  expect(primaryModel.querySelector(".settings-row__value")).toBeNull();
  const skills = overviewRow(container, "Skills filter");
  expect(skills?.querySelector(".settings-row__value")?.textContent).toBe("2 selected");
  skills?.click();
  expect(onSelectPanel).toHaveBeenLastCalledWith("skills");
  overviewRow(container, "Workspace")?.click();
  expect(onSelectPanel).toHaveBeenLastCalledWith("files");
});

it("leaves out facts and settings the agent does not have", () => {
  const { container } = renderOverview();
  expect(segments(container).map((radio) => radio.value)).toEqual([""]);
  expect(overviewRow(container, "Runtime")).toBeUndefined();
});

it("shows the runtime the agent has", () => {
  const { container } = renderOverview({ agentRuntime: { id: "codex", fallback: "pi" } });
  expect(
    overviewRow(container, "Runtime")?.querySelector(".settings-row__value")?.textContent,
  ).toBe("codex (fallback pi)");
});

const thinkingLevels = [
  { id: "off", label: "off" },
  { id: "low", label: "low" },
  { id: "high", label: "high" },
  { id: "xhigh", label: "xhigh" },
];

it("edits the agent's thinking default from the levels its model accepts", () => {
  const onThinkingDefaultChange = vi.fn();
  // The Gateway's resolved level wins over agents.defaults (per-model params, clamping).
  const container = renderAgents({
    configForm: agentConfig({ thinkingDefault: "low" }),
    overview: { onThinkingDefaultChange },
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [{ id: "beta", thinkingLevels, thinkingDefault: "xhigh" }],
      },
    }),
  });
  const radios = segments(container);
  expect(radios.map(segmentLabel)).toEqual([
    "Inherit default (Extra high)",
    "Off",
    "Low",
    "High",
    "Extra high",
  ]);
  expect(radios[0]).toMatchObject({ checked: true, disabled: false });
  radios.find((radio) => radio.value === "high")!.click();
  expect(onThinkingDefaultChange).toHaveBeenLastCalledWith("beta", "high");
  radios[0]!.click();
  expect(onThinkingDefaultChange).toHaveBeenLastCalledWith("beta", null);
});

it("keeps a saved thinking default the model no longer offers", () => {
  const container = renderAgents({
    configForm: agentConfig({ thinkingDefault: "low" }, { thinkingDefault: "max" }),
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [
          { id: "beta", thinkingLevels, thinkingDefault: "max", thinkingInheritedDefault: "low" },
        ],
      },
    }),
  });
  const radios = segments(container);
  const selected = radios.find((radio) => radio.checked)!;
  expect(selected.value).toBe("max");
  expect(segmentLabel(radios[0]!)).toBe("Inherit default (Low)");
  expect(segmentLabel(selected)).toBe("Max");
  expect(selected.disabled).toBe(true);
});

it("names the level clearing an override resolves to, not the global default", () => {
  // Global Low, a per-model param of High, and an agent override of Medium: the Gateway
  // resolves the cleared agent to High, so the inherit option must say High.
  const container = renderAgents({
    configForm: agentConfig({ thinkingDefault: "low" }, { thinkingDefault: "medium" }),
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [
          {
            id: "beta",
            thinkingLevels,
            thinkingDefault: "medium",
            thinkingInheritedDefault: "high",
          },
        ],
      },
    }),
  });
  const radios = segments(container);
  const selected = radios.find((radio) => radio.checked)!;
  expect(selected.value).toBe("medium");
  expect(segmentLabel(radios[0]!)).toBe("Inherit default (High)");
});

it("edits the thinking default while the model catalog restricts model choices", () => {
  const container = renderAgents({
    configForm: agentConfig({}, { thinkingDefault: "high" }),
    overview: { modelSelectionPolicy: { restricted: true, defaultModel: inheritedAgentModel } },
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [{ id: "beta", thinkingLevels, thinkingDefault: "high" }],
      },
    }),
  });
  const radios = segments(container);
  const selected = radios.find((radio) => radio.checked)!;
  expect(selected.value).toBe("high");
  expect(selected.disabled).toBe(false);
});

it("names no inherited level when a restricted roster omits it", () => {
  // A model-restricted roster drops thinkingInheritedDefault and its thinkingDefault is the
  // agent's own override (Medium); clearing may resolve elsewhere, so no level is claimed.
  const container = renderAgents({
    configForm: agentConfig({ thinkingDefault: "low" }, { thinkingDefault: "medium" }),
    overview: { modelSelectionPolicy: { restricted: true, defaultModel: inheritedAgentModel } },
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [{ id: "beta", thinkingLevels, thinkingDefault: "medium" }],
      },
    }),
  });
  const radios = segments(container);
  const selected = radios.find((radio) => radio.checked)!;
  expect(selected.value).toBe("medium");
  expect(segmentLabel(radios[0]!)).toBe("Inherit default");
});

it("shows the resolved thinking level, disabled, until config is readable", () => {
  const container = renderAgents({
    readData: () => ({
      ...data,
      agentsPanel: "overview",
      agentsList: {
        ...data.agentsList!,
        agents: [{ id: "beta", thinkingLevels, thinkingDefault: "high" }],
      },
    }),
  });
  const radios = segments(container);
  const selected = radios.find((radio) => radio.checked)!;
  expect(selected.disabled).toBe(true);
  expect(segmentLabel(selected)).toBe("High");
});

it("edits models without a Save or Reload of its own", () => {
  const defaults = createProps();
  const dirty = renderAgents({
    config: { ...defaults.config, configForm: agentConfig({}), configFormDirty: true },
  });
  const labels = [...dirty.querySelectorAll("button")].map((button) => button.textContent?.trim());
  expect(labels).not.toContain("Save");
  expect(labels).not.toContain("Reload config");
  expect(dirty.querySelector(".callout.warn")).toBeNull();
});

it("reaches Agent defaults from Overview and with no agent selected, not from other tabs", () => {
  const name = "Agent defaults";
  const row = (container: HTMLElement) => overviewRow(container, name);
  expect(row(renderOverview().container)).toBeDefined();
  expect(row(renderAgents({ selectedAgentId: null }))).toBeDefined();
  expect(
    row(renderAgents({ readData: () => ({ ...data, agentsPanel: "channels" }) })),
  ).toBeUndefined();
});

it.each([false, true])(
  "keeps identity field permissions correct with write access %s",
  (canUpdateIdentity) => {
    const container = renderAgents({
      access: { canUpdateIdentity },
      readData: () => ({ ...data, identitySaving: canUpdateIdentity }),
    });

    expect(
      container.querySelector<HTMLInputElement>(".agent-identity-editor__name")?.disabled,
    ).toBe(!canUpdateIdentity);
  },
);

const catalog = [
  { id: "gpt-5.4", name: "GPT-5.4", provider: "openai" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
  { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "google" },
] as const satisfies ReturnType<typeof createProps>["overview"]["modelCatalog"];

function renderChain(canUpdateConfig = true) {
  const onModelChainChange = vi.fn();
  const container = renderAgents({
    configForm: agentConfig(
      {},
      { model: { primary: inheritedAgentModel, fallbacks: [existingFallback] } },
    ),
    access: { canUpdateConfig },
    overview: { modelCatalog: catalog, onModelChainChange },
  });
  openChain(container);
  const chain = container.querySelector<HTMLElement>(".model-chain:not(.model-chain--primary)");
  assert(chain, "Missing fallback chain editor");
  return { container, chain, onModelChainChange };
}

it("edits the ordered fallback chain with model, auth profile and thinking per entry", async () => {
  const { container, chain, onModelChainChange } = renderChain();
  await updatePickers(container);
  const rows = [...chain.querySelectorAll<HTMLElement>(".model-chain__row")];
  expect(rows.length).toBe(1);
  // The row's picker offers the remaining models; picking one stages the whole chain.
  await choosePickerValue(
    rows[0].querySelector<HTMLElement>("openclaw-select-picker")!,
    nextFallback,
  );
  expect(onModelChainChange).toHaveBeenLastCalledWith("beta", {
    primary: { model: inheritedAgentModel, profile: "", thinking: "" },
    fallbacks: [{ model: nextFallback, profile: "", thinking: "" }],
  });
});

it("defers a new fallback until a model is chosen", async () => {
  const { container, chain, onModelChainChange } = renderChain();
  await updatePickers(container);
  const add = chain.querySelector<HTMLButtonElement>(".model-chain__add");
  assert(add, "Missing add button");
  add.click();
  flush();
  expect(onModelChainChange).not.toHaveBeenCalled();
  expect(chain.querySelector(".model-chain__row--pending")).not.toBeNull();
});

it("disables the chain editor without config write access", async () => {
  const { container, chain } = renderChain(false);
  await updatePickers(container);
  expect(chain.querySelector<HTMLButtonElement>(".model-chain__add")?.disabled).toBe(true);
});

it("keeps the full model ids in title for truncated controls", async () => {
  const primary = "fixture/a-very-long-primary-model-id-that-truncates-on-one-line";
  const fallback = "fixture/a-very-long-fallback-model-id-that-truncates-on-one-line";
  const container = renderAgents({
    configForm: agentConfig({}, { model: { primary, fallbacks: [fallback] } }),
  });
  await waitForSolid(() =>
    expect(
      Array.from(container.querySelectorAll(".picker-select__trigger")).map((trigger) =>
        trigger.getAttribute("title"),
      ),
    ).toContain(primary),
  );
  openChain(container);
  const chain = container.querySelector(".model-chain:not(.model-chain--primary)");
  expect(chain?.querySelector(".picker-select__trigger")?.getAttribute("title")).toBe(fallback);
});

it.each([
  [
    "the default subagent model",
    { subagents: { model: inheritedAgentModel } },
    {},
    `Inherit default (${inheritedAgentModel})`,
  ],
  ["plain inheritance without a default", {}, {}, "Inherit default"],
  ["its own subagent model", {}, { subagents: { model: existingFallback } }, "Claude Sonnet 4.6"],
] as const)("shows %s and edits the agent's subagent model", async (_, defaults, beta, shown) => {
  const onSubagentModelChange = vi.fn();
  const container = renderAgents({
    configForm: agentConfig(defaults, beta),
    overview: { modelCatalog: catalog, onSubagentModelChange },
  });
  openAdvanced(container);
  await updatePickers(container);
  const picker = container.querySelector<HTMLButtonElement>("#agent-subagent-model")!;
  expect(picker.textContent).toContain(shown);
  await choosePickerValue(picker, nextFallback);
  expect(onSubagentModelChange).toHaveBeenLastCalledWith("beta", nextFallback);
  if ("subagents" in beta) {
    await choosePickerValue(picker, "__openclaw_inherit_subagent__");
    expect(onSubagentModelChange).toHaveBeenLastCalledWith("beta", null);
  }
});

it.each([
  [
    "its own utility model and fallbacks",
    { utilityModel: { primary: existingFallback, fallbacks: [nextFallback] } },
    "Claude Sonnet 4.6",
    nextFallback,
  ],
  ["an unavailable own utility model", { utilityModel: "retired/small" }, "retired/small", null],
  ["the inherited utility model", {}, `Inherit default (${inheritedAgentModel})`, null],
] as const)("shows %s and edits the agent's override", async (_, beta, shown, fallbackNote) => {
  const onUtilityModelChange = vi.fn();
  const container = renderAgents({
    configForm: agentConfig({ utilityModel: inheritedAgentModel }, beta),
    overview: { modelCatalog: catalog, onUtilityModelChange },
  });
  openAdvanced(container);
  await updatePickers(container);
  const picker = container.querySelector<HTMLButtonElement>("#agent-utility-model")!;
  expect(picker.textContent).toContain(shown);
  if (fallbackNote) {
    openChain(container, "Utility fallback model");
    expect(
      container
        .querySelector(".agent-utility-fallbacks .multi-select__chip")
        ?.getAttribute("data-value"),
    ).toBe(fallbackNote);
  }
  await choosePickerValue(picker, "");
  expect(onUtilityModelChange).toHaveBeenLastCalledWith("beta", "");
  await choosePickerValue(picker, nextFallback);
  expect(onUtilityModelChange).toHaveBeenLastCalledWith("beta", nextFallback);
});

it("keeps inherited speed separate from Off and offers the current model’s supported speeds", () => {
  const onFastModeDefaultChange = vi.fn();
  const container = renderAgents({
    configForm: agentConfig(
      { model: inheritedAgentModel, fastModeDefault: "ultrafast" },
      { fastModeDefault: false },
    ),
    overview: {
      modelCatalog: [
        { ...catalog[0], available: true, supportsFastMode: true, serviceTiers: ["ultrafast"] },
      ],
      onFastModeDefaultChange,
    },
  });
  const radios = segments(container, "Speed");
  expect(radios.map((radio) => radio.value)).toEqual(["", "auto", "on", "ultrafast", "off"]);
  expect(radios.find((radio) => radio.checked)?.value).toBe("off");
  expect(segmentLabel(radios[0]!)).toBe("Inherit default (Ultrafast)");
  expect(onFastModeDefaultChange).not.toHaveBeenCalled();
  radios[0]!.click();
  expect(onFastModeDefaultChange).toHaveBeenLastCalledWith("beta", null);
  radios.find((radio) => radio.value === "on")!.click();
  expect(onFastModeDefaultChange).toHaveBeenLastCalledWith("beta", true);
  const inherited = renderAgents({
    configForm: agentConfig({ fastModeDefault: false }),
    overview: { onFastModeDefaultChange },
  });
  const inheritedRadios = segments(inherited, "Speed");
  expect(segmentLabel(inheritedRadios.find((radio) => radio.checked)!)).toBe(
    "Inherit default (Off)",
  );
  inheritedRadios.find((radio) => radio.value === "off")!.click();
  expect(onFastModeDefaultChange).toHaveBeenLastCalledWith("beta", false);
});

it.each(["model", "utilityModel"] as const)(
  "edits the first %s fallback without truncating the chain and can restore inheritance",
  async (field) => {
    const onChange = vi.fn();
    const label = field === "model" ? "Fallback model" : "Utility fallback model";
    const tail = "retired/tail";
    const container = renderAgents({
      configForm: agentConfig(
        { [field]: { fallbacks: ["global/backup"] } },
        { [field]: { fallbacks: [existingFallback, tail] } },
      ),
      overview: {
        modelCatalog: catalog,
        onModelFallbacksChange: onChange,
        onUtilityFallbacksChange: onChange,
      },
    });
    await updatePickers(container);
    const picker = overviewRow(container, label)!.querySelector<HTMLButtonElement>(
      ".picker-select__trigger",
    )!;
    expect(picker.textContent).toContain("Claude Sonnet");
    await choosePickerValue(picker, nextFallback);
    expect(onChange).toHaveBeenLastCalledWith("beta", [nextFallback, tail]);
    await choosePickerValue(picker, "");
    expect(onChange).toHaveBeenLastCalledWith("beta", []);
    await choosePickerValue(picker, "__openclaw_inherit_fallback__");
    expect(onChange).toHaveBeenLastCalledWith("beta", null);
  },
);

it("uses the new model's capabilities while the roster still describes the previous primary", () => {
  const container = renderAgents({
    configForm: agentConfig({}, { model: nextFallback }),
    overview: { modelCatalog: [{ ...catalog[2], thinkingLevels: [{ id: "low", label: "low" }] }] },
    readData: () => ({
      ...data,
      agentsList: {
        ...data.agentsList!,
        agents: [
          {
            id: "beta",
            model: { primary: inheritedAgentModel },
            thinkingLevels,
            thinkingDefault: "high",
          },
        ],
      },
    }),
  });
  expect(segments(container).map(segmentLabel)).toEqual(["Inherit default", "Low"]);
});
