/* @vitest-environment jsdom */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { findMenuShortcut } from "../../../components/menu-shortcuts.ts";
import { installModelPickerLayout } from "../../../test-helpers/model-picker-layout.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  modelControlSelector,
  modelOption as option,
  modelPickerProps as pickerProps,
  mountModelPicker as mountPicker,
  waitForModelMenu as waitForMenu,
} from "./chat-model-picker.test-support.tsx";

// Cold code loading is covered in Chromium; these cases exercise the loaded panel.
beforeAll(async () => {
  await import("./chat-model-picker-panel.tsx");
});

beforeEach(installModelPickerLayout);
afterEach(() => vi.restoreAllMocks());

function control(root: ParentNode, name: string, value?: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(modelControlSelector(name, value));
}

function searchFor(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}

function keydown(input: HTMLInputElement, key: string) {
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  flush();
}

function accountSection(
  onSelect = vi.fn(),
  open = false,
  selectionKind: "automatic" | "personal" = "automatic",
) {
  return {
    prefetch: undefined,
    onClose() {},
    viewProps: (startIndex: number) => ({
      selectionKind,
      disabled: false,
      selectedIdentity: "Current account",
      options: [{ value: "current", label: "Needle account" }],
      currentValue: "current",
      open,
      error: null,
      loading: null,
      onNextPage: undefined,
      startIndex,
      onToggle() {},
      onSelect,
    }),
  };
}

it.each(
  [3, 9, 10].flatMap((count) => [false, true].map((recommended) => ({ count, recommended }))),
)(
  "shows short provider lists without disclosure (count=$count, recommended=$recommended)",
  async ({ count, recommended }) => {
    const { container } = mountPicker({
      open: true,
      selectedModelValue: "fixture/model-0",
      modelOptions: [
        ...Array.from({ length: count }, (_, index) =>
          option("fixture", "model-" + index, { recommended: recommended && index === 0 }),
        ),
        ...Array.from({ length: 20 }, (_, index) => option("other", "model-" + index)),
      ],
    });
    await waitForMenu(container);
    expect(Boolean(control(container, "more-toggle"))).toBe(count >= 10);
    if (count < 10) {
      expect(container.querySelectorAll("[data-chat-model-option]")).toHaveLength(count);
    }
  },
);

it("forgets disclosure for removed providers", async () => {
  const params = pickerProps({
    open: true,
    modelOptions: [
      option("selected", "current"),
      option("other", "lead", { recommended: true }),
      ...Array.from({ length: 8 }, (_, index) =>
        option("other", "recommended-" + index, { recommended: true }),
      ),
      option("other", "rest"),
    ],
    selectedModelValue: "selected/current",
  });
  const { container, update } = mountPicker(params);
  await waitForMenu(container);
  const group = () =>
    container.querySelector<HTMLElement>('[data-chat-model-provider-group="other"]')!;
  const toggle = () => control(container, "provider-toggle", "other")!;
  const rest = () => control(group(), "option", "other/rest")!;
  toggle().click();
  flush();
  control(group(), "more-toggle")!.click();
  flush();
  expect(rest().hidden).toBe(false);

  update({
    ...params,
    modelOptions: params.modelOptions.filter((entry) => entry.provider !== "other"),
  });
  expect(group()).toBeNull();
  update(params);
  expect(toggle().getAttribute("aria-selected")).toBe("false");
  toggle().click();
  flush();
  expect(rest()).toBeNull();
  expect(control(group(), "more-toggle")!.hidden).toBe(false);
});

it.each([
  {
    hasDefault: false,
    inherited: false,
    leading: ["fixture/model-299", "fixture/model-0", "fixture/model-1"],
    selectedIndex: 0,
  },
  {
    hasDefault: true,
    inherited: false,
    leading: ["fixture/model-0", "fixture/model-299", "fixture/model-1"],
    selectedIndex: 1,
  },
  {
    hasDefault: true,
    inherited: true,
    leading: ["fixture/model-0", "fixture/model-1", "fixture/model-2"],
    selectedIndex: 0,
  },
])(
  "keeps the selection in a bounded catalog (default=$hasDefault, inherited=$inherited)",
  async ({ hasDefault, inherited, leading, selectedIndex }) => {
    const { container } = mountPicker({
      open: true,
      modelOptions: Array.from({ length: 300 }, (_, index) =>
        option("fixture", `model-${index}`, {
          commitValue: hasDefault && index === 0 ? "" : `fixture/model-${index}`,
          label: `Model ${index}`,
          isDefault: hasDefault && index === 0,
        }),
      ),
      selectedModelValue: inherited ? "" : "fixture/model-299",
      sessionModelPinned: !inherited,
      triggerModelLabel: "Model 299",
    });
    await waitForMenu(container);
    const visibleRows = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-chat-model-option]"));
    const rows = visibleRows();
    expect(rows).toHaveLength(9);
    expect(rows.slice(0, 3).map((row) => row.dataset.chatModelOption)).toEqual(leading);
    expect(rows[selectedIndex]?.getAttribute("aria-selected")).toBe("true");
  },
);

it.each([false, true])(
  "drops the All models row once expanded so the rest continue the group (rest disabled=%s)",
  async (restDisabled) => {
    const { container } = mountPicker({
      modelOptions: [
        option("fixture", "lead", { recommended: true }),
        ...Array.from({ length: 8 }, (_, index) =>
          option("fixture", "recommended-" + index, { recommended: true }),
        ),
        option("fixture", "rest", { disabled: restDisabled }),
        option("other", "model"),
      ],
      selectedModelValue: "fixture/lead",
      triggerModelLabel: "lead",
      open: true,
    });
    await waitForMenu(container);
    const more = control(container, "more-toggle")!;
    const rest = () => control(container, "option", "fixture/rest");
    const group = control(container, "provider-toggle")!;
    expect(more.hidden).toBe(false);
    expect(rest()).toBeNull();

    more.focus();
    more.click();
    flush();
    expect(more.isConnected).toBe(false);
    expect(rest()?.hidden).toBe(false);
    // Keyboard focus lands on the first selectable revealed model, else back on search.
    expect(document.activeElement).toBe(restDisabled ? control(container, "search") : rest());

    control(container, "provider-toggle", "other")!.click();
    flush();
    group.click();
    flush();
    expect(more.isConnected).toBe(false);
    expect(rest()?.hidden).toBe(false);
  },
);

it("keeps Anthropic runtime choices under one provider tab", async () => {
  const { container } = mountPicker({
    open: true,
    modelOptions: [
      option("anthropic", "claude-opus-4-8", { agentRuntimeId: "claude-cli" }),
      option("claude-cli", "claude-haiku-5-5"),
      option("anthropic", "claude-sonnet-5-5", { agentRuntimeId: "openclaw" }),
    ],
    selectedModelValue: "anthropic/claude-opus-4-8",
    triggerModelLabel: "claude-opus-4-8",
    authProfileId: "claude-cli:personal",
    modelAuthStatusResult: {
      ts: 1,
      providers: [
        {
          provider: "claude-cli",
          displayName: "Claude CLI",
          status: "ok",
          profiles: [
            {
              profileId: "claude-cli:personal",
              type: "oauth",
              status: "ok",
              displayName: "Claude Max",
              email: "you@example.com",
            },
          ],
        },
        {
          provider: "anthropic",
          displayName: "Anthropic",
          status: "static",
          profiles: [],
          apiKey: { source: "env" },
        },
      ],
    },
  });
  await waitForMenu(container);
  const provider = (value: string) =>
    control(container, "option", value)?.closest("section")?.dataset.chatModelProviderGroup;
  expect([provider("anthropic/claude-opus-4-8"), provider("claude-cli/claude-haiku-5-5")]).toEqual([
    "anthropic",
    "anthropic",
  ]);
  // The shared provider tab keeps the selected runtime's account identity.
  expect(
    container.querySelector(
      '[data-chat-model-provider-group="anthropic"] .chat-controls__auth-meta-label',
    )?.textContent,
  ).toBe("Claude Max · you@example.com");
  expect(container.querySelectorAll("[data-chat-model-provider-toggle]")).toHaveLength(0);
  flush();
  expect(provider("anthropic/claude-sonnet-5-5")).toBe("anthropic");
});

it("drops a provider name from a row only when the group heading shows it", async () => {
  const plan = { providerName: "Acme Pro plan" };
  const { container } = mountPicker({
    open: true,
    modelOptions: [
      option("acme", "acme-4-hydrogen", { label: "Acme 4 Hydrogen", presentation: plan }),
      option("acme", "acme-pro-plan-mini", { label: "Acme Pro plan Mini", presentation: plan }),
    ],
    selectedModelValue: "acme/acme-4-hydrogen",
  });
  await waitForMenu(container);
  const name = (value: string) =>
    control(container, "option", value)?.querySelector(".chat-controls__model-option-name")
      ?.textContent;
  expect(name("acme/acme-4-hydrogen")).toBe("Acme 4 Hydrogen");
  expect(name("acme/acme-pro-plan-mini")).toBe("Mini");
});

it("keeps Default beside pinned runtime choices and clears both pins", async () => {
  const onModelSelect = vi.fn(async () => {});
  const runtimes = (id: string, isDefault = false) => [
    option("openai", id, {
      isDefault,
      commitValue: isDefault ? "" : `openai/${id}`,
      agentRuntime: "openclaw",
    }),
    option("openai", id, { label: `${id} codex`, agentRuntime: "codex", runtimeOverride: "codex" }),
  ];
  const { container } = mountPicker({
    open: true,
    modelOptions: [...runtimes("gpt-5.4", true), ...runtimes("gpt-5.4-mini")],
    selectedModelValue: "openai/gpt-5.4-mini",
    selectedAgentRuntime: "codex",
    onModelSelect,
  });
  await waitForMenu(container);
  const rows = [...container.querySelectorAll<HTMLElement>(modelControlSelector("option"))];
  expect(rows.map((row) => row.textContent)).toEqual([
    "gpt-5.4Default",
    "gpt-5.4-mini codex",
    "gpt-5.4 codex",
  ]);
  rows[0]!.click();
  expect(onModelSelect).toHaveBeenCalledWith("", "main", null);
});

it("keeps search live while targets load, then ranks model, target, and account choices", async () => {
  const selectTarget = vi.fn();
  const selectAccount = vi.fn();
  const completion = Promise.withResolvers<readonly { value: string; label: string }[]>();
  const options = [{ value: "remote", label: "Needle target" }];
  const group = {
    id: "target",
    label: "CLI agents",
    errorLabel: "Unavailable",
    options: [],
    completion: { promise: completion.promise },
  };
  const params = pickerProps({
    open: true,
    modelOptions: [
      option("needle", "provider", { label: "Provider match" }),
      option("fixture", "disabled", { label: "Needle disabled", disabled: true }),
      option("fixture", "model", { label: "Needle model" }),
    ],
    selectedModelValue: "needle/provider",
    targetGroups: [group],
    onTargetSelect: selectTarget,
    accountSection: accountSection(selectAccount),
  });
  const { container, update } = mountPicker(params);
  await waitForMenu(container);
  const search = container.querySelector<HTMLInputElement>(modelControlSelector("search"))!;
  container.querySelector<HTMLButtonElement>('[data-tab-value="target:target"]')!.click();
  flush();
  container.querySelector<HTMLButtonElement>('[data-tab-value="target:cli"]')?.click();
  flush();
  expect(
    container.querySelector(
      '[data-chat-model-target-group] [data-chat-model-catalog-state="loading"]',
    ),
  ).toBeNull();
  search.focus();
  searchFor(search, "needle");
  const model = control(container, "option", "fixture/model")!;
  expect(model.hidden).toBe(false);
  expect(search.getAttribute("aria-activedescendant")).toBe(model.id);
  expect(control(container, "option", "account:current")?.dataset.chatModelRank).toBe("2");
  const loadedParams = { ...params, targetGroups: [{ ...group, options }] };
  update(loadedParams);
  completion.resolve(options);
  await waitForSolid(() => expect(control(container, "target", "remote")).not.toBeNull());
  expect(control(container, "search")).toBe(search);
  expect(control(container, "option", "fixture/model")).toBe(model);
  expect(document.activeElement).toBe(search);
  expect(
    container.querySelector("[data-chat-model-target-group] [data-chat-model-catalog-state]"),
  ).toBeNull();
  expect(control(container, "option", "account:current")?.dataset.chatModelRank).toBe("3");
  const ranked = () =>
    [
      ...container.querySelectorAll<HTMLButtonElement>("[data-chat-model-option]:not([hidden])"),
    ].toSorted((a, b) => Number(a.dataset.chatModelRank) - Number(b.dataset.chatModelRank));
  expect(ranked().map((row) => row.dataset.chatModelOption)).toEqual([
    "fixture/disabled",
    "fixture/model",
    "target:target:remote",
    "account:current",
    "needle/provider",
  ]);
  const details = container.querySelector<HTMLDetailsElement>("details")!;
  expect(findMenuShortcut(details, "1")).toBe(model);
  expect(findMenuShortcut(details, "2")).toBe(ranked()[2]);
  // Account and selected rows consume positions without advertising a global shortcut.
  expect(findMenuShortcut(details, "3")).toBeUndefined();
  expect(findMenuShortcut(details, "4")).toBeUndefined();
  expect(model.hasAttribute("data-chat-model-highlighted")).toBe(true);
  expect(search.getAttribute("aria-activedescendant")).toBe(model.id);
  expect(model.getAttribute("aria-keyshortcuts")).toBe("1");
  expect(model.querySelector("kbd")).toBeNull();
  keydown(search, "ArrowDown");
  const target = ranked()[2]!;
  expect(search.getAttribute("aria-activedescendant")).toBe(target.id);
  update({
    ...loadedParams,
    modelOptions: [option("fixture", "new", { label: "Needle new" }), ...params.modelOptions],
  });
  expect(control(container, "highlighted")).toBe(target);
  keydown(search, "Enter");
  expect(selectTarget).toHaveBeenCalledWith("target", "remote");
  expect(selectAccount).not.toHaveBeenCalled();
});

it("keeps picker shortcuts scoped to unmodified keys outside search and nested menus", async () => {
  const select = vi.fn();
  const { container } = mountPicker({
    open: true,
    modelOptions: [option("fixture", "current"), option("fixture", "other")],
    onModelSelect: select,
  });
  await waitForMenu(container);
  const trigger = control(container, "select")!;
  const search = container.querySelector<HTMLInputElement>(modelControlSelector("search"))!;
  const press = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    flush();
    return event.defaultPrevented;
  };
  for (const init of [
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { isComposing: true },
  ]) {
    expect(press(trigger, "2", init)).toBe(false);
  }
  expect(press(search, "2")).toBe(false);
  const nestedMenu = document.createElement("div");
  nestedMenu.setAttribute("role", "menu");
  nestedMenu.setAttribute("popover", "auto");
  trigger.closest("details")!.append(nestedMenu);
  expect(press(nestedMenu, "2")).toBe(false);
  nestedMenu.remove();
  expect(select).not.toHaveBeenCalled();
  expect(press(trigger, "/")).toBe(true);
  expect(document.activeElement).toBe(search);
  expect(press(trigger, "2")).toBe(true);
  expect(select).toHaveBeenCalledWith("fixture/other", "main", undefined);
});

it("uses the displayed model for trigger metadata and distinguishes an unset override from an empty one", () => {
  const params = pickerProps({
    modelOptions: [
      option("openai", "default", { isDefault: true, supportsTools: false }),
      option("fixture", "other", { supportsTools: true }),
    ],
    selectedModelValue: "",
  });
  const { container, update } = mountPicker(params);
  const trigger = control(container, "select")!;
  const icon = () => trigger.querySelector(".chat-controls__trigger-provider-icon");
  expect(trigger.getAttribute("aria-label")).toBe("Chat model: Current · No tools");
  expect(icon()).not.toBeNull();
  update({ ...params, triggerModelValue: "fixture/other" });
  expect(control(container, "select")).toBe(trigger);
  expect(trigger.getAttribute("aria-label")).toBe("Chat model: Current");
  expect(icon()).toBeNull();
  update({ ...params, triggerModelValue: "" });
  expect(trigger.getAttribute("aria-label")).toBe("Chat model: Current");
  update(params);
  expect(trigger.getAttribute("aria-label")).toBe("Chat model: Current · No tools");
  expect(icon()).not.toBeNull();
  update({ ...params, triggerStatusLabel: "Loading" });
  expect(icon()).toBeNull();
});

it("shows a context badge only for a known non-default selection", () => {
  const params = pickerProps({ modelOptions: [option("fixture", "current")] });
  const { container, update } = mountPicker(params);
  const badge = () => control(container, "context-badge");
  expect(badge()).toBeNull();
  const contextWindow = {
    options: [
      { id: "standard", label: "272k", contextWindow: 272000 },
      { id: "extended", label: "1M", contextWindow: 1000000 },
    ],
    selected: "standard",
    defaultId: "standard",
    disabled: false,
    onSelect: vi.fn(async () => {}),
  };
  update({ ...params, contextWindow });
  expect(badge()).toBeNull();
  update({ ...params, contextWindow: { ...contextWindow, selected: "extended" } });
  expect(badge()?.textContent).toBe("1M");
  update({ ...params, contextWindow: { ...contextWindow, selected: "missing" } });
  expect(badge()).toBeNull();
  update({ ...params, contextWindow: { ...contextWindow, defaultId: undefined } });
  expect(badge()?.textContent).toBe("272k");
  update(params);
  expect(badge()).toBeNull();
});

it("opens setup directly for a settled empty catalog and restores the picker when models arrive", async () => {
  const onModelSetup = vi.fn();
  const params = pickerProps({
    modelOptions: [],
    modelCatalogState: { hasSnapshot: true, status: "ready" },
    onModelSetup,
  });
  const view = mountPicker(params);
  const setup = view.container.querySelector<HTMLButtonElement>("button[data-chat-model-setup]");
  expect(setup?.textContent).toBe("Set up a model");
  expect(view.container.querySelector("details")).toBeNull();
  view.update({ ...params, disabled: true });
  expect(setup?.disabled).toBe(true);
  setup!.click();
  expect(onModelSetup).not.toHaveBeenCalled();
  view.update(params);
  setup!.click();
  expect(onModelSetup).toHaveBeenCalledOnce();
  const replacementSetup = vi.fn();
  view.update({ ...params, onModelSetup: replacementSetup });
  expect(control(view.container, "setup")).toBe(setup);
  setup!.click();
  expect(replacementSetup).toHaveBeenCalledOnce();
  expect(onModelSetup).toHaveBeenCalledOnce();
  view.update({ ...params, modelOptions: [option("fixture", "current")], open: true });
  await waitForMenu(view.container);
  expect(control(view.container, "option", "fixture/current")).not.toBeNull();
  view.update({ ...params, accountSection: accountSection() });
  expect(view.container.querySelector("details")).toBeNull();
  expect(view.container.querySelector("button[data-chat-model-setup]")).not.toBeNull();
});

it.each(["loading", "error", "offline"] as const)(
  "does not replace an empty %s catalog with setup",
  (status) => {
    const { container } = mountPicker({
      modelCatalogState: { hasSnapshot: true, status },
      onModelSetup: vi.fn(),
    });
    expect(container.querySelector("details")).not.toBeNull();
    expect(control(container, "setup")).toBeNull();
  },
);

it("keeps personal account recovery searchable with an empty catalog", async () => {
  const selectAccount = vi.fn();
  const { container } = mountPicker({
    open: true,
    modelOptions: [],
    modelCatalogState: { hasSnapshot: true, status: "ready" },
    accountSection: accountSection(selectAccount, false, "personal"),
    onModelSetup: vi.fn(),
  });
  await waitForMenu(container);
  const search = container.querySelector<HTMLInputElement>(modelControlSelector("search"));
  expect(search).not.toBeNull();
  searchFor(search!, "needle");
  keydown(search!, "Enter");
  expect(selectAccount).toHaveBeenCalledWith("current", expect.any(MouseEvent));
});

it("retains setup recovery when every model has an unsupported runtime", async () => {
  const onModelSetup = vi.fn();
  const { container } = mountPicker({
    open: true,
    modelOptions: [
      option("fixture", "unavailable", {
        disabled: true,
        unavailableReason: "unsupported-runtime",
      }),
    ],
    modelCatalogState: { hasSnapshot: true, status: "ready" },
    onModelSetup,
  });
  await waitForMenu(container);
  const setup = control(container, "setup");
  expect(setup).not.toBeNull();
  setup!.click();
  expect(onModelSetup).toHaveBeenCalledOnce();
});

it("persists keyboard rail order without moving the selected provider", async () => {
  localStorage.clear();
  const params = pickerProps({
    open: true,
    modelOptions: [option("first", "a"), option("second", "b")],
    selectedModelValue: "second/b",
  });
  const view = mountPicker(params);
  await waitForMenu(view.container);
  const rail = () => [
    ...view.container.querySelectorAll<HTMLButtonElement>("[data-chat-model-provider-toggle]"),
  ];
  expect(rail().map((tab) => tab.dataset.chatModelProviderToggle)).toEqual(["first", "second"]);
  expect(rail()[1]!.ariaSelected).toBe("true");
  rail()[1]!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }),
  );
  flush();
  expect(rail().map((tab) => tab.dataset.chatModelProviderToggle)).toEqual(["second", "first"]);
  view.unmount();
  const reopened = mountPicker(params);
  await waitForMenu(reopened.container);
  expect(
    reopened.container.querySelector<HTMLButtonElement>("[data-chat-model-provider-toggle]")!
      .dataset.chatModelProviderToggle,
  ).toBe("second");
  localStorage.clear();
});

it.each(["missing-auth", "auth-failed"] as const)(
  "keeps %s rows inert with one provider recovery action",
  async (unavailableReason) => {
    const onModelSetup = vi.fn();
    const onModelSelect = vi.fn(async () => {});
    const { container } = mountPicker({
      open: true,
      modelOptions: [
        option("openai", "one", { disabled: true, unavailableReason }),
        option("openai", "two", { disabled: true, unavailableReason }),
      ],
      selectedModelValue: "openai/one",
      modelAuthStatusResult: {
        ts: 1,
        providers: [{ provider: "openai", displayName: "OpenAI", status: "missing", profiles: [] }],
      },
      modelCatalogState: { hasSnapshot: true, status: "ready" },
      onModelSetup,
      onModelSelect,
    });
    await waitForMenu(container);
    const rows = [...container.querySelectorAll<HTMLButtonElement>("[data-chat-model-option]")];
    expect(
      container.querySelector(".chat-controls__provider-heading .chat-controls__auth-meta"),
    ).toBeNull();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(rows[0]!.classList.contains("chat-controls__inline-select-option--selected")).toBe(
      false,
    );
    expect(rows[0]!.hasAttribute("data-chat-model-highlighted")).toBe(false);
    expect(rows[0]!.querySelector(".chat-controls__inline-select-check")).toBeNull();
    rows[0]!.click();
    expect(onModelSetup).not.toHaveBeenCalled();
    expect(onModelSelect).not.toHaveBeenCalled();
    expect(container.querySelectorAll("[data-chat-model-auth-state] button")).toHaveLength(1);
    container.querySelector<HTMLButtonElement>("[data-chat-model-auth-state] button")!.click();
    expect(onModelSetup).toHaveBeenCalledExactlyOnceWith("openai");
    expect(container.querySelector("[data-chat-model-catalog-state]")).toBeNull();
  },
);

it("renders the Claude login command as code and omits the redundant empty restriction note", async () => {
  const view = mountPicker({
    open: true,
    modelOptions: [
      option("anthropic", "claude", {
        agentRuntime: "claude-cli",
        disabled: true,
        unavailableReason: "missing-auth",
      }),
    ],
    modelCatalogState: { hasSnapshot: true, status: "ready" },
  });
  await waitForMenu(view.container);
  expect(view.container.querySelector("[data-chat-model-auth-state] code")?.textContent).toBe(
    "claude auth login",
  );
  view.update(
    pickerProps({
      open: true,
      modelOptions: [],
      modelCatalogState: {
        hasSnapshot: true,
        status: "ready",
        modelSelectionPolicy: { restricted: true, defaultModel: null },
      },
    }),
  );
  expect(view.container.textContent).toContain("No models are permitted by your admin.");
  expect(view.container.querySelector("[data-chat-model-policy]")).toBeNull();
});
