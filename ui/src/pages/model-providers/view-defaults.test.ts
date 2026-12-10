/* @vitest-environment jsdom */

import { assert, expect, it, vi } from "vitest";
import { choosePickerValue, openPicker, updatePickers } from "../../test-helpers/select-picker.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { mount, openMoreSettings, props, settingsRow } from "./view.test-support.tsx";

const trigger = (container: Element, setting: string) =>
  container.querySelector<HTMLButtonElement>(`#model-providers-${setting}-model`)!;
const optionSelector = (id: string) => `[role="option"][data-value="fixture/${id}"]`;

it("offers only decision models, even without a chat provider, and retains an unavailable selection", async () => {
  const onDecisionChange = vi.fn();
  const viewProps = props({
    configuredModels: [],
    decisionModels: [{ provider: "typesafe", id: "jev-latest", name: "Jev", pluginId: "typesafe" }],
    defaultModels: {
      primary: "",
      fallbacks: [],
      utilityModel: null,
      decisionModel: "typesafe/retired",
    },
    onDecisionChange,
  });
  const container = mount(viewProps);
  await updatePickers(container);
  const picker = trigger(container, "decision");
  expect(picker.disabled).toBe(false);
  expect(picker.textContent).toContain("typesafe/retired");
  await openPicker(picker);
  expect(
    container.querySelectorAll('[role="option"][data-value="typesafe/jev-latest"]'),
  ).toHaveLength(1);
  await choosePickerValue(picker, "typesafe/retired");
  expect(onDecisionChange).not.toHaveBeenCalled();
  await choosePickerValue(picker, "typesafe/jev-latest");
  expect(onDecisionChange).toHaveBeenLastCalledWith("typesafe/jev-latest");
  await choosePickerValue(picker, "");
  expect(onDecisionChange).toHaveBeenLastCalledWith(null);

  mount({ ...viewProps, defaultsMutationBlockedReason: "Read only" }, container);
  await updatePickers(container);
  expect(trigger(container, "decision").disabled).toBe(true);
});

it("retains a saved unavailable model without offering it for another default setting", async () => {
  const onUtilityChange = vi.fn();
  const onUtilityFallbackChange = vi.fn();
  const container = mount(
    props({
      configuredModels: [
        { provider: "fixture", id: "ready", name: "Ready", available: true },
        { provider: "fixture", id: "blocked", name: "Blocked", available: false },
        { provider: "fixture", id: "last", name: "Last", available: true },
      ],
      defaultModels: {
        primary: "fixture/ready",
        fallbacks: ["fixture/blocked"],
        utilityModel: { primary: "fixture/blocked", fallbacks: ["fixture/ready", "fixture/last"] },
      },
      onUtilityChange,
      onUtilityFallbackChange,
    }),
  );
  await updatePickers(container);
  const blocked: Element[] = [];
  const ready: Element[] = [];
  for (const picker of container.querySelectorAll<HTMLElement>("openclaw-select-picker")) {
    await openPicker(picker);
    blocked.push(...picker.querySelectorAll(optionSelector("blocked")));
    ready.push(...picker.querySelectorAll(optionSelector("ready")));
  }
  expect(blocked).toHaveLength(4);
  expect(blocked.every((option) => option.getAttribute("aria-disabled") === "true")).toBe(true);
  expect(ready.every((option) => option.getAttribute("aria-disabled") === "false")).toBe(true);
  const utility = trigger(container, "utility");
  expect(utility.textContent).toContain("Blocked");
  await choosePickerValue(utility, "fixture/blocked");
  expect(onUtilityChange).not.toHaveBeenCalled();
  await choosePickerValue(utility, "__openclaw_automatic_utility__");
  expect(onUtilityChange).toHaveBeenCalledExactlyOnceWith(null);
  const row = settingsRow(container, "Utility fallback model");
  expect(row.textContent).toContain("1 more fallback after this one");
  const picker = row.querySelector<HTMLButtonElement>(".picker-select__trigger")!;
  expect(picker.textContent).toContain("Ready");
  expect(row.querySelector(optionSelector("blocked"))).toBeNull();
  await choosePickerValue(picker, "fixture/last");
  expect(onUtilityFallbackChange).toHaveBeenLastCalledWith("fixture/last");
});

it("shows a saved subagent model unfolded and clears it back to not set", async () => {
  const onSubagentChange = vi.fn();
  const container = mount(
    props({
      configuredModels: [
        { provider: "fixture", id: "ready", name: "Ready", available: true },
        { provider: "fixture", id: "last", name: "Last", available: true },
      ],
      defaultModels: {
        primary: "fixture/ready",
        fallbacks: [],
        utilityModel: null,
        subagentModel: "fixture/last",
      },
      onSubagentChange,
    }),
  );
  await updatePickers(container);
  const picker = trigger(container, "subagent");
  expect(picker.textContent).toContain("Last");
  await choosePickerValue(picker, "fixture/ready");
  expect(onSubagentChange).toHaveBeenLastCalledWith("fixture/ready");
  await choosePickerValue(picker, "__openclaw_inherit_subagent__");
  expect(onSubagentChange).toHaveBeenLastCalledWith(null);
});

it("chooses a harness for the primary or fallback without offering the primary again", async () => {
  const onPrimaryChange = vi.fn();
  const onFallbackChange = vi.fn();
  const container = mount(
    props({
      configuredModels: ["First", "Second"].map((name) => ({
        id: name.toLowerCase(),
        name,
        provider: "openai",
        available: true,
        agentRuntime: { id: "codex", source: "model" },
        runtimeChoices: [{ agentRuntime: { id: "agent-only", source: "model" }, available: true }],
        defaultModelRuntimes: {
          base: { agentRuntime: { id: "openclaw", source: "model" }, available: true },
          alternatives: [
            { agentRuntime: { id: "codex", source: "model" }, available: true },
            { agentRuntime: { id: "hidden", source: "model" }, manualSelectionAllowed: false },
            { agentRuntime: { id: "offline", source: "model" }, available: false },
          ],
        },
      })),
      defaultModels: {
        primary: "openai/first",
        fallbacks: ["openai/second"],
        utilityModel: null,
        runtimes: { "openai/first": { id: "codex" } },
      },
      onPrimaryChange,
      onFallbackChange,
    }),
  );
  await updatePickers(container);
  const primary = settingsRow(container, "Model").querySelector<HTMLButtonElement>(
    ".picker-select__trigger",
  )!;
  const fallback = settingsRow(container, "Fallback model").querySelector<HTMLButtonElement>(
    ".picker-select__trigger",
  )!;
  expect(primary.textContent).toContain("First · Codex");
  const menu = await openPicker(primary);
  const option = (parent: Element, label: string) =>
    [...parent.querySelectorAll<HTMLElement>('[role="option"]')].find((row) =>
      row.textContent?.includes(label),
    );
  expect(option(menu, "Hidden")).toBeUndefined();
  expect(option(menu, "Agent Only")).toBeUndefined();
  expect(option(menu, "First · Offline")?.getAttribute("aria-disabled")).toBe("true");
  option(menu, "First · OpenClaw")!.click();
  expect(onPrimaryChange).toHaveBeenCalledWith("openai/first", {
    id: "openclaw",
    base: "openclaw",
  });
  const backup = await openPicker(fallback);
  expect(option(backup, "First")).toBeUndefined();
  option(backup, "Second · Codex")!.click();
  expect(onFallbackChange).toHaveBeenCalledWith("openai/second", { id: "codex", base: "openclaw" });
});

it("can return a saved harness pin to the ordinary base when the defaults preview is omitted", async () => {
  const onPrimaryChange = vi.fn();
  const container = mount(
    props({
      configuredModels: [
        {
          provider: "openai",
          id: "current",
          name: "Current",
          available: true,
          agentRuntime: { id: "openclaw", source: "model" },
          runtimeChoices: [{ agentRuntime: { id: "agentsapi", source: "model" }, available: true }],
        },
      ],
      defaultModels: {
        primary: "openai/current",
        fallbacks: [],
        utilityModel: null,
        runtimes: { "openai/current": { id: "codex" } },
      },
      onPrimaryChange,
    }),
  );
  await updatePickers(container);
  const picker = settingsRow(container, "Model").querySelector<HTMLButtonElement>(
    ".picker-select__trigger",
  )!;
  expect(picker.textContent).toContain("Current · Codex");
  const menu = await openPicker(picker);
  expect(
    [...menu.querySelectorAll<HTMLElement>('[role="option"]')].map(({ dataset }) => dataset.value),
  ).not.toContain(JSON.stringify(["openai/current", "agentsapi"]));
  await choosePickerValue(picker, JSON.stringify(["openai/current", "openclaw"]));
  expect(onPrimaryChange).toHaveBeenCalledExactlyOnceWith("openai/current", {
    id: "openclaw",
    base: "openclaw",
  });
});

it("names agents with their own utility settings and opens their Overview", async () => {
  const onOpenAgent = vi.fn();
  const container = mount(
    props({
      configuredModels: [
        { provider: "fixture", id: "small", name: "Swift" },
        { provider: "fixture", id: "backup", name: "Writer" },
        { provider: "other", id: "backup", name: "Writer" },
        { provider: "other", id: "missing", name: "Wrong provider" },
        { provider: "fixture", id: "blank", name: " " },
        { provider: "fixture", id: "small", name: "Swift", selectionRef: "fixture/small@pin" },
      ],
      utilityOverrides: [
        {
          agentId: "forge",
          label: "Forge",
          model: "fixture/small",
          fallbacks: ["other/backup", "fixture/missing", "fixture/blank", "fixture/small@pin"],
        },
        { agentId: "quiet", label: "Quiet", model: "", fallbacks: [] },
      ],
      onOpenAgent,
    }),
  );
  openMoreSettings(container);
  const row = settingsRow(container, "Utility model");
  expect(row.textContent).toContain(
    "Forge: Swift · fallbacks: Writer (other/backup), fixture/missing, fixture/blank, fixture/small@pin",
  );
  expect(row.textContent).toContain("Quiet: Disabled");
  const link = row.querySelector<HTMLAnchorElement>('[data-agent-id="forge"] a')!;
  expect(link.getAttribute("href")).toBe("/settings/agents/forge");
  link.click();
  expect(onOpenAgent).toHaveBeenCalledWith("forge");
});

it("keeps the global decision model reachable for a new user without a chat model", () => {
  const container = mount(
    props({
      cards: [],
      configuredModels: [],
      decisionModels: [
        { provider: "typesafe", id: "jev-latest", name: "Jev", pluginId: "typesafe" },
      ],
      defaultModels: { primary: "", fallbacks: [], utilityModel: null },
      thinkingOverridden: false,
      fastModeOverridden: false,
      catalogProviders: [
        {
          id: "openai",
          label: "OpenAI",
          choices: [],
          authProviders: ["openai"],
          apiKeyProviders: [],
        },
      ],
    }),
  );
  // The catalog stays the first action; the defaults wait below it.
  const sections = [
    ...container.querySelectorAll("[data-models-catalog], .model-providers__defaults"),
  ];
  expect(sections.map((section) => section.matches("[data-models-catalog]"))).toEqual([
    true,
    false,
  ]);
  openMoreSettings(container);
  expect(trigger(container, "decision")).not.toBeNull();
});

it("restores the ordered global fallback chain editor with a profile per entry and no fixed cap", async () => {
  const onFallbackChainChange = vi.fn();
  const container = mount(
    props({
      configuredModels: [
        { provider: "openai", id: "first", name: "First", available: true },
        { provider: "anthropic", id: "second", name: "Second", available: true },
        { provider: "google", id: "third", name: "Third", available: true },
        { provider: "google", id: "fourth", name: "Fourth", available: true },
      ],
      authStatus: {
        ts: 1,
        providers: [
          {
            provider: "anthropic",
            displayName: "Anthropic",
            status: "ok",
            profiles: [{ profileId: "anthropic:work", type: "oauth", status: "ok" }],
          },
        ],
      },
      defaultModels: {
        primary: "openai/first",
        fallbacks: ["anthropic/second@anthropic:work", "google/third"],
        utilityModel: null,
      },
      onFallbackChainChange,
    }),
  );
  openMoreSettings(container);
  const toggle = settingsRow(container, "Fallback model").querySelector<HTMLButtonElement>(
    ".model-settings__edit-chain",
  );
  assert(toggle, "the global fallback row exposes the ordered chain editor");
  toggle.click();
  flush();
  const chain = container.querySelector<HTMLElement>(".model-chain");
  assert(chain, "Missing fallback chain editor");
  await updatePickers(container);
  // The list has no fixed cap: every authored entry keeps its own editable row, and the
  // second account of a model is a first-class entry with its own auth profile.
  const rows = [...chain.querySelectorAll<HTMLElement>(".model-chain__row")];
  expect(rows.length).toBe(2);
  expect(rows[0].querySelector(".picker-select__trigger")?.getAttribute("title")).toBe(
    "anthropic/second",
  );
  expect(rows[0].querySelector<HTMLSelectElement>(".model-chain__profile")?.value).toBe(
    "anthropic:work",
  );
  // Adding an entry stages the whole ordered chain through the single defaults writer.
  chain.querySelector<HTMLButtonElement>(".model-chain__add")!.click();
  flush();
  await updatePickers(container);
  const pending = chain.querySelector<HTMLElement>(".model-chain__row--pending");
  assert(pending, "Missing pending chain row");
  await choosePickerValue(
    pending.querySelector<HTMLElement>("openclaw-select-picker")!,
    "google/fourth",
  );
  expect(onFallbackChainChange).toHaveBeenLastCalledWith([
    { model: "anthropic/second", profile: "anthropic:work", thinking: "" },
    { model: "google/third", profile: "", thinking: "" },
    { model: "google/fourth", profile: "", thinking: "" },
  ]);
});
