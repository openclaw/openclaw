/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createSignal } from "solid-js";
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { CyberAccessProgram } from "../../../api/types.ts";
import { i18n } from "../../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../../i18n/lib/translate.test-support.ts";
import { sessionsResult as createSessionResult } from "../../../lib/sessions/session-capability.test-support.ts";
import {
  patchReceipt,
  sessionRow,
  sessionRpcHarness,
} from "../../../lib/sessions/session-rpc.test-support.ts";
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
    option: expectDefined(
      query<HTMLButtonElement>('[data-chat-model-option="example/other"]'),
      "model option",
    ),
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
  view.option.click();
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

it.each(["materialized", "rowless", "provider collision"] as const)(
  "keeps optimistic model labels responsive without editing unconfirmed settings (%s)",
  async (state) => {
    const view = await controls({});
    if (state === "rowless") {
      view.update({
        selectedSession: undefined,
        thinkingSession: undefined,
        sessionsResult: createSessionsListResult({
          omitSessionFromList: true,
          defaultsModel: "primary",
          defaultsProvider: "example",
          defaultsThinkingLevels: view.selectedSession.thinkingLevels,
          defaultsThinkingDefault: "high",
        }),
      });
    } else if (state === "provider collision") {
      const session = { ...view.selectedSession, model: "other", modelProvider: "previous" };
      view.update({ selectedSession: session, thinkingSession: session });
    }
    const previousLabel = view.model.textContent;
    const option = (id: string) =>
      view.container.querySelector<HTMLButtonElement>(`[data-chat-model-option="example/${id}"]`);
    const selectSession = (model: string) => {
      const sessions = createSessionsListResult({
        model,
        modelProvider: "example",
        modelOverrideSource: "user",
      });
      const selectedSession = {
        ...sessions.sessions[0]!,
        thinkingLevel: "high",
        thinkingLevels: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      };
      view.update({
        selectedSession,
        thinkingSession: selectedSession,
        sessionsResult: sessions,
      });
    };

    view.update({ modelOverrides: { main: "example/other" } });
    expect(view.model.textContent).toContain("other");
    expect(view.model.getAttribute("aria-disabled")).toBe("false");
    expect(view.effort.textContent).toContain("High");
    expect(view.effort.getAttribute("aria-disabled")).toBe("true");
    expect(view.slider.disabled).toBe(true);
    expect(view.speed.disabled).toBe(true);
    view.slider.value = "0";
    view.slider.dispatchEvent(new Event("change", { bubbles: true }));
    view.speed.click();
    expect(view.onThinkingSelect).not.toHaveBeenCalled();
    expect(view.onFastModeSelect).not.toHaveBeenCalled();
    const picker = view.effort.closest("details")!;
    picker.open = false;
    view.effort.click();
    expect(picker.open).toBe(false);

    view.update({ modelOverrides: {} });
    expect(view.model.textContent).toBe(previousLabel);
    expect(view.effort.textContent).toContain("High");
    expect(view.effort.getAttribute("aria-disabled")).toBe("false");
    expect(view.slider.disabled).toBe(false);
    expect(view.slider.dataset.chatThinkingValues).toBe("low,high");
    expect(view.speed.disabled).toBe(false);
    view.effort.click();
    expect(picker.open).toBe(true);

    view.update({ modelOverrides: { main: "example/other" } });
    selectSession("other");
    expect(view.effort.textContent).toContain("High");
    expect(view.effort.getAttribute("aria-disabled")).toBe("false");
    expect(view.slider.disabled).toBe(false);
    expect(view.slider.dataset.chatThinkingValues).toBe("medium,high");
    expect(view.speed.disabled).toBe(false);
    view.update({ modelOverrides: {} });
    expect(view.effort.getAttribute("aria-disabled")).toBe("false");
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
  },
);

it.each([
  "draft",
  "alias",
  "default",
  "default provider collision",
  "agent default",
  "restricted default",
] as const)("reconciles %s model settings without stale edits", async (selection) => {
  const view = await controls({});
  const collidingDefaults = [
    "default provider collision",
    "agent default",
    "restricted default",
  ].includes(selection);
  const session = {
    ...view.selectedSession,
    model: "shared",
    modelProvider: "example",
    modelOverrideSource: "user" as const,
    contextWindow: "standard",
    contextWindows: [
      { id: "standard", label: "Standard", contextWindow: 100_000 },
      { id: "extended", label: "Extended", contextWindow: 200_000 },
    ],
  };
  if (collidingDefaults) {
    view.update({
      modelCatalog: [
        { id: "shared", provider: "example", name: "Shared model", supportsFastMode: true },
      ],
      selectedSession: session,
      thinkingSession: session,
      sessionsResult: createSessionsListResult({
        model: "shared",
        modelProvider: "example",
        defaultsModel: "shared",
        defaultsProvider: "previous",
      }),
      ...(selection === "restricted default"
        ? {
            modelCatalogState: {
              hasSnapshot: true,
              status: "ready",
              modelSelectionPolicy: { restricted: true, defaultModel: "example/shared" },
            },
          }
        : {}),
    });
  }
  view.update({
    modelOverrides: { main: selection === "draft" || selection === "alias" ? "primary" : null },
    ...(selection === "draft" ? { selectedSession: undefined } : {}),
    agentDefaultModel:
      selection === "agent default"
        ? "example/shared"
        : selection === "restricted default"
          ? "previous/shared"
          : collidingDefaults
            ? undefined
            : "example/primary",
  });
  expect(view.model.textContent).toContain(collidingDefaults ? "Shared model" : "primary");
  const pending = selection === "default provider collision";
  expect(view.effort.getAttribute("aria-disabled")).toBe(String(pending));
  expect(view.slider.disabled).toBe(pending);
  view.slider.value = "0";
  view.slider.dispatchEvent(new Event("change", { bubbles: true }));
  if (!pending) {
    expect(view.onThinkingSelect).toHaveBeenCalledExactlyOnceWith("low", "main");
    return;
  }
  expect(view.onThinkingSelect).not.toHaveBeenCalled();
  const context = () =>
    view.container.querySelector<HTMLButtonElement>(".chat-controls__context-trigger");
  expect(context()?.disabled).toBe(true);

  view.update({ modelOverrides: {} });
  expect(view.effort.getAttribute("aria-disabled")).toBe("false");
  expect(view.slider.disabled).toBe(false);
  expect(context()?.disabled).toBe(false);
  expect(view.slider.dataset.chatThinkingValues).toBe("low,high");

  view.update({ modelOverrides: { main: null } });
  const confirmed = {
    ...session,
    modelProvider: "previous",
    modelOverrideSource: null,
    thinkingLevels: [
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
  };
  view.update({ selectedSession: confirmed, thinkingSession: confirmed });
  expect(view.effort.textContent).toContain("High");
  expect(view.effort.getAttribute("aria-disabled")).toBe("false");
  expect(view.slider.disabled).toBe(false);
  expect(context()?.disabled).toBe(false);
  expect(view.slider.dataset.chatThinkingValues).toBe("medium,high");
  view.update({ modelOverrides: {} });
  expect(view.effort.getAttribute("aria-disabled")).toBe("false");
});

it.each([
  ["legacy provider", "openai-codex/shared", "openai-codex", "shared", "openai"],
  ["declared model alias", "gemini-3-pro", "google", "gemini-3.1-pro-preview", "google"],
  ["literal namespaced id", "acme/foo-1", "acme", "acme/foo-1", "acme"],
  ["case-variant namespaced id", "acme/FOO-1", "acme", "acme/foo-1", "acme"],
  ["case-variant declared alias", "gemini-3-pro", "google", "GEMINI-3.1-PRO-PREVIEW", "google"],
])(
  "unlocks confirmed %s settings with a retained override",
  async (_name, model, provider, id, canonicalProvider) => {
    const view = await controls({});
    const selectedSession = { ...view.selectedSession, model, modelProvider: provider };
    view.update({
      modelCatalog: [
        { id, provider: canonicalProvider, name: "Confirmed model", supportsFastMode: true },
        { id: "foo-1", provider: "acme", name: "Unprefixed sibling" },
      ],
      modelOverrides: { main: `${canonicalProvider}/${id}` },
      selectedSession,
      thinkingSession: selectedSession,
    });
    expect(view.model.textContent).toContain("Confirmed model");
    expect(view.effort.textContent).toContain("High");
    expect(view.effort.getAttribute("aria-disabled")).toBe("false");
    expect(view.slider.disabled).toBe(false);
    view.slider.value = "0";
    view.slider.dispatchEvent(new Event("change", { bubbles: true }));
    expect(view.onThinkingSelect).toHaveBeenCalledExactlyOnceWith("low", "main");
  },
);

it.each([
  {
    name: "bare provider aliases",
    requested: "gpt-5",
    model: "gpt-5",
    provider: "openai",
    otherProviders: ["openai-codex"],
    editable: true,
  },
  {
    name: "bare declared alias",
    requested: "gemini-3-pro",
    model: "gemini-3.1-pro-preview",
    provider: "google",
    otherProviders: [],
    editable: true,
  },
  {
    name: "ambiguous bare id",
    requested: "shared",
    model: "shared",
    provider: "openai",
    otherProviders: ["example"],
    editable: false,
  },
])(
  "handles owner-confirmed $name without guessing a provider",
  async ({ requested, model, provider, otherProviders, editable }) => {
    const profile = {
      thinkingLevel: "high",
      thinkingLevels: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
      contextWindow: "standard",
      contextWindows: [
        { id: "standard", label: "Standard", contextWindow: 100_000 },
        { id: "extended", label: "Extended", contextWindow: 200_000 },
      ],
    };
    const initial = sessionRow("main", {
      ...profile,
      model: "old",
      modelProvider: "example",
      updatedAt: 1,
    });
    const { sessions, request } = sessionRpcHarness({
      "sessions.list": () => createSessionResult([initial]),
      "sessions.subscribe": () => ({ subscribed: true }),
      "sessions.patch": () => ({
        ...patchReceipt(initial.key, {
          sessionId: initial.sessionId,
          updatedAt: 2,
          modelOverrideSource: "user",
        }),
        resolved: { ...profile, model, modelProvider: provider },
      }),
    });
    await sessions.refresh({ force: true });
    await sessions.patch(initial.key, { model: requested }, { deferListRefresh: true });
    expect(request).toHaveBeenCalledWith(
      "sessions.patch",
      expect.objectContaining({
        key: initial.key,
        model: requested,
      }),
    );
    expect(sessions.state.modelOverrides[initial.key]).toBe(requested);
    const selectedSession = sessions.state.result?.sessions[0];
    expect(selectedSession).toMatchObject({
      model,
      modelProvider: provider,
      thinkingLevel: "high",
    });
    const view = await controls({ sessionKey: initial.key });
    view.update({
      modelCatalog: [provider, ...otherProviders].map((entryProvider) => ({
        id: model,
        provider: entryProvider,
        name: "Confirmed model",
        supportsFastMode: true,
      })),
      modelOverrides: sessions.state.modelOverrides,
      selectedSession,
      thinkingSession: selectedSession,
      sessionsResult: sessions.state.result,
    });
    expect(view.effort.textContent).toContain("High");
    expect(view.effort.getAttribute("aria-disabled")).toBe(String(!editable));
    expect(view.slider.disabled).toBe(!editable);
    expect(
      view.container.querySelector<HTMLButtonElement>(".chat-controls__context-trigger")?.disabled,
    ).toBe(!editable);
    view.slider.value = "0";
    view.slider.dispatchEvent(new Event("change", { bubbles: true }));
    if (editable) {
      expect(view.onThinkingSelect).toHaveBeenCalledExactlyOnceWith("low", initial.key);
    } else {
      expect(view.onThinkingSelect).not.toHaveBeenCalled();
    }
  },
);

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
    expect(view.option.getAttribute("aria-selected")).toBe("true");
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
