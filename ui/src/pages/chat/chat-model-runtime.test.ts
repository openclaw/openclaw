/* @vitest-environment jsdom */

import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ModelCatalogEntry, SessionsListResult } from "../../api/types.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { switchChatModel } from "./chat-session.ts";
import { renderChatModelControls } from "./chat-view.test-helpers.ts";
import type { ChatModelControls } from "./components/chat-model-controls.tsx";

const codexChoice = {
  agentRuntime: { id: "codex", source: "model" },
  available: true,
} satisfies NonNullable<ModelCatalogEntry["runtimeChoices"]>[number];
const codexSelector = '[data-chat-model-runtime="codex"]';
const solSelector = '[data-chat-model-option="openai/gpt-5.6-sol"]';
const model: ModelCatalogEntry = {
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol",
  provider: "openai",
  available: true,
  agentRuntime: { id: "openclaw", source: "model" },
  runtimeChoices: [codexChoice],
};
type RuntimeChoice = NonNullable<ModelCatalogEntry["runtimeChoices"]>[number];
const withChoice = (choice: Partial<RuntimeChoice>, entry: Partial<ModelCatalogEntry> = {}) => ({
  ...model,
  ...entry,
  runtimeChoices: [{ ...codexChoice, ...choice }],
});

type ModelControlsProps = Parameters<typeof ChatModelControls>[0];

async function renderControls(
  result: SessionsListResult,
  models: ModelCatalogEntry[],
  options: Pick<
    ModelControlsProps,
    "onModelSelect" | "onModelSetup" | "modelSelectionLocked" | "modelAuthStatusResult"
  > = {},
  container = document.createElement("div"),
) {
  await renderChatModelControls(
    {
      activeRunId: null,
      connected: true,
      gatewayAvailable: true,
      loading: false,
      modelCatalog: models,
      modelCatalogState: { hasSnapshot: true, status: "ready" },
      modelSwitching: false,
      modelPickerOpen: true,
      sending: false,
      sessionKey: "main",
      selectedSession: result.sessions[0],
      sessionsResult: result,
      stream: null,
      ...options,
    },
    container,
  );
  flush();

  return container;
}

const sessionsFor = (entry: ModelCatalogEntry) =>
  createSessionsListResult({
    model: entry.id,
    modelProvider: entry.provider,
    defaultsModel: entry.id,
    defaultsProvider: entry.provider,
  });

function renderRuntimeModel(
  entry: ModelCatalogEntry,
  selectedRuntime?: string,
  observedModel = false,
) {
  const result = sessionsFor(entry);
  result.defaults.agentRuntime = entry.agentRuntime;
  if (selectedRuntime) {
    result.sessions[0]!.agentRuntime = { id: selectedRuntime, source: "session-key" };
  }
  if (observedModel) {
    result.sessions[0]!.activeModel = entry.id;
    result.sessions[0]!.activeModelProvider = entry.provider;
  }
  return renderControls(result, [entry]);
}

function selectionControls(result: SessionsListResult, models: ModelCatalogEntry[]) {
  const host = makeChatHost({
    sessionKey: "main",
    sessionsResult: result,
    chatModelCatalog: models,
    chatModelSwitchPromises: {},
    requestHandlers: {
      "sessions.patch": { ok: true, key: "main", path: "", entry: { sessionId: "main" } },
      "sessions.list": result,
    },
  });
  onTestFinished(() => host.sessions.dispose());
  const container = document.createElement("div");
  let selection: Promise<boolean> | undefined;
  const draw = () =>
    renderControls(
      result,
      models,
      {
        onModelSelect: (value, key, runtime) => {
          selection = switchChatModel(host, value, key, runtime);
          return selection;
        },
      },
      container,
    );
  const row = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!;
  return {
    host,
    container,
    draw,
    row,
    select: async (button: HTMLButtonElement) => {
      button.click();
      await selection;
    },
    patches: () => requestCalls(host.request, "sessions.patch"),
  };
}

const triggerLabel = (container: HTMLElement) =>
  container.querySelector(".chat-controls__inline-select-label")?.textContent?.trim();
const optionName = (row: Element) =>
  row.querySelector(".chat-controls__model-option-name")?.textContent;
function expectPatch(
  host: ReturnType<typeof selectionControls>["host"],
  patch: Record<string, unknown>,
) {
  expect(host.request).toHaveBeenCalledWith("sessions.patch", { key: "main", ...patch });
}

describe("chat model runtime choices", () => {
  it("keeps an automatic-only model's name on a runtime reset", async () => {
    const container = await renderRuntimeModel(
      { id: "automatic", name: "Automatic", provider: "fixture", manualSelectionAllowed: false },
      "openclaw",
    );
    expect(container.querySelector("[data-chat-model-default]")).not.toBeNull();
    expect(triggerLabel(container)).toBe("Automatic");
  });

  it.each([false, true])(
    "preserves runtime selection when changing only the model (locked: %s)",
    async (runtimeLocked) => {
      const defaultModel: ModelCatalogEntry = {
        id: "gpt-5.6-luna",
        name: "GPT-5.6 Luna",
        provider: "openai",
        agentRuntime: { id: "openclaw", source: "model" },
      };
      const customModel: ModelCatalogEntry = {
        ...model,
        agentRuntime: { id: "custom-harness", source: "model" },
      };
      const models = [defaultModel, customModel];
      const result = createSessionsListResult({
        model: defaultModel.id,
        defaultsModel: defaultModel.id,
        modelOverrideSource: null,
      });
      result.sessions[0]!.agentRuntime = runtimeLocked
        ? { id: "acpx", source: "session-key" }
        : defaultModel.agentRuntime;
      result.sessions[0]!.runtimeSelectionLocked = runtimeLocked || undefined;
      const { host, container, draw, row, select, patches } = selectionControls(result, models);
      await draw();
      const rows = container.querySelectorAll<HTMLButtonElement>(solSelector);
      await select(rows[0]!);
      expectPatch(host, {
        model: "openai/gpt-5.6-sol",
        ...(runtimeLocked ? {} : { agentRuntime: null }),
      });
      expect(Array.from(rows, optionName)).toEqual(["GPT-5.6 Sol"]);
      expect(rows[0]?.getAttribute("data-chat-model-default")).toBeNull();
      expect(rows[0]?.getAttribute("data-chat-model-runtime")).toBe(
        runtimeLocked ? null : "custom-harness",
      );
      result.sessions[0]!.model = customModel.id;
      result.sessions[0]!.modelOverrideSource = "user";
      result.sessions[0]!.agentRuntime = runtimeLocked
        ? { id: "acpx", source: "session-key" }
        : customModel.agentRuntime;
      await draw();
      if (runtimeLocked) {
        expect(container.querySelector(codexSelector)).toBeNull();
        await select(row('[data-chat-model-default="true"]'));
        expectPatch(host, { model: null });
        return;
      }
      await select(row(codexSelector));
      expectPatch(host, { model: "openai/gpt-5.6-sol", agentRuntime: "codex" });
      result.sessions[0]!.agentRuntime = { id: "codex", source: "session-key" };
      customModel.runtimeChoices = undefined;
      await draw();
      expect(triggerLabel(container)).toBe("5.6 Sol");
      expect(container.querySelector(".chat-controls__trigger-provider-icon")).not.toBeNull();
      expect(optionName(row(solSelector))).toBe("GPT-5.6 Sol");
      const patchesBeforeReset = patches().length;
      await select(row(solSelector));
      expect(patches()).toHaveLength(patchesBeforeReset);
    },
  );

  it("selects exactly one row with absent base runtime metadata", async () => {
    const { agentRuntime: _runtime, ...unknownRuntimeModel } = model;
    const container = await renderRuntimeModel({
      ...unknownRuntimeModel,
      runtimeChoices: [
        codexChoice,
        { agentRuntime: { id: "openclaw", source: "model" }, available: true },
      ],
    });
    const count = (selector: string) => container.querySelectorAll(selector).length;
    expect([
      count("[data-chat-model-runtime]"),
      count('[data-chat-model-runtime][aria-selected="true"]'),
      count('[data-chat-model-option][aria-selected="true"]'),
    ]).toEqual([3, 0, 1]);
  });

  it("uses the selected harness capability for the model trigger", async () => {
    const container = await renderRuntimeModel(
      withChoice({ supportsTools: false }, { supportsTools: true }),
      "codex",
    );
    const trigger = container.querySelector("[data-chat-model-select]");
    expect(trigger?.getAttribute("aria-label")).toContain("No tools");
    expect(trigger?.textContent).not.toContain("No tools");
  });

  it("labels an observed Codex default with an alternate runtime", async () => {
    const container = await renderRuntimeModel(
      withChoice(
        { agentRuntime: { id: "openclaw", source: "model" } },
        { agentRuntime: { id: "codex", source: "implicit" } },
      ),
      "codex",
      true,
    );
    expect(
      Array.from(
        container.querySelectorAll(".chat-controls__model-option-name"),
        (row) => row.textContent,
      ),
    ).toEqual(["GPT-5.6 Sol codex"]);
    expect(triggerLabel(container)).toBe("GPT-5.6 Sol codex");
  });

  it("uses alternate thinking metadata when the base runtime identity is absent", async () => {
    const container = await renderRuntimeModel(
      withChoice(
        { thinkingLevels: [{ id: "high", label: "High" }], thinkingDefault: "high" },
        {
          agentRuntime: undefined,
          thinkingLevels: [{ id: "medium", label: "Medium" }],
          thinkingDefault: "medium",
        },
      ),
      "codex",
    );
    container.querySelector<HTMLElement>(".chat-controls__effort-picker summary")!.click();
    await waitForSolid(() =>
      expect(container.querySelector('[data-chat-thinking-option="high"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-chat-thinking-option="medium"]')).toBeNull();
  });

  it("retains the configured runtime as a choice for a pinned session", async () => {
    const opus = { ...model, id: "claude-opus-5-5", provider: "anthropic" };
    const claudeCli = { id: "claude-cli", source: "model" } as const;
    const container = await renderRuntimeModel({ ...opus, agentRuntime: claudeCli }, "codex");
    const configured = container.querySelector(
      '.chat-controls__runtime-option[data-chat-model-runtime="claude-cli"]',
    );
    expect(configured?.textContent).toContain("Claude CLI");
    expect(configured?.getAttribute("aria-disabled")).toBe("false");
    expect(
      container
        .querySelector('.chat-controls__runtime-option[data-chat-model-runtime="codex"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it.each(["missing-auth", "unsupported-runtime", "locked"] as const)(
    "preserves the %s guard for the runtime segment",
    async (guard) => {
      const onSelect = vi.fn();
      const onSetup = vi.fn();
      const result = createSessionsListResult({ model: model.id, defaultsModel: model.id });
      result.sessions[0]!.agentRuntime = model.agentRuntime;
      const container = await renderControls(
        result,
        [
          withChoice({
            available: false,
            ...(guard === "locked" ? {} : { unavailableReason: guard }),
          }),
        ],
        {
          modelSelectionLocked: guard === "locked",
          onModelSelect: onSelect,
          onModelSetup: onSetup,
        },
      );
      const row = container.querySelector<HTMLButtonElement>(codexSelector);
      if (guard === "locked") {
        expect(row).toBeNull();
      } else {
        expect(row?.textContent?.trim()).toBe("Codex");
        expect(row?.getAttribute("aria-disabled")).toBe(
          guard === "unsupported-runtime" ? "true" : "false",
        );
        if (guard === "unsupported-runtime") {
          expect(row?.parentElement).toHaveProperty(
            "content",
            "This harness is unavailable for this model.",
          );
        }
        row?.click();
      }
      expect(onSelect).not.toHaveBeenCalled();
      expect(onSetup).toHaveBeenCalledTimes(guard === "missing-auth" ? 1 : 0);
    },
  );
});

it("carries provider presentation from the admitted catalog into trigger and picker rows", async () => {
  const entry: ModelCatalogEntry = {
    provider: "workstation",
    id: "local",
    name: "Local model",
    available: true,
    providerName: "Research Lab",
  };
  const result = sessionsFor(entry);
  const onModelSelect = vi.fn(async () => {});
  const container = await renderControls(result, [entry], { onModelSelect });
  const group = () => container.querySelector('[data-chat-model-provider-group="workstation"]');
  expect(container.querySelector(".chat-controls__trigger-provider-icon")?.textContent).toBe("R");
  expect(group()?.querySelector(".chat-controls__provider-label")?.textContent).toBe(
    "Research Lab",
  );
  expect(group()?.querySelector(".chat-controls__provider-icon")?.textContent).toBe("R");
  await renderControls(
    result,
    [{ ...entry, providerName: "Alpha workstation" }],
    { onModelSelect },
    container,
  );
  expect(container.querySelector(".chat-controls__trigger-provider-icon")?.textContent).toBe("A");
  expect(group()?.querySelector(".chat-controls__provider-label")?.textContent).toBe(
    "Alpha workstation",
  );
  expect(container.querySelector('[data-chat-model-option="workstation/local"]')).not.toBeNull();
  expect(onModelSelect).not.toHaveBeenCalled();
});

it.each([false, true])(
  "shows each model's maker icon behind an unbranded proxy without catalog families (reversed: %s)",
  async (reversed) => {
    const claude: ModelCatalogEntry = {
      provider: "cliproxy",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      available: true,
    };
    const gpt: ModelCatalogEntry = {
      provider: "cliproxy",
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      available: true,
    };
    const container = await renderControls(
      sessionsFor(claude),
      [
        ...(reversed ? [gpt, claude] : [claude, gpt]),
        { provider: "workstation", id: "local", name: "Local model", available: true },
      ],
      { onModelSelect: vi.fn(async () => {}) },
    );
    const icon = (selector: string) => {
      const brand = container.querySelector<HTMLElement>(selector);
      return brand?.dataset.providerIcon ?? brand?.textContent;
    };
    expect(icon(".chat-controls__trigger-provider-icon")).toBe("claude");
    expect(
      icon('[data-chat-model-option="cliproxy/claude-opus-5-5"] .chat-controls__provider-icon'),
    ).toBe("claude");
    expect(
      icon('[data-chat-model-option="cliproxy/gpt-6.3-astra"] .chat-controls__provider-icon'),
    ).toBe("codex");
    expect(icon('[data-chat-model-provider-toggle="cliproxy"] .chat-controls__provider-icon')).toBe(
      "C",
    );
  },
);

it("keeps configured provider artwork when an alternate runtime is selected", async () => {
  const entry = withChoice({}, { providerIcon: { source: "builtin", name: "server" } });
  const container = await renderRuntimeModel(entry, "codex");
  await vi.dynamicImportSettled();
  flush();
  const trigger = container.querySelector<HTMLElement>(".chat-controls__trigger-provider-icon");
  expect(trigger?.dataset.providerIcon).toBeUndefined();
  expect(trigger?.querySelector("svg")).not.toBeNull();
  expect(
    container
      .querySelector('.chat-controls__runtime-option[data-chat-model-runtime="codex"]')
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
});

it("retains model controls when inference credentials belong to the worker", async () => {
  const result = sessionsFor(model);
  result.sessions[0]!.modelOverrideSource = null;
  result.sessions[0]!.placement = createActiveSessionPlacement({
    environmentId: "worker:test",
    workspaceBaseManifestRef: "workspace-base",
    remoteWorkspaceDir: "/worker/workspace",
    inference: "worker",
  });
  const container = await renderControls(
    result,
    [{ ...model, available: false, runtimeChoices: [] }],
    {
      modelAuthStatusResult: { ts: 1, providers: [] },
    },
  );
  const trigger = container.querySelector("[data-chat-model-select]");
  expect(triggerLabel(container)).toBe("5.6 Sol");
  expect(trigger?.querySelector(".chat-controls__trigger-provider-icon")).not.toBeNull();
  expect(trigger?.getAttribute("aria-label")).toContain("GPT-5.6 Sol");
  expect(container.querySelector(solSelector)).not.toBeNull();
  expect(container.querySelector(".chat-controls__effort-picker")).not.toBeNull();
});
