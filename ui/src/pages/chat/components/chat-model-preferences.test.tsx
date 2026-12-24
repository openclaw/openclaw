/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createSignal } from "solid-js";
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { CyberAccessProgram } from "../../../api/types.ts";
import { i18n } from "../../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../../i18n/lib/translate.test-support.ts";
import { createSessionsListResult } from "../../../test-helpers/chat-model.ts";
import { createMediaQueryList } from "../../../test-helpers/media-query.ts";
import { installModelPickerLayout } from "../../../test-helpers/model-picker-layout.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ChatModelControls } from "./chat-model-controls.tsx";

type Props = Parameters<typeof ChatModelControls>[0];

beforeAll(async () => {
  await Promise.all([
    import("./chat-model-picker-panel.tsx"),
    import("./chat-effort-picker-panel.tsx"),
  ]);
});

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) =>
    createMediaQueryList(query, query === "(prefers-reduced-motion: reduce)"),
  );
});

async function controls(overrides: Partial<Props>) {
  installModelPickerLayout();
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const selectedSession = {
    ...sessions.sessions[0]!,
    thinkingLevel: "high",
    thinkingLevels: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
  };
  const onModelSelect = vi.fn(async () => true);
  const onThinkingSelect = vi.fn(async () => true);
  const onFastModeSelect = vi.fn(async () => true);
  const props: Props = {
    activeRunId: null,
    connected: true,
    gatewayAvailable: true,
    loading: false,
    modelSwitching: false,
    modelPickerOpen: true,
    modelCatalogState: { hasSnapshot: true, status: "ready" },
    sending: false,
    stream: null,
    sessionKey: "main",
    modelCatalog: ["primary", "other"].map((id) => ({
      id,
      name: id,
      provider: "example",
      supportsFastMode: true,
    })),
    selectedSession,
    thinkingSession: selectedSession,
    sessionsResult: sessions,
    onModelSelect,
    onThinkingSelect,
    onFastModeSelect,
    ...overrides,
  };
  const [current, setCurrent] = createSignal(props);
  const { container } = mountSolid(() => <ChatModelControls {...current()} />);
  const picker = container.querySelector<HTMLDetailsElement>(".chat-controls__effort-picker")!;
  picker.open = true;
  picker.dispatchEvent(new Event("toggle"));
  flush();
  await waitForSolid(() => {
    expect(container.querySelector(".chat-controls__model-menu")).not.toBeNull();
    expect(container.querySelector("[data-chat-thinking-slider]")).not.toBeNull();
  });
  const update = (next: Partial<Props>) => {
    setCurrent({ ...current(), ...next });
    flush();
  };
  const query = container.querySelector.bind(container);
  return {
    container,
    update,
    selectedSession,
    onModelSelect,
    onThinkingSelect,
    onFastModeSelect,
    model: expectDefined(query<HTMLElement>("[data-chat-model-select]"), "model"),
    option: query<HTMLButtonElement>('[data-chat-model-option="example/other"]'),
    effort: expectDefined(query<HTMLElement>("[data-chat-thinking-select]"), "effort"),
    slider: expectDefined(query<HTMLInputElement>("[data-chat-thinking-slider]"), "slider"),
    speed: expectDefined(query<HTMLButtonElement>("[data-chat-speed-option=on]"), "speed"),
  };
}

it.each([
  { name: "sending", sending: true },
  { name: "preparing", activeRunId: "active-run" },
  { name: "streaming", stream: "A reply in progress" },
])("edits model, reasoning, and speed preferences while $name", async (busy) => {
  const view = await controls(busy);
  expect(view.model.getAttribute("aria-disabled")).toBe("false");
  expect(view.effort.getAttribute("aria-disabled")).toBe("false");
  expectDefined(view.option, "model option").click();
  expect(view.onModelSelect).toHaveBeenCalledWith("example/other", "main", undefined);
  expect(view.slider.disabled).toBe(false);
  view.slider.value = "0";
  view.slider.dispatchEvent(new Event("change", { bubbles: true }));
  expect(view.onThinkingSelect).toHaveBeenCalledWith("low", "main");
  expect(view.speed.disabled).toBe(false);
  view.speed.click();
  expect(view.onFastModeSelect).toHaveBeenCalledWith("on", "main");
});

it.each([
  { name: "offline", connected: false },
  { name: "missing backend", gatewayAvailable: false },
  { name: "model switch", modelSwitching: true },
  {
    name: "write denied",
    modelMutationDisabledReason: "Read only",
    effortMutationDisabledReason: "Read only",
  },
])("retains $name guards during an active response", async (guard) => {
  const { model, option, slider, onModelSelect, onThinkingSelect } = await controls({
    ...guard,
    activeRunId: "active-run",
    stream: "Working",
  });
  expect(model.getAttribute("aria-disabled")).toBe("true");
  expect(slider.disabled).toBe(true);
  option.click();
  slider.value = "0";
  slider.dispatchEvent(new Event("change", { bubbles: true }));
  expect(onModelSelect).not.toHaveBeenCalled();
  expect(onThinkingSelect).not.toHaveBeenCalled();
});

function activeSessionRow(
  sessions: ReturnType<typeof createSessionsListResult>,
  options: { activeModel?: string; activeProvider?: string; runIds?: string[] } = {},
) {
  const { activeModel = "primary", activeProvider = "example", runIds = ["run-1"] } = options;
  return {
    ...sessions.sessions[0]!,
    hasActiveRun: true,
    activeRunIds: runIds,
    activeModel,
    activeModelProvider: activeProvider,
  };
}

it("shows saving and next-turn cues during a reply, then clears them when the reply ends", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const activeRow = activeSessionRow(sessions);
  const view = await controls({
    activeRunId: "run-1",
    sending: false,
    stream: "Working",
    selectedSession: activeRow,
    sessionsResult: sessions,
  });
  const live = view.container.querySelector<HTMLElement>(
    '.chat-controls__model [role="status"][aria-live="polite"]',
  );
  expect(live?.textContent).toBe("");
  expect(view.model.querySelector('[role="status"]')).toBeNull();
  expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();

  // The confirmation dialog sets modelSwitching before any patch is sent.
  view.update({ modelSwitching: true });
  expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
  expect(view.model.getAttribute("aria-busy")).toBe("false");

  view.update({ modelSwitching: false, modelSettingsPending: true });
  await waitForSolid(() =>
    expect(view.container.querySelector('[data-chat-model-timing-cue="saving"]')?.textContent).toBe(
      "Saving…",
    ),
  );
  expect(view.model.getAttribute("aria-busy")).toBe("true");
  expect(
    view.container.querySelector<HTMLElement>('[data-chat-model-timing-note="saving"]')
      ?.textContent,
  ).toBe("Saving the model choice…");
  expect(live?.textContent).toBe("Saving…: Saving the model choice…");

  const switched = createSessionsListResult({
    model: "other",
    modelProvider: "example",
    modelOverrideSource: "user",
  });
  const switchedRow = activeSessionRow(switched, { activeModel: "primary" });
  view.update({
    modelSettingsPending: false,
    selectedSession: switchedRow,
    sessionsResult: switched,
  });
  await waitForSolid(() => {
    expect(
      view.container.querySelector('[data-chat-model-timing-cue="next-turn"]')?.textContent,
    ).toBe("Next turn");
    expect(view.model.textContent).toContain("other");
    expect(view.model.getAttribute("aria-label")).toContain("Applies from the next turn.");
    expect(view.model.getAttribute("aria-busy")).toBe("false");
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="next-turn"]',
      )?.textContent,
    ).toBe("This reply is using primary. Applies from the next turn.");
  });
  expect(live?.textContent).toBe(
    "Next turn: This reply is using primary. Applies from the next turn.",
  );

  view.update({
    activeRunId: null,
    stream: null,
    selectedSession: { ...switched.sessions[0]!, hasActiveRun: false, activeRunIds: [] },
    sessionsResult: switched,
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.container.querySelector("[data-chat-model-timing-note]")).toBeNull();
  });
  expect(live?.textContent).toBe("");
});

it("clears the next-turn cue when switching back to the model that is answering", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const activeRow = activeSessionRow(sessions);
  const view = await controls({
    activeRunId: "run-1",
    stream: "Working",
    selectedSession: activeRow,
    sessionsResult: sessions,
  });
  const switched = createSessionsListResult({
    model: "other",
    modelProvider: "example",
    modelOverrideSource: "user",
  });
  const switchedRow = activeSessionRow(switched, { activeModel: "primary" });
  view.update({ modelSettingsPending: true });
  await waitForSolid(() =>
    expect(view.container.querySelector('[data-chat-model-timing-cue="saving"]')).not.toBeNull(),
  );
  view.update({
    modelSettingsPending: false,
    selectedSession: switchedRow,
    sessionsResult: switched,
  });
  await waitForSolid(() =>
    expect(
      view.container.querySelector('[data-chat-model-timing-cue="next-turn"]')?.textContent,
    ).toBe("Next turn"),
  );

  view.update({ modelSettingsPending: true });
  await waitForSolid(() =>
    expect(view.container.querySelector('[data-chat-model-timing-cue="saving"]')).not.toBeNull(),
  );
  view.update({
    modelSettingsPending: false,
    selectedSession: activeRow,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.container.querySelector("[data-chat-model-timing-note]")).toBeNull();
  });
});

it("clears the next-turn cue when a queued reply starts on the saved model", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const activeRow = activeSessionRow(sessions);
  const view = await controls({
    stream: "Working",
    selectedSession: activeRow,
    sessionsResult: sessions,
  });
  const switched = createSessionsListResult({
    model: "other",
    modelProvider: "example",
    modelOverrideSource: "user",
  });
  const switchedRow = activeSessionRow(switched, { activeModel: "primary" });
  view.update({
    modelSettingsPending: true,
    selectedSession: switchedRow,
    sessionsResult: switched,
  });
  await waitForSolid(() =>
    expect(view.container.querySelector('[data-chat-model-timing-cue="saving"]')).not.toBeNull(),
  );
  view.update({ modelSettingsPending: false });
  await waitForSolid(() =>
    expect(
      view.container.querySelector('[data-chat-model-timing-cue="next-turn"]')?.textContent,
    ).toBe("Next turn"),
  );

  view.update({
    selectedSession: {
      ...switchedRow,
      activeRunIds: ["run-1", "run-2"],
      activeModel: "other",
    },
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.container.querySelector("[data-chat-model-timing-note]")).toBeNull();
  });
});

it("explains an automatic fallback reply without promising a next-turn change", async () => {
  const sessions = createSessionsListResult({
    model: "primary",
    modelProvider: "example",
    modelOverrideSource: "user",
  });
  const selectedSession = activeSessionRow(sessions, { activeModel: "other" });
  const view = await controls({ activeRunId: "run-1", selectedSession, sessionsResult: sessions });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.model.getAttribute("aria-label")).toContain("This reply is using other.");
    expect(view.model.getAttribute("aria-label")).not.toContain("Applies from the next turn.");
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using other.");
  });
});

it("keeps the cue off when the running reply reports a dated provider model", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const selectedSession = activeSessionRow(sessions, { activeModel: "primary-20251201" });
  const view = await controls({ activeRunId: "run-1", selectedSession, sessionsResult: sessions });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.container.querySelector("[data-chat-model-timing-note]")).toBeNull();
  });
});

it("uses the catalog label for a dated fallback reply", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const selectedSession = activeSessionRow(sessions, { activeModel: "other-2025-11-13" });
  const view = await controls({ activeRunId: "run-1", selectedSession, sessionsResult: sessions });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using other.");
  });
});

it("explains a fallback reply when the running provider differs for the same bare model id", async () => {
  const sessions = createSessionsListResult({ model: "shared-id", modelProvider: "example" });
  const selectedSession = activeSessionRow(sessions, {
    activeModel: "shared-id",
    activeProvider: "fallback",
  });
  const view = await controls({
    activeRunId: "run-1",
    modelCatalog: [
      { id: "primary", name: "primary", provider: "example", supportsFastMode: true },
      { id: "other", name: "other", provider: "example", supportsFastMode: true },
      { id: "shared-id", name: "Shared", provider: "example", supportsFastMode: true },
    ],
    selectedSession,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using shared-id.");
  });
});

it("explains a fallback reply when only the running provider is in the catalog", async () => {
  const sessions = createSessionsListResult({ model: "shared-id", modelProvider: "example" });
  const selectedSession = activeSessionRow(sessions, {
    activeModel: "shared-id",
    activeProvider: "saved",
  });
  const view = await controls({
    activeRunId: "run-1",
    modelCatalog: [
      { id: "primary", name: "primary", provider: "example", supportsFastMode: true },
      { id: "other", name: "other", provider: "example", supportsFastMode: true },
      { id: "shared-id", name: "Shared", provider: "saved", supportsFastMode: true },
    ],
    selectedSession,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using Shared.");
  });
});

it("keeps a Claude CLI reply from showing a cue for the canonical saved provider", async () => {
  const sessions = createSessionsListResult({
    model: "claude-sonnet-4-6",
    modelProvider: "anthropic",
  });
  const selectedSession = activeSessionRow(sessions, {
    activeModel: "claude-sonnet-4-6",
    activeProvider: "claude-cli",
  });
  const view = await controls({
    activeRunId: "run-1",
    modelCatalog: [
      {
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        provider: "anthropic",
        supportsFastMode: true,
      },
    ],
    selectedSession,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.container.querySelector("[data-chat-model-timing-note]")).toBeNull();
  });
});

it("keeps a dated model selectable separately from its undated sibling", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const selectedSession = activeSessionRow(sessions, { activeModel: "primary-20251201" });
  const view = await controls({
    activeRunId: "run-1",
    modelCatalog: [
      { id: "primary", name: "Primary", provider: "example", supportsFastMode: true },
      {
        id: "primary-20251201",
        name: "Primary dated",
        provider: "example",
        supportsFastMode: true,
      },
    ],
    selectedSession,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using Primary dated.");
  });
});

it("keeps namespaced model routes distinct without catalog rows", async () => {
  const sessions = createSessionsListResult({
    model: "moonshotai/kimi-k2.6",
    modelProvider: "openrouter",
  });
  const selectedSession = activeSessionRow(sessions, {
    activeModel: "moonshotai/kimi-k2.6",
    activeProvider: "proxy",
  });
  const view = await controls({
    activeRunId: "run-1",
    modelCatalog: [
      { id: "primary", name: "primary", provider: "example", supportsFastMode: true },
      { id: "other", name: "other", provider: "example", supportsFastMode: true },
      {
        id: "moonshotai/kimi-k2.6",
        name: "Kimi K2.6",
        provider: "openrouter",
        supportsFastMode: true,
      },
    ],
    selectedSession,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using moonshotai/kimi-k2.6.");
  });
});

it("clears the saving cue without a next-turn cue when a model save fails", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const activeRow = activeSessionRow(sessions);
  const view = await controls({
    stream: "Working",
    selectedSession: activeRow,
    sessionsResult: sessions,
  });
  view.update({ modelSettingsPending: true });
  await waitForSolid(() =>
    expect(view.container.querySelector('[data-chat-model-timing-cue="saving"]')).not.toBeNull(),
  );
  view.update({ modelSettingsPending: false });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(view.container.querySelector("[data-chat-model-timing-note]")).toBeNull();
  });
});

it("keeps showing the cue for a background reply after a local reply ends", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const view = await controls({
    activeRunId: "run-1",
    stream: "Working",
    sessionsResult: sessions,
  });
  expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();

  const backgroundRow = activeSessionRow(sessions, {
    activeModel: "other",
    runIds: ["run-2"],
  });
  view.update({
    activeRunId: null,
    stream: null,
    selectedSession: backgroundRow,
    sessionsResult: sessions,
  });
  await waitForSolid(() => {
    expect(view.container.querySelector("[data-chat-model-timing-cue]")).toBeNull();
    expect(
      view.container.querySelector<HTMLElement>(
        '.chat-controls__model-menu [data-chat-model-timing-note="running"]',
      )?.textContent,
    ).toBe("This reply is using other.");
  });
});

it("retires and restores an unavailable context-window control with its access guard", async () => {
  const contextWindowTarget = {
    contextWindow: "standard",
    contextWindowDefault: "standard",
    contextWindows: [
      { id: "standard", label: "Standard", contextWindow: 100_000 },
      { id: "extended", label: "Extended", contextWindow: 200_000 },
    ],
  };
  const view = await controls({
    contextWindowTarget,
    contextWindowMutationDisabledReason: "Admin only",
  });
  expect(
    view.container.querySelector<HTMLButtonElement>(".chat-controls__context-trigger")?.disabled,
  ).toBe(true);
  view.update({ contextWindowTarget: { contextWindows: [] } });
  expect(view.container.querySelector(".chat-controls__context-trigger")).toBeNull();
  view.update({ contextWindowTarget });
  expect(
    view.container.querySelector<HTMLButtonElement>(".chat-controls__context-trigger")?.disabled,
  ).toBe(true);
});

it("refreshes context choices when a replaced session has unchanged model facts", async () => {
  const sessionsResult = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const contextWindows = [
    { id: "standard", label: "Standard", contextWindow: 100_000 },
    { id: "extended", label: "Extended", contextWindow: 200_000 },
  ];
  const selectedSession = {
    ...sessionsResult.sessions[0]!,
    contextWindow: "standard",
    contextWindowDefault: "standard",
    contextWindows,
  };
  const view = await controls({ selectedSession, sessionsResult });
  const toggle = () =>
    expectDefined(
      view.container.querySelector<HTMLButtonElement>(".chat-controls__context-trigger"),
      "context window toggle",
    );
  expect(toggle().getAttribute("aria-label")).toBe("Context window: Standard");

  view.update({ selectedSession: { ...selectedSession, contextWindow: "extended" } });
  expect(toggle().getAttribute("aria-label")).toBe("Context window: Extended");
  const choices = [
    ...view.container.querySelectorAll('.chat-controls__context-options [role="menuitemradio"]'),
  ];
  expect(
    choices.map((choice) => [choice.textContent, choice.getAttribute("aria-checked")]),
  ).toEqual([
    ["Standard", "false"],
    ["Extended", "true"],
  ]);

  view.update({ selectedSession: { ...selectedSession, contextWindows: [] } });
  expect(view.container.querySelector(".chat-controls__context-trigger")).toBeNull();
});

it("updates model selection against a retained and replaced catalog", async () => {
  const view = await controls({});
  const option = (id: string) =>
    view.container.querySelector<HTMLButtonElement>(`[data-chat-model-option="example/${id}"]`);
  const selectSession = (model: string) => {
    const sessions = createSessionsListResult({
      model,
      modelProvider: "example",
      modelOverrideSource: "user",
    });
    view.update({ selectedSession: sessions.sessions[0], sessionsResult: sessions });
  };

  selectSession("other");
  await waitForSolid(() => {
    expect(option("other")?.getAttribute("aria-selected")).toBe("true");
    expect(option("primary")?.getAttribute("aria-selected")).toBe("false");
  });

  view.update({
    modelCatalog: [
      { id: "other", name: "Other refreshed", provider: "example", supportsFastMode: true },
      { id: "replacement", name: "Replacement", provider: "example", supportsFastMode: true },
    ],
  });
  await waitForSolid(() => {
    expect(option("other")?.textContent).toContain("Other refreshed");
    expect(option("replacement")).not.toBeNull();
    expect(option("primary")).toBeNull();
  });

  selectSession("replacement");
  await waitForSolid(() => {
    expect(option("replacement")?.getAttribute("aria-selected")).toBe("true");
    expect(option("other")?.getAttribute("aria-selected")).toBe("false");
    expect(view.model.textContent).toContain("Replacement");
  });
  expectDefined(option("other"), "refreshed model option").click();
  expect(view.onModelSelect).toHaveBeenCalledWith("example/other", "main", undefined);
});

it("prepares account headings only when the model picker opens", async () => {
  let profileReads = 0;
  installModelPickerLayout();
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const props: Props = {
    activeRunId: null,
    connected: true,
    gatewayAvailable: true,
    loading: false,
    modelSwitching: false,
    modelCatalogState: { hasSnapshot: true, status: "ready" },
    sending: false,
    stream: null,
    sessionKey: "main",
    modelCatalog: [{ id: "primary", name: "Primary", provider: "example" }],
    selectedSession: sessions.sessions[0],
    sessionsResult: sessions,
    modelAuthStatusResult: {
      ts: 1,
      providers: [
        {
          provider: "example",
          displayName: "Example",
          status: "ok",
          get profiles() {
            profileReads += 1;
            return [{ profileId: "example:oauth", type: "oauth" as const, status: "ok" as const }];
          },
        },
      ],
    },
  };
  const [open, setOpen] = createSignal(false);
  const view = mountSolid(() => <ChatModelControls {...props} modelPickerOpen={open()} />);
  flush();
  expect(profileReads).toBe(0);
  setOpen(true);
  await waitForSolid(() =>
    expect(
      view.container.querySelector(
        '[data-chat-model-provider-group="example"] .chat-controls__auth-meta-label',
      )?.textContent,
    ).toBe("Subscription"),
  );
  expect(profileReads).toBeGreaterThan(0);
});

it("refreshes provider account labels when the locale changes without new props", async () => {
  const restoreI18n = captureI18nStateForTesting();
  onTestFinished(restoreI18n);
  await i18n.setLocale("en");
  const view = await controls({
    modelSelectionTarget: "session",
    modelAuthStatusResult: {
      ts: 1,
      providers: [
        {
          provider: "example",
          displayName: "Example",
          status: "ok",
          profiles: [{ profileId: "example:oauth", type: "oauth", status: "ok" }],
        },
      ],
    },
  });
  const label = () =>
    view.container.querySelector(
      '[data-chat-model-provider-group="example"] .chat-controls__auth-meta-label',
    )?.textContent;
  expect(label()).toBe("Subscription");
  await i18n.setLocale("de");
  await waitForSolid(() => expect(label()).toBe("Abonnement"));
});

it("refreshes a retained session model when the containing frame changes", async () => {
  const sessions = createSessionsListResult({ model: "primary", modelProvider: "example" });
  const selectedSession = { ...sessions.sessions[0]!, modelOverrideSource: "user" as const };
  const view = await controls({ selectedSession });
  expect(view.model.textContent).toContain("primary");

  selectedSession.model = "other";
  view.update({ stream: "A new activity frame" });
  await waitForSolid(() => {
    expect(view.model.textContent).toContain("other");
    expect(expectDefined(view.option, "model option").getAttribute("aria-selected")).toBe("true");
  });
});

it("refreshes saved and effective speed on a retained target when the frame changes", async () => {
  const fastModeTarget: NonNullable<Props["fastModeTarget"]> = {
    model: "primary",
    modelProvider: "example",
    fastMode: false,
    effectiveFastMode: false,
  };
  const view = await controls({ fastModeTarget });
  expect(view.speed.getAttribute("aria-checked")).toBe("false");

  fastModeTarget.fastMode = true;
  fastModeTarget.effectiveFastMode = true;
  view.update({ stream: "Saved speed refreshed" });
  expect(view.speed.getAttribute("aria-checked")).toBe("true");
  expectDefined(
    view.container.querySelector<HTMLButtonElement>("[data-chat-speed-option=off]"),
    "standard speed option",
  ).click();
  expect(view.onFastModeSelect).toHaveBeenCalledWith("off", "main");

  fastModeTarget.effectiveFastMode = false;
  view.update({ stream: "Effective speed refreshed" });
  expect(view.speed.getAttribute("aria-checked")).toBe("false");
});

it.each(["idle", "loading"] as const)(
  "shows the current session effort without allowing edits while the catalog is %s",
  async (status) => {
    const view = await controls({ sessionRowCurrent: true });
    const picker = view.effort.closest("details")!;
    const pending = { hasSnapshot: false, status };
    view.update({ modelCatalog: [], modelCatalogState: pending });
    expect(picker.getAttribute("aria-hidden")).toBe("false");
    expect(view.effort.textContent).toContain("High");
    expect(view.effort.getAttribute("aria-disabled")).toBe("true");
    expect(view.slider.disabled).toBe(true);
    view.update({ modelCatalogState: { ...pending, retired: true } });
    expect(picker.getAttribute("aria-hidden")).toBe("true");
    view.update({ modelCatalogState: pending, sessionRowCurrent: false });
    expect(picker.getAttribute("aria-hidden")).toBe("true");
    const levels = ["low", "high", "ultra"].map((id) => ({ id, label: id }));
    const ultra = { ...view.selectedSession, thinkingLevel: "ultra", thinkingLevels: levels };
    view.update({ sessionRowCurrent: true, selectedSession: ultra, thinkingSession: ultra });
    expect(picker.getAttribute("aria-hidden")).toBe("false");
    expect(view.effort.textContent).toContain("Ultra");
    expect(view.effort.getAttribute("aria-disabled")).toBe("true");
  },
);

it("keeps known effort visible but disabled until the same connection returns", async () => {
  const view = await controls({});
  const picker = view.container.querySelector<HTMLDetailsElement>(".chat-controls__effort-picker")!;
  expect(view.effort.textContent).toContain("High");
  view.update({ connected: false, modelCatalogState: { hasSnapshot: true, status: "offline" } });
  expect(picker.getAttribute("aria-hidden")).toBe("false");
  expect(picker.hasAttribute("inert")).toBe(false);
  expect(view.effort.textContent).toContain("High");
  expect(view.effort.getAttribute("aria-disabled")).toBe("true");
  expect(view.slider.disabled).toBe(true);
  expect(view.speed.disabled).toBe(true);
  view.slider.value = "0";
  view.slider.dispatchEvent(new Event("change", { bubbles: true }));
  view.speed.click();
  expect(view.onThinkingSelect).not.toHaveBeenCalled();
  expect(view.onFastModeSelect).not.toHaveBeenCalled();
  view.update({ connected: true, modelCatalogState: { hasSnapshot: true, status: "ready" } });
  expect(view.effort.textContent).toContain("High");
  expect(view.effort.getAttribute("aria-disabled")).toBe("false");
  expect(view.slider.disabled).toBe(false);
});

it.each([
  { hasSnapshot: false, initialized: false, status: "offline" as const },
  { hasSnapshot: false, retired: true, status: "offline" as const },
])("does not expose effort without an admitted catalog snapshot: %j", async (modelCatalogState) => {
  const view = await controls({});
  view.update({ connected: false, modelCatalog: [], modelCatalogState });
  const picker = view.container.querySelector(".chat-controls__effort-picker")!;
  expect(picker.getAttribute("aria-hidden")).toBe("true");
  expect(picker.hasAttribute("inert")).toBe(true);
});

it("does not invent reasoning options for an offline non-reasoning model", async () => {
  const view = await controls({});
  const selectedSession = {
    key: "main",
    kind: "direct" as const,
    updatedAt: 1,
    model: "plain",
    modelProvider: "example",
    thinkingLevels: [],
    thinkingDefault: "off",
  };
  view.update({
    connected: false,
    modelCatalog: [
      {
        id: "plain",
        name: "Plain",
        provider: "example",
        reasoning: false,
        thinkingLevels: [],
        thinkingDefault: "off",
      },
    ],
    modelCatalogState: { hasSnapshot: true, status: "offline" },
    selectedSession,
    thinkingSession: selectedSession,
  });
  expect(view.container.querySelector("[data-chat-thinking-select]")).toBeNull();
});

it("retains the Access selection without borrowing entitlement from another runtime or a retired catalog", async () => {
  const model = {
    id: "primary",
    name: "primary",
    provider: "example",
    supportsFastMode: true,
    agentRuntime: { id: "openclaw", source: "model" as const },
    availableAccessPrograms: {
      cyber: ["standard", "daybreak_blue"] satisfies CyberAccessProgram[],
    },
    cyberAccessProgramDefault: "daybreak_blue" as const,
    runtimeChoices: [{ agentRuntime: { id: "codex", source: "model" as const } }],
  };
  const onSelect = vi.fn();
  const view = await controls({
    modelCatalog: [model, { id: "other", name: "other", provider: "example" }],
    selectedAgentRuntime: "codex",
    requestedAccessProgram: "daybreak_red",
    onAccessProgramSelect: onSelect,
  });
  const caption = () => view.container.querySelector(".chat-controls__access-caption")?.textContent;
  const readToggle = () =>
    view.container.querySelector<HTMLInputElement>(".chat-controls__access-head input");
  expect(readToggle()).toBeNull();
  view.update({ selectedAgentRuntime: "openclaw" });
  const toggle = expectDefined(readToggle(), "Daybreak toggle");
  expect(toggle.checked).toBe(false);
  expect(caption()).toBeUndefined();
  view.update({ requestedAccessProgram: undefined });
  expect(toggle.checked).toBe(true);
  expect(caption()).toBe("Blue");
  toggle.addEventListener("click", () => view.update({ stream: "New activity frame" }), {
    capture: true,
    once: true,
  });
  toggle.click();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("standard", "main");
  view.update({ requestedAccessProgram: "standard" });
  expect(toggle.checked).toBe(false);
  expect(caption()).toBeUndefined();
  view.update({ requestedAccessProgram: undefined });
  expect(toggle.checked).toBe(true);
  view.update({ modelCatalogState: { hasSnapshot: true, status: "loading", retired: true } });
  expect(readToggle()).toBeNull();
  view.update({ requestedAccessProgram: "daybreak_red" });
  expect(readToggle()).toBeNull();
  view.update({
    modelCatalogState: { hasSnapshot: true, status: "ready" },
    modelCatalog: [{ ...model, available: false }],
  });
  expect(readToggle()?.disabled).toBe(true);
  onSelect.mockClear();
  readToggle()?.click();
  expect(onSelect).not.toHaveBeenCalled();
});

it.each(["api_key", "oauth"] as const)(
  "keeps a selected saved %s account ahead of native Claude metadata",
  async (type) => {
    const view = await controls({
      modelCatalog: [
        { id: "primary", name: "primary", provider: "example", supportsFastMode: true },
        { id: "other", name: "other", provider: "example", supportsFastMode: true },
        { id: "claude-test", name: "Claude test", provider: "claude-cli" },
      ],
      accountSelection: {
        kind: "shared",
        authProfileId: "anthropic:selected",
        label: "Saved account",
      },
      modelAuthStatusResult: {
        ts: 1,
        providers: [
          {
            provider: "claude-cli",
            displayName: "Claude CLI",
            status: "ok",
            profiles: [],
            nativeAuth: { kind: "subscription", plan: "Max" },
          },
          {
            provider: "anthropic",
            displayName: "Claude",
            status: "static",
            profiles: [
              {
                profileId: "anthropic:selected",
                type,
                status: "static",
                displayName: "Saved subscription",
              },
            ],
          },
        ],
      },
    });
    view.container
      .querySelector<HTMLButtonElement>('[data-chat-model-provider-toggle="anthropic"]')!
      .click();
    flush();
    expect(
      view.container.querySelector(
        '[data-chat-model-provider-group="anthropic"] .chat-controls__auth-meta-label',
      )?.textContent,
    ).toBe(type === "api_key" ? "API key" : "Saved subscription");
  },
);
