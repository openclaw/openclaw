/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelAuthStatusProvider } from "../../api/types.ts";
import { i18n, t } from "../../i18n/index.ts";
import { choosePickerValue, openPicker, updatePickers } from "../../test-helpers/select-picker.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { resolveDefaultModelPresentation, type ModelProviderCard } from "./data.ts";
import { card, mount, openMoreSettings, props, settingsRow, text } from "./view.test-support.tsx";

function expand(container: Element, providerId = "openai"): Element {
  container
    .querySelector<HTMLButtonElement>(`[data-provider-id="${providerId}"] .provider-row__summary`)!
    .click();
  flush();
  return container;
}

function button(container: Element, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
    text(entry).includes(label),
  );
}

function selectedSegment(group: Element) {
  return group.querySelector<HTMLInputElement>(".settings-segmented__input:checked")?.value;
}

function selectSegment(group: Element, value: string) {
  group.querySelector<HTMLInputElement>(`.settings-segmented__input[value="${value}"]`)!.click();
}

describe("renderModelProviders", () => {
  it.each([false, true])(
    "keeps a listed provider in place when config arrives (saved: %s)",
    (saved) => {
      const listed = card({
        id: "lmstudio",
        displayName: "LM Studio",
        credentialProviderIds: ["lmstudio"],
        apiKey: undefined,
        modelCount: 0,
        availableModelCount: 0,
        catalogStatus: "unavailable",
      });
      const initial = props({
        cards: [listed],
        configuredModels: [],
        defaultModels: { primary: "", fallbacks: [], utilityModel: null },
        thinkingOverridden: false,
        fastModeOverridden: false,
        renderCatalog: () => document.createElement("section"),
        initialConfigPending: true,
      });
      const container = mount(initial);
      const providers = container.querySelector("#settings-model-providers");
      const catalog = providers?.previousElementSibling;
      expect(catalog?.localName).toBe("section");
      const settled = { ...listed, configKeys: saved ? [listed.id] : [] };
      mount({ ...initial, initialConfigPending: false, cards: [settled] }, container);
      expect(container.querySelector("#settings-model-providers")).toBe(providers);
      expect(providers?.previousElementSibling).toBe(catalog);

      mount(
        {
          ...initial,
          initialConfigPending: false,
          cards: [{ ...settled, catalogStatus: "ready", availableModelCount: 1, modelCount: 1 }],
        },
        container,
      );
      expect(providers?.nextElementSibling).toBe(catalog);
    },
  );

  it.each([true, false])(
    "orders discovery after the first catalog for a saved primary (listed: %s)",
    (listed) => {
      const catalog = document.createElement("section");
      const initial = props({
        cards: [],
        configuredModels: [],
        agentModelRef: "openai/gpt-5",
        defaultModels: { primary: "openai/gpt-5", fallbacks: [], utilityModel: null },
        renderCatalog: () => catalog,
        localDiscoveryAvailable: true,
        initialCatalogPending: true,
        catalogDiscovering: true,
      });
      const container = mount(initial);
      const defaults = container.querySelector("#settings-model-behavior");
      expect(defaults).not.toBeNull();
      expect(container.querySelector(".model-providers__loading")).not.toBeNull();

      const unavailable = card({
        apiKey: undefined,
        modelCount: 0,
        availableModelCount: 0,
        catalogStatus: "unavailable",
      });
      mount(
        {
          ...initial,
          cards: listed ? [unavailable] : [],
          initialCatalogPending: false,
          catalogDiscovering: !listed,
        },
        container,
      );
      expect(container.querySelector("#settings-model-behavior")).toBe(defaults);
      expect(catalog.isConnected).toBe(true);
      expect(catalog.previousElementSibling?.id).toBe(
        listed ? "settings-model-providers" : "settings-model-behavior",
      );
    },
  );

  it("keeps installed model choices visible and the empty catalog in place as providers arrive", () => {
    const catalog = document.createElement("button");
    const pull = document.createElement("input");
    const initial = props({
      cards: [],
      configuredModels: [{ provider: "acp-opencode", id: "cedar", name: "Cedar", available: true }],
      defaultModels: { primary: "", fallbacks: [], utilityModel: null },
      thinkingOverridden: false,
      fastModeOverridden: false,
      modelPull: pull,
      renderCatalog: () => catalog,
      localDiscoveryAvailable: true,
      initialConfigPending: true,
    });
    const container = mount(initial);
    const behavior = container.querySelector("#settings-model-behavior");
    expect(behavior).not.toBeNull();
    expect(container.querySelector(".model-providers__loading")).not.toBeNull();

    const loaded = { ...initial, initialConfigPending: false };
    mount(loaded, container);
    expect(container.querySelector(".model-providers__loading")).toBeNull();
    expect(container.querySelector("#settings-model-behavior")).toBe(behavior);
    expect(pull.nextElementSibling).toBe(catalog);
    catalog.focus();

    const pending = card({
      checkingModels: true,
      modelCount: 0,
      availableModelCount: 0,
      apiKey: undefined,
    });
    mount({ ...loaded, cards: [pending] }, container);
    expect(catalog.nextElementSibling?.id).toBe("settings-model-providers");
    expect(pull.nextElementSibling).toBe(catalog);
    expect(document.activeElement).toBe(catalog);
    pull.focus();
    mount({ ...loaded, cards: [card()] }, container);
    expect(pull.nextElementSibling).toBe(catalog);
    expect(catalog.nextElementSibling?.id).toBe("settings-model-providers");
    expect(document.activeElement).toBe(pull);
  });

  it("keeps the focused catalog search when a configured provider appears", () => {
    const initial = props({ cards: [], providerQuery: "openai" });
    const container = mount(initial);
    const search = container.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
    search.focus();
    search.value = "Anthropic";
    search.dispatchEvent(new Event("input", { bubbles: true }));

    mount({ ...initial, cards: [card()] }, container);

    const current = container.querySelector<HTMLInputElement>("[data-models-catalog-search]");
    expect(current?.value).toBe("Anthropic");
    expect(document.activeElement).toBe(current);
  });

  it("keeps the request summary separate from supplied error detail", () => {
    const container = mount(props({ error: "Synthetic provider refusal" }));
    const alert = container.querySelector('[role="alert"]')!;
    expect(text(alert)).toContain("Couldn’t load model settings. Refresh and try again.");
    expect(text(alert)).toContain("Synthetic provider refusal");
    expect(alert.querySelectorAll(".settings-row__desc")).toHaveLength(2);
  });
  it("keeps access details in open model options and out of selected settings triggers", async () => {
    const onPrimaryChange = vi.fn();
    const onUtilityChange = vi.fn();
    const onFallbackChange = vi.fn();
    const onUtilityFallbackChange = vi.fn();
    const model = (id: string) => ({
      id,
      provider: "openai",
      name: "A deliberately long model name",
      available: true,
    });
    const pinned = "openai/other@openai:team";
    const utilityModel = { primary: "openai/primary", fallbacks: [pinned] };
    const container = mount(
      props({
        configuredModels: [
          model("primary"),
          model("other"),
          { ...model("other"), selectionRef: pinned },
        ],
        authStatus: {
          ts: 1,
          providers: [
            {
              provider: "openai",
              displayName: "OpenAI",
              status: "ok",
              profiles: [{ profileId: "openai:team", type: "api_key", status: "static" }],
              apiKey: { source: "config" },
            },
          ],
        },
        defaultModels: { primary: "openai/primary", fallbacks: [pinned], utilityModel },
        onPrimaryChange,
        onUtilityChange,
        onFallbackChange,
        onUtilityFallbackChange,
      }),
    );
    await updatePickers(container);
    for (const [label, change] of [
      ["Model", onPrimaryChange],
      ["Utility model", onUtilityChange],
      ["Utility fallback model", onUtilityFallbackChange],
      ["Fallback model", onFallbackChange],
    ] as const) {
      const picker = settingsRow(container, label).querySelector<HTMLElement>(
        "openclaw-select-picker",
      )!;
      const trigger = picker.querySelector<HTMLButtonElement>(".picker-select__trigger")!;
      expect(text(trigger)).toBe("A deliberately long model name");
      expect(trigger.getAttribute("aria-label")).toBe(`${label}: A deliberately long model name`);
      expect(trigger.querySelector(".picker-select__description")).toBeNull();
      await openPicker(picker);
      const option = picker.querySelector(`[role="option"][data-value="${pinned}"]`)!;
      expect(text(option.querySelector(".picker-select__description"))).toBe("API");
      await choosePickerValue(picker, pinned);
      expect(change).toHaveBeenCalledExactlyOnceWith(pinned);
      expect(text(trigger)).not.toContain("API");
    }
  });

  it("does not offer one account's Ultrafast entitlement for another saved account pin", () => {
    const onFastModeChange = vi.fn();
    const configured = {
      primary: "openai/gpt-5@openai:account-b",
      fallbacks: [],
      utilityModel: null,
      thinkingLevel: "max",
      thinkingOverridden: true,
      fastMode: "ultrafast" as const,
      fastModeOverridden: true,
    };
    const forAccount = (serviceTiers: string[]) =>
      resolveDefaultModelPresentation(
        {
          hasSnapshot: true,
          retired: false,
          models: [
            {
              provider: "openai",
              id: "gpt-5",
              name: "GPT-5",
              available: true,
              supportsFastMode: true,
              serviceTiers,
              thinkingLevels: [{ id: "max", label: "Maximum" }],
            },
          ],
        },
        configured,
        null,
      );
    const accountA = forAccount(["priority", "ultrafast"]);
    const viewProps = props({
      ...configured,
      defaultModels: accountA.defaults,
      configuredModels: accountA.configuredModels,
      onFastModeChange,
    });
    const container = mount(viewProps);
    const speed = settingsRow(container, "Speed");
    expect(selectedSegment(speed)).toBe("ultrafast");
    expect(speed.querySelector<HTMLInputElement>('[value="ultrafast"]')?.disabled).toBe(true);
    expect(speed.querySelector('[value="on"]')).toBeNull();
    selectSegment(speed, "ultrafast");
    expect(onFastModeChange).not.toHaveBeenCalled();
    const accountB = forAccount([]);
    mount({ ...viewProps, configuredModels: accountB.configuredModels }, container);
    expect(selectedSegment(speed)).toBe("ultrafast");
    expect(speed.querySelector<HTMLInputElement>('[value="ultrafast"]')?.disabled).toBe(true);
    mount({ ...viewProps, fastMode: false }, container);
    expect(speed.querySelector('[value="ultrafast"]')).toBeNull();
    mount(
      { ...viewProps, defaultModels: { ...configured, primary: "openai/gpt-5" }, fastMode: false },
      container,
    );
    expect(speed.querySelector<HTMLInputElement>('[value="ultrafast"]')?.disabled).toBe(false);
    selectSegment(speed, "ultrafast");
    expect(onFastModeChange).toHaveBeenCalledExactlyOnceWith("ultrafast");
  });

  it("offers advertised thinking and Ultrafast without rewriting a saved preference on model changes", () => {
    const onThinkingChange = vi.fn();
    const onFastModeChange = vi.fn();
    const model = {
      id: "gpt-5",
      provider: "openai",
      name: "GPT-5",
      available: true,
      thinkingLevels: [
        { id: "max", label: "Max" },
        { id: "ultra", label: "Ultra" },
        { id: "adaptive", label: "Provider effort" },
      ],
      supportsFastMode: true,
      serviceTiers: ["priority", "ultrafast"],
    };
    const viewProps = props({
      configuredModels: [model],
      thinkingLevel: "max",
      fastMode: "ultrafast",
      onThinkingChange,
      onFastModeChange,
    });
    const container = mount(viewProps);
    const thinking = settingsRow(container, "Effort");
    const fast = settingsRow(container, "Speed");
    expect(selectedSegment(fast)).toBe("ultrafast");
    expect(text(thinking)).toContain("Ultra");
    selectSegment(thinking, "adaptive");
    expect(onThinkingChange).toHaveBeenCalledWith("adaptive");
    selectSegment(fast, "on");
    expect(onFastModeChange).toHaveBeenCalledWith(true);
    selectSegment(fast, "ultrafast");
    expect(onFastModeChange).toHaveBeenCalledTimes(1);
    mount(
      {
        ...viewProps,
        defaultModels: { primary: "openai/other", fallbacks: [], utilityModel: null },
        configuredModels: [
          model,
          { ...model, id: "other", thinkingLevels: [], supportsFastMode: false, serviceTiers: [] },
        ],
      },
      container,
    );
    expect(selectedSegment(thinking)).toBe("max");
    expect(selectedSegment(fast)).toBe("ultrafast");
    expect(thinking.querySelector<HTMLInputElement>('[value="max"]')?.disabled).toBe(true);
    expect(fast.querySelector<HTMLInputElement>('[value="ultrafast"]')?.disabled).toBe(true);
    expect(thinking.querySelector('[value="adaptive"]')).toBeNull();
    expect(fast.querySelector('[value="on"]')).toBeNull();
    expect(onThinkingChange).toHaveBeenCalledTimes(1);
    expect(onFastModeChange).toHaveBeenCalledTimes(1);
  });

  it("surfaces a provider-usage failure on the provider list", () => {
    const container = mount(props({ cards: [], providerUsageFailed: true }));
    expect(container.textContent).toContain("Couldn’t load provider usage. Refresh to try again.");
  });

  it.each([
    ["unavailable", "Models unavailable"],
    ["auth-rejected", "Can’t access the provider’s model list"],
  ] as const)("shows %s discovery on an unconnected provider", (catalogStatus, label) => {
    const container = mount(
      props({
        cards: [card({ apiKey: undefined, modelCount: 0, availableModelCount: 0, catalogStatus })],
        catalogDiscoveryError: null,
      }),
    );
    expect(text(container.querySelector('[data-provider-id="openai"]'))).toContain(label);
  });

  beforeEach(async () => {
    await i18n.setLocale("en");
  });

  it("keeps discovery failure recovery visible while another provider is pending", async () => {
    const container = mount(
      props({ catalogDiscovering: true, catalogDiscoveryError: "A provider failed discovery." }),
    );
    expect(container.querySelector('.model-providers__catalog-progress[role="status"]')).toBeNull();
    await waitForFast(() =>
      expect(
        container.querySelector('.model-providers__catalog-progress[role="alert"] span')
          ?.textContent,
      ).toBe("A provider failed discovery."),
    );
    const retry = container.querySelector<HTMLButtonElement>(
      '.model-providers__catalog-progress[role="alert"] button',
    );
    expect(retry).not.toBeNull();
    expect(retry?.disabled).toBe(false);
  });

  it("keeps listing failures quiet until something is set up", async () => {
    const failure = "Couldn’t load models from acp-opencode, openai. Try again.";
    const alert = (container: HTMLElement) =>
      container.querySelector('.model-providers__catalog-progress[role="alert"]');
    const unconnected = card({ apiKey: undefined, modelCount: 0, availableModelCount: 0 });
    const view = (cards: ModelProviderCard[], primary: string) =>
      mount(
        props({
          cards,
          configuredModels: [],
          thinkingOverridden: false,
          fastModeOverridden: false,
          defaultModels: { primary, fallbacks: [], utilityModel: null },
          catalogDiscoveryError: failure,
        }),
      );
    const fresh = view([unconnected], "");
    const configured = view([unconnected], "openai/gpt-5.5");
    const signedIn = view(
      [card({ profiles: [{ profileId: "a", type: "oauth", status: "ok" }] })],
      "",
    );
    await waitForFast(() => expect(alert(configured)?.textContent).toContain(failure));
    await waitForFast(() => expect(alert(signedIn)?.textContent).toContain(failure));
    expect(alert(fresh)).toBeNull();
  });

  it("shows inherited model policy, restores overrides, and preserves advanced thinking", () => {
    const onThinkingReset = vi.fn();
    const onFastModeReset = vi.fn();
    const container = mount(
      props({
        thinkingLevel: "adaptive",
        fastMode: true,
        onThinkingReset,
        onFastModeReset,
      }),
    );
    const behavior = container.querySelector("#settings-model-behavior")!;
    const thinkingRow = settingsRow(behavior, "Effort");
    const fastRow = settingsRow(behavior, "Speed");

    expect(selectedSegment(thinkingRow)).toBe("adaptive");
    expect(text(thinkingRow)).toContain("Adaptive");
    expect(text(thinkingRow)).not.toContain("Default: Model policy");
    expect(text(fastRow)).not.toContain("Default: Model policy");
    const thinkingHelp = thinkingRow.querySelector('openclaw-tooltip [slot="content"]');
    const fastModeHelp = fastRow.querySelector('openclaw-tooltip [slot="content"]');
    expect(thinkingHelp?.textContent).toContain("model’s own effort setting");
    expect(fastModeHelp?.textContent).toContain("Unlike Auto");
    expect(thinkingRow.querySelector(".settings-segmented__btn button")).toBeNull();
    expect(fastRow.querySelector(".settings-segmented__btn button")).toBeNull();
    expect(
      thinkingRow
        .querySelector('.settings-segmented__input[value=""]')
        ?.parentElement?.hasAttribute("title"),
    ).toBe(false);
    expect(
      fastRow
        .querySelector('.settings-segmented__input[value=""]')
        ?.parentElement?.hasAttribute("title"),
    ).toBe(false);

    selectSegment(thinkingRow, "");
    selectSegment(fastRow, "");
    expect(onThinkingReset).toHaveBeenCalledOnce();
    expect(onFastModeReset).toHaveBeenCalledOnce();

    mount(
      props({
        thinkingLevel: undefined,
        thinkingOverridden: false,
        fastMode: undefined,
        fastModeOverridden: false,
      }),
      container,
    );
    const inheritedBehavior = container.querySelector("#settings-model-behavior")!;
    const inheritedThinking = settingsRow(inheritedBehavior, "Effort");
    const inheritedFast = settingsRow(inheritedBehavior, "Speed");
    expect(selectedSegment(inheritedThinking)).toBe("");
    expect(selectedSegment(inheritedFast)).toBe("");
    expect(
      inheritedThinking.querySelector<HTMLInputElement>('.settings-segmented__input[value=""]')!
        .checked,
    ).toBe(true);
    expect(
      inheritedFast.querySelector<HTMLInputElement>('.settings-segmented__input[value=""]')!
        .checked,
    ).toBe(true);
    expect(text(inheritedThinking)).not.toContain("Using default: Model policy");
    expect(text(inheritedFast)).not.toContain("Using default: Model policy");
    expect(
      inheritedBehavior.querySelectorAll('button[aria-label="Reset to default"]'),
    ).toHaveLength(0);
  });

  it("keeps decision model help behind the standard info button", () => {
    const container = mount(props());
    openMoreSettings(container);
    const row = settingsRow(container, "Decision model");
    const help = row.querySelector('button[aria-label="About the decision model"]');
    expect(help).not.toBeNull();
    expect(row.querySelector(".settings-row__desc")).toBeNull();
    expect(text(row.querySelector('openclaw-tooltip [slot="content"]'))).toBe(
      "Handles structured choices and scores. Select a decision model to enable it; chat models are not used as fallback.",
    );
  });

  it("keeps invalid explicit model behavior values resettable", () => {
    const onThinkingReset = vi.fn();
    const onFastModeReset = vi.fn();
    const container = mount(
      props({
        thinkingLevel: undefined,
        thinkingOverridden: true,
        fastMode: undefined,
        fastModeOverridden: true,
        onThinkingReset,
        onFastModeReset,
      }),
    );
    const behavior = container.querySelector("#settings-model-behavior")!;
    const thinking = settingsRow(behavior, "Effort");
    const fast = settingsRow(behavior, "Speed");

    selectSegment(thinking, "");
    selectSegment(fast, "");
    expect(onThinkingReset).toHaveBeenCalledOnce();
    expect(onFastModeReset).toHaveBeenCalledOnce();
  });

  it("restores controlled model behavior when a reset is rejected", () => {
    const viewProps = props({
      thinkingLevel: "high",
      fastMode: true,
    });
    const container = mount(viewProps);
    const behavior = container.querySelector("#settings-model-behavior")!;
    const thinking = settingsRow(behavior, "Effort");
    const fastMode = settingsRow(behavior, "Speed");

    selectSegment(thinking, "");
    selectSegment(fastMode, "");
    mount(viewProps, container);

    expect(selectedSegment(thinking)).toBe("high");
    expect(selectedSegment(fastMode)).toBe("on");
    expect(
      thinking.querySelector<HTMLInputElement>('.settings-segmented__input[value="high"]')!.checked,
    ).toBe(true);
    expect(
      fastMode.querySelector<HTMLInputElement>('.settings-segmented__input[value="on"]')!.checked,
    ).toBe(true);
  });

  it("locks provider and default-model mutations while shared config work is pending", async () => {
    const onPrimaryChange = vi.fn();
    const container = mount(
      props({
        configBusy: true,
        onPrimaryChange,
        defaultModels: {
          primary: "openai/gpt-5",
          fallbacks: ["anthropic/claude"],
          utilityModel: null,
        },
        configuredModels: [
          { id: "openai/gpt-5", provider: "openai", name: "GPT-5", available: true },
          { id: "anthropic/claude", provider: "anthropic", name: "Claude", available: true },
        ],
        cards: [
          card({
            configApiKeys: [{ key: "openai", reference: false }],
            apiKey: { source: "config" },
            profiles: [
              { profileId: "openai:one", type: "oauth", status: "ok", logoutSupported: true },
            ],
            logoutTargets: [{ provider: "openai", profileIds: ["openai:one"] }],
          }),
        ],
        keyEditorProvider: "openai",
        keyDraft: "replacement",
        addProviderOpen: true,
        addProviderId: "anthropic",
        addProviderKey: "new-provider-key",
      }),
    );

    const defaults = container.querySelector(".model-providers__defaults");
    await updatePickers(container);
    const primary = settingsRow(defaults!, "Model").querySelector<HTMLButtonElement>("button")!;
    expect(primary.disabled).toBe(false);
    await choosePickerValue(primary, "anthropic/claude");
    expect(onPrimaryChange).not.toHaveBeenCalled();
    expect(
      [...settingsRow(defaults!, "Model").querySelectorAll('[role="option"]')].every(
        (option) => option.getAttribute("aria-disabled") === "true",
      ),
    ).toBe(true);
    expect(
      [
        ...(defaults?.querySelectorAll<HTMLButtonElement>(
          ".model-providers__fallback-row button",
        ) ?? []),
      ].every((control) => control.disabled),
    ).toBe(true);
    expect(button(defaults!, "Save")).toBeUndefined();

    const provider = container.querySelector('[data-provider-id="openai"]');
    expect(
      provider?.querySelector<HTMLInputElement>(".model-providers__inline-form input")?.disabled,
    ).toBe(true);
    expect(button(provider!, "Replace")).toBeUndefined();
    expect(button(provider!, "Remove saved access")?.disabled).toBe(true);
    expect(
      provider?.querySelector<HTMLButtonElement>(".model-providers__profile-logout")?.disabled,
    ).toBe(true);

    const addForm = container.querySelector("[data-models-key-dialog]");
    expect(
      [
        ...(addForm?.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
          "select, input, button:not(.oc-dialog__close)",
        ) ?? []),
      ].map((control) => control.disabled),
    ).toEqual([true, false, true]);
  });

  it("locks an already-open provider form after mutation access is revoked", async () => {
    const onAddProvider = vi.fn();
    const onAddProviderToggle = vi.fn();
    const container = mount(
      props({
        addProviderOpen: true,
        addProviderId: "anthropic",
        addProviderKey: "new-provider-key",
        canMutate: false,
        mutationBlockedReason: "Operator admin access required",
        defaultsMutationBlockedReason: "Operator admin access required",
        messages: {
          defaults: {
            kind: "error",
            text: "Configuration changes require operator.admin access.",
          },
        },
        onAddProvider,
        onAddProviderToggle,
      }),
    );
    const addForm = container.querySelector("[data-models-key-dialog]");
    const controls = [
      ...(addForm?.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
        "select, input, button:not(.oc-dialog__close)",
      ) ?? []),
    ];

    expect(controls.map((control) => control.disabled)).toEqual([true, false, true]);
    const defaults = container.querySelector(".model-providers__defaults");
    await updatePickers(container);
    const primary = settingsRow(defaults!, "Model").querySelector<HTMLButtonElement>("button")!;
    expect(primary.disabled).toBe(false);
    await openPicker(primary);
    expect(
      [...settingsRow(defaults!, "Model").querySelectorAll('[role="option"]')].every(
        (option) => option.getAttribute("aria-disabled") === "true",
      ),
    ).toBe(true);
    expect(text(defaults)).not.toContain("operator.admin access");
    button(addForm!, "Save provider")?.click();
    expect(onAddProvider).not.toHaveBeenCalled();

    const cancel = button(addForm!, "Cancel");
    expect(cancel?.disabled).toBe(false);
    cancel?.click();
    expect(onAddProviderToggle).toHaveBeenCalledOnce();
  });

  it("shows where an added key goes before a provider has any accounts", () => {
    const view = props({ addProviderOpen: true, addProviderId: "anthropic" });
    const authStatus = { ts: 1, providers: [], sharedApiKeyProviders: ["openai"] };
    const container = mount({ ...view, authStatus });
    const description = () =>
      text(container.querySelector("[data-models-key-dialog] .oc-dialog__description"));
    expect(description()).toBe("Only for Writer");
    mount({ ...view, authStatus, addProviderId: "openai" }, container);
    expect(description()).toBe("Shared with all agents");
  });

  it("freezes provider and credential fields while adding a provider", () => {
    const container = mount(
      props({
        addProviderOpen: true,
        addProviderId: "anthropic",
        addProviderKey: "new-provider-key",
        busy: { add: true },
      }),
    );
    const addForm = container.querySelector("[data-models-key-dialog]");

    expect(
      [
        ...(addForm?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("select, input") ?? []),
      ].map((control) => control.disabled),
    ).toEqual([true]);
  });

  it("keeps committed default-model success visible beside its refresh warning", () => {
    const container = mount(
      props({
        messages: {
          defaults: {
            kind: "success",
            text: "Default models saved.",
            warning: "Config refresh failed after the model defaults were committed.",
          },
        },
      }),
    );
    const defaults = container.querySelector(".model-providers__defaults");
    const messages = [...(defaults?.querySelectorAll('.callout[role="status"]') ?? [])];

    expect(messages.map((message) => text(message))).toEqual([
      "Default models saved.",
      "Config refresh failed after the model defaults were committed.",
    ]);
    expect(messages[0]?.classList.contains("success")).toBe(true);
    expect(messages[1]?.classList.contains("warn")).toBe(true);
  });

  it("keeps model behavior available while provider data loads", () => {
    const container = mount(props({ loading: true, thinkingLevel: "high", fastMode: true }));
    const behavior = container.querySelector("#settings-model-behavior");

    expect(behavior).not.toBeNull();
    expect(selectedSegment(settingsRow(behavior!, "Effort"))).toBe("high");
    expect(selectedSegment(settingsRow(behavior!, "Speed"))).toBe("on");
    expect(text(container)).not.toContain("Configure a provider before selecting default models.");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-id="openai"]')).toBeNull();
  });

  it("renders credential provenance and per-credential request timing without aggregate timing", () => {
    const container = mount(
      props({
        probeResults: {
          openai: {
            provider: "openai",
            status: "ok",
            latencyMs: 9_145,
            results: [
              {
                profileId: "openai:default",
                label: "Default profile",
                status: "ok",
                latencyMs: 145,
              },
              {
                profileId: "openai:secondary",
                label: "Secondary profile",
                status: "ok",
                latencyMs: 320,
              },
            ],
          },
        },
      }),
    );
    const provider = container.querySelector('[data-provider-id="openai"]');
    expect(text(container)).toContain("Accounts for Writer");
    expect(text(provider)).toContain("From environment (OPENAI_API_KEY)");
    expect(text(provider?.querySelector(".model-providers__probe-summary") ?? null)).toBe(
      "Access verified",
    );
    expect(
      [...(provider?.querySelectorAll(".model-providers__probe-target") ?? [])].map((target) =>
        [...target.querySelectorAll("span")].map(text),
      ),
    ).toEqual([
      ["Default profile", "Access verified · Request round-trip: 145 ms"],
      ["Secondary profile", "Access verified · Request round-trip: 320 ms"],
    ]);
    expect(text(provider)).not.toContain("9145");
  });

  it("leads a new user with the provider catalog and holds defaults until a model exists", () => {
    const onCatalogConnect = vi.fn();
    const openai = {
      id: "openai",
      label: "OpenAI",
      choices: [],
      authProviders: ["openai"],
      apiKeyProviders: ["openai"],
    };
    const container = mount(
      props({
        cards: [],
        configuredModels: [],
        defaultModels: { primary: "", fallbacks: [], utilityModel: null },
        thinkingOverridden: false,
        fastModeOverridden: false,
        catalogProviders: [openai],
        onCatalogConnect,
      }),
    );
    const catalog = container.querySelector("[data-models-catalog]");
    expect(text(catalog)).toContain(t("modelProviders.catalog.firstTitle"));
    expect(container.querySelector(".model-providers__defaults")).toBeNull();
    const connect = button(catalog!, "Connect");
    connect?.click();
    expect(onCatalogConnect).toHaveBeenCalledWith("openai", connect);
    // Connected: the catalog moves below as "Add a provider" and marks the provider in use.
    const onManageProvider = vi.fn();
    mount(props({ catalogProviders: [openai], onManageProvider, onCatalogConnect }), container);
    expect(container.querySelector(".model-providers__defaults")).not.toBeNull();
    const later = container.querySelector("[data-models-catalog]");
    expect(text(later)).toContain(t("modelProviders.catalog.title"));
    const openaiRow = later?.querySelector('[data-models-catalog-provider="openai"] p');
    expect(text(openaiRow ?? null)).toContain("Connected");
    button(later!, "Connect")?.click();
    expect(onCatalogConnect).toHaveBeenCalledTimes(2);
    expect(onManageProvider).not.toHaveBeenCalled();

    const other = { profileId: "openai:other", type: "api_key", status: "static" } as const;
    const showAccounts = (kind: "missing" | "api-key", status: "missing" | "static") => {
      const provider = card({
        auth: { kind },
        profiles: [other, { ...other, profileId: "openai:key", status }],
        catalogStatus: "auth-rejected",
      });
      mount(props({ catalogProviders: [openai], cards: [provider] }), container);
    };
    const summary = () =>
      text(container.querySelector('[data-models-catalog-provider="openai"] p'));
    showAccounts("missing", "missing");
    expect(summary()).not.toContain("Connected");
    expect(text(container.querySelector('[data-provider-id="openai"]'))).toContain("Test access");
    showAccounts("api-key", "missing");
    expect(summary()).toContain("Connected");
    showAccounts("missing", "static");
    expect(summary()).toContain("Connected");
  });

  it.each([true])(
    "does not present catalog-rejected credentials as signed in (configured key: %s)",
    (hasConfigApiKey) => {
      const container = mount(
        props({
          cards: [
            card({
              auth: { kind: "ok" },
              profiles: [{ profileId: "openai:chatgpt", type: "oauth", status: "ok" }],
              configApiKeys: hasConfigApiKey ? [{ key: "openai", reference: false }] : [],
              catalogStatus: "auth-rejected",
              modelCount: 0,
              availableModelCount: 0,
            }),
          ],
          configuredModels: [],
          defaultModels: { primary: "", fallbacks: [], utilityModel: null },
        }),
      );

      const provider = container.querySelector('[data-provider-id="openai"]');
      expect(text(provider)).toContain("Can’t access the provider’s model list");
      expect(text(provider)).not.toContain("Signed in");
      expect(text(container.querySelector(".model-providers__profile-status"))).toBe("");
    },
  );

  it("collapses settled rows and opens a rejected credential until the user closes it", () => {
    const container = mount(
      props({
        cards: [card(), card({ id: "anthropic", catalogStatus: "auth-rejected" })],
      }),
    );
    const summary = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-provider-id="${id}"] .provider-row__summary`,
      )!;
    const detail = (id: string) =>
      container.querySelector(`[data-provider-id="${id}"] .provider-row__detail`);
    expect(summary("openai").getAttribute("aria-expanded")).toBe("false");
    expect(detail("openai")).toBeNull();
    expect(summary("anthropic").getAttribute("aria-expanded")).toBe("true");
    expect(detail("anthropic")).not.toBeNull();

    expand(container, "openai");
    expect(summary("openai").getAttribute("aria-expanded")).toBe("true");
    expect(detail("openai")?.id).toBe(summary("openai").getAttribute("aria-controls"));
    summary("anthropic").click();
    flush();
    expect(detail("anthropic")).toBeNull();
    expect(text(summary("anthropic"))).toContain("Can’t access the provider’s model list");
  });

  it("does not invent config key provenance when auth status is unavailable", () => {
    const container = mount(
      props({
        cards: [card({ apiKey: undefined, configApiKeys: [{ key: "openai", reference: false }] })],
      }),
    );

    const provider = expand(container).querySelector('[data-provider-id="openai"]');
    expect(text(provider)).not.toContain("API key set in config");
    expect(text(provider)).toContain("Account access managed outside OpenClaw");
  });

  it("renders mixed credential probes as connected with warnings", () => {
    const container = mount(
      props({
        probeResults: {
          openai: {
            provider: "openai",
            status: "ok",
            latencyMs: 145,
            results: [
              {
                label: "Configured credential · openai/gpt-5.6-sol",
                status: "unknown",
                error:
                  "The configured credential could not be resolved. Update or remove it, then retry.",
              },
              {
                profileId: "openai:default",
                label: "Profile Default · openai/gpt-5.6-sol",
                status: "ok",
                latencyMs: 145,
              },
            ],
          },
        },
      }),
    );

    const probe = container.querySelector(".model-providers__probe");
    expect(probe?.querySelector(".settings-status--warn")).not.toBeNull();
    expect(text(probe)).toContain("Access verified with warnings");
    expect(text(probe)).toContain("Configured credential · openai/gpt-5.6-sol");
    expect(text(probe)).toContain("Profile Default · openai/gpt-5.6-sol");
    expect(text(probe)).toContain("Update or remove it, then retry");
    const targets = probe?.querySelectorAll(".model-providers__probe-target");
    expect(text(targets?.[0] ?? null)).not.toContain("Request round-trip");
    expect(text(targets?.[1] ?? null)).toContain("Request round-trip: 145 ms");
  });

  it("presents no-model probe results as a setup state, not a connection failure", () => {
    const container = mount(
      props({
        cards: [
          card({
            auth: { kind: "ok" },
            profiles: [{ profileId: "openai:chatgpt", type: "oauth", status: "ok" }],
            modelCount: 0,
            availableModelCount: 0,
          }),
        ],
        configuredModels: [],
        probeResults: {
          openai: {
            provider: "openai",
            status: "no_model",
            error: "No model is available for this provider.",
            results: [
              {
                profileId: "openai:chatgpt",
                label: "ChatGPT",
                status: "no_model",
              },
            ],
          },
        },
      }),
    );

    const provider = container.querySelector('[data-provider-id="openai"]');
    expect(text(provider)).toContain("No models available");
    expect(text(provider)).not.toContain("Access failed");
  });

  it.each([null])(
    "renders alias defaults and distinct automatic or disabled utility states (%s)",
    async (automaticUtilityModel) => {
      const aliasEntry = {
        id: "claude-opus",
        provider: "anthropic",
        name: "Claude Opus",
        available: true,
        selectionRef: "opus",
      };
      const automatic = mount(
        props({
          configuredModels: [aliasEntry],
          defaultModels: { primary: "opus", fallbacks: [], utilityModel: null },
          automaticUtilityModel,
        }),
      );
      openMoreSettings(automatic);
      await updatePickers(automatic);
      await openPicker(automatic.querySelector("openclaw-select-picker")!);
      expect(
        automatic
          .querySelector('[role="option"][data-value="opus"]')
          ?.getAttribute("aria-selected") === "true",
      ).toBe(true);
      const utilityPicker = automatic
        .querySelector("#model-providers-utility-model")!
        .closest<HTMLElement>("openclaw-select-picker")!;
      await openPicker(utilityPicker);
      const automaticOption = utilityPicker.querySelector('[role="option"][aria-selected="true"]');
      expect(text(automaticOption?.querySelector(".picker-select__label") ?? null)).toBe("Auto");
      expect(text(automaticOption?.querySelector(".picker-select__description") ?? null)).toBe(
        automaticUtilityModel === null ? "No recommended small model" : "",
      );

      const disabled = mount(
        props({
          configuredModels: [aliasEntry],
          defaultModels: { primary: "opus", fallbacks: [], utilityModel: "" },
        }),
      );
      await updatePickers(disabled);
      const disabledPicker = disabled
        .querySelector("#model-providers-utility-model")!
        .closest<HTMLElement>("openclaw-select-picker")!;
      await openPicker(disabledPicker);
      expect(text(disabledPicker.querySelector('[role="option"][aria-selected="true"]'))).toBe(
        "Disabled",
      );
    },
  );

  async function utilityOption(container: HTMLElement, value: string) {
    const picker = container
      .querySelector("#model-providers-utility-model")!
      .closest<HTMLElement>("openclaw-select-picker")!;
    await openPicker(picker);
    const option = picker.querySelector(`[role="option"][data-value="${value}"]`);
    return {
      label: text(option?.querySelector(".picker-select__label") ?? null),
      detail: text(option?.querySelector(".picker-select__description") ?? null),
    };
  }
  const utilityModels = [
    { id: "claude-opus", provider: "anthropic", name: "Claude Opus", available: true },
    { id: "claude-haiku-4-5", provider: "anthropic", name: "Claude Haiku 4.5", available: true },
  ];

  it("shows the route on an explicitly chosen utility model, not on Auto", async () => {
    const container = mount(
      props({
        configuredModels: utilityModels,
        defaultModels: {
          primary: "anthropic/claude-opus",
          fallbacks: [],
          utilityModel: "anthropic/claude-haiku-4-5",
        },
        automaticUtilityModel: "anthropic/claude-haiku-4-5",
        utilityRuntime: { id: "claude-cli", kind: "cli", label: "Claude CLI" },
      }),
    );
    await updatePickers(container);
    const chosen = await utilityOption(container, "anthropic/claude-haiku-4-5");
    expect(chosen.label).toBe("Claude Haiku 4.5");
    expect(chosen.detail).toContain("Claude CLI · native");
    expect((await utilityOption(container, "__openclaw_automatic_utility__")).detail).not.toContain(
      "Claude CLI",
    );
  });

  it("disables probing when the gateway does not advertise the method", () => {
    const onProbe = vi.fn();
    const container = expand(mount(props({ probeAvailable: false, onProbe })));
    const testButton = button(container, "Test access");
    expect(testButton?.disabled).toBe(true);
    expect(testButton?.title).toContain("Update OpenClaw to test provider access.");
    testButton?.click();
    expect(onProbe).not.toHaveBeenCalled();
  });

  it("uses every credential owner id for connection probes", () => {
    const onProbe = vi.fn();
    const container = mount(
      props({
        cards: [card({ credentialProviderIds: ["anthropic", "claude-cli"] })],
        onProbe,
      }),
    );
    button(expand(container), "Test access")!.click();
    expect(onProbe).toHaveBeenCalledWith("openai", "OpenAI", ["anthropic", "claude-cli"]);
  });

  it("keeps the key editor focused while typing and uses the original config key for mutations", () => {
    const onSaveKey = vi.fn();
    const owner: ModelAuthStatusProvider = {
      provider: "openai",
      displayName: "OpenAI",
      status: "static",
      apiKey: { source: "config" },
      profiles: [
        { profileId: "openai:manual", type: "api_key", status: "static", displayName: "Studio" },
      ],
    };
    let viewProps = props({
      authStatus: { ts: 1, providers: [owner] },
      cards: [
        card({
          configKey: "OpenAI",
          apiKey: owner.apiKey,
          profiles: owner.profiles,
          configApiKeys: [{ key: "OpenAI", reference: false }],
        }),
      ],
      keyEditorProvider: "openai",
      keyDraft: "replacement",
      onSaveKey,
      onKeyDraftChange: (value) => {
        viewProps = {
          ...viewProps,
          keyDraft: value,
          cards: viewProps.cards.map((entry) => ({ ...entry })),
        };
        mount(viewProps, container);
      },
    });
    const container = mount(viewProps);
    const provider = container.querySelector('[data-provider-id="openai"]');
    expect(provider).not.toBeNull();
    const input = provider!.querySelector<HTMLInputElement>(".model-providers__inline-form input")!;
    const choose = (label: string) => {
      const select = provider!.querySelector<HTMLSelectElement>(
        ".model-providers__inline-form select",
      )!;
      select.value = [...select.options].find((option) => option.text === label)!.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      flush();
    };
    expect(text(provider!.querySelector(".model-providers__inline-form select"))).toContain(
      "Provider settings and Studio",
    );
    choose("Studio");
    input.focus();
    for (const value of ["replacement-1", "replacement-12"]) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(container.querySelector(".model-providers__inline-form input")).toBe(input);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(value);
    }
    mount(
      { ...viewProps, authStatus: { ts: 2, providers: [{ ...owner, profiles: [] }] } },
      container,
    );
    expect(button(provider!, "Save")?.disabled).toBe(true);
    choose("API key set in config");
    button(provider!, "Save")?.click();
    expect(onSaveKey).toHaveBeenCalledWith("openai", "OpenAI", undefined);
  });

  it("removes every saved account and the config API key in one confirmed request", () => {
    const onRequestLogout = vi.fn();
    const container = mount(
      props({
        cards: [
          card({
            configKey: "OpenAI",
            apiKey: { source: "config" },
            configApiKeys: [{ key: "OpenAI", reference: false }],
            logoutTargets: [{ provider: "openai-codex", profileIds: ["openai-codex:work"] }],
          }),
        ],
        configuredModels: [
          { id: "gpt-main", provider: "openai", name: "GPT Main", selectionRef: "main" },
        ],
        defaultModels: {
          primary: "main",
          fallbacks: ["anthropic/claude", "openai/gpt-backup"],
          utilityModel: null,
        },
        onRequestLogout,
      }),
    );
    button(expand(container), "Remove saved access")!.click();
    expect(onRequestLogout).toHaveBeenCalledWith(
      expect.objectContaining({
        cardId: "openai",
        defaultModels: "GPT Main, openai/gpt-backup",
        removeTargets: [
          { provider: "openai-codex" },
          { provider: "OpenAI", credentialType: "api_key" },
        ],
      }),
    );
  });

  it("shows the current key-operation failure over an older card success", () => {
    const container = mount(
      props({
        messages: {
          openai: { kind: "success", text: "Older success" },
          "key:openai": { kind: "error", text: "Current failure" },
        },
      }),
    );
    expect(text(container.querySelector('[data-provider-id="openai"] .callout'))).toBe(
      "Current failure",
    );
  });

  it("disables API-key mutations for explicit non-API-key auth modes", () => {
    const container = mount(
      props({
        cards: [card({ configAuthMode: "oauth" })],
      }),
    );
    const setKey = button(expand(container), "Replace");
    expect(setKey?.disabled).toBe(true);
    expect(setKey?.title).toBe("This provider isn’t set up to use an API key.");
  });
});

it("filters provider access without hiding global defaults and exposes an empty result", () => {
  const viewProps = props({
    cards: [
      card(),
      card({ id: "anthropic", displayName: "A\u0308", credentialProviderIds: ["anthropic"] }),
    ],
    providerQuery: " Ä ",
  });
  const container = mount(viewProps);
  expect(container.querySelectorAll("[data-provider-id]")).toHaveLength(1);
  expect(container.querySelector('[data-provider-id="anthropic"]')).not.toBeNull();
  expect(container.querySelector("#settings-model-behavior")).not.toBeNull();
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  document.body.append(container);
  search.focus();
  search.value = "missing";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(container.querySelector('input[type="search"]')).toBe(search);
  expect(document.activeElement).toBe(search);
  expect(text(container)).toContain("No providers match your search.");
  expect(container.querySelectorAll("[data-provider-id]")).toHaveLength(0);
  expect(container.querySelector("#settings-model-behavior")).not.toBeNull();
});
