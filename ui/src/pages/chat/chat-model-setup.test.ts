import { describe, expect, it } from "vitest";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { resolveChatModelSetup, requiresChatModelSetup } from "./chat-model-setup.ts";

type ModelSetup = Parameters<typeof resolveChatModelSetup>[0];

const agentWithModel = (primary: string) => ({ id: "main", model: { primary } });

const loaded = {
  catalog: false,
  connected: true,
  selectedAgent: { id: "main" },
  modelCatalogState: { hasSnapshot: true, status: "ready" as const },
};

it.each([
  ["missing model route", {}, true],
  ["configured model", { selectedAgent: agentWithModel("openai/gpt-5.4") }, false],
  ["unresolved agent", { selectedAgent: undefined }, false],
] as const)("requiresChatModelSetup: %s", (_name, overrides, required) => {
  expect(requiresChatModelSetup({ ...loaded, ...overrides })).toBe(required);
});

const active = createActiveSessionPlacement({
  environmentId: "worker:test",
  workspaceBaseManifestRef: "workspace-base",
  remoteWorkspaceDir: "/worker/workspace",
  inference: "worker" as const,
});

it.each(["missing-auth", "auth-failed"] as const)(
  "ignores only Gateway provider credentials for a current worker placement (%s)",
  (unavailableReason) => {
    const catalog = [
      {
        id: "gpt-4.1-mini",
        name: "GPT-4.1 mini",
        provider: "openai",
        available: false,
        unavailableReason,
      },
    ];
    const session = {
      key: "agent:main:worker-test",
      kind: "direct" as const,
      updatedAt: 1,
      model: "gpt-4.1-mini",
      modelProvider: "openai",
    };
    const banner = (
      placement?: NonNullable<ModelSetup["activeSession"]>["placement"],
      overrides: Partial<ModelSetup> = {},
    ) =>
      resolveChatModelSetup({
        ...loaded,
        selectedAgent: agentWithModel("openai/gpt-4.1-mini"),
        chatModelCatalog: catalog,
        modelOverrides: {},
        sessionKey: "agent:main:worker-test",
        sessionsResult: null,
        onSetup: () => undefined,
        onOpenModels: () => undefined,
        activeSession: { ...session, placement },
        ...overrides,
      }).modelUnavailableBanner;
    expect(banner()).toBeDefined();
    expect(banner(active)).toBeUndefined();
    expect(
      banner(active, {
        activeSession: {
          ...session,
          modelOverrideSource: "user",
          placement: active,
        },
      }),
    ).toBeUndefined();
    expect(
      banner(active, { modelCatalogState: { ...loaded.modelCatalogState, retired: true } }),
    ).toBeUndefined();
    expect(
      banner(active, {
        modelCatalogState: { ...loaded.modelCatalogState, retired: true, status: "error" },
      }),
    ).toBeDefined();
    expect(
      banner(active, {
        modelCatalogState: {
          ...loaded.modelCatalogState,
          modelSelectionPolicy: { restricted: true, defaultModel: null },
        },
        chatModelCatalog: [],
      }),
    ).toBeDefined();
    expect(banner({ ...active, state: "reclaimed" })).toBeDefined();
    expect(banner({ ...active, state: "local" })).toBeDefined();
    const { inference: _inference, ...proxied } = active;
    expect(banner(proxied)).toBeDefined();
  },
);

describe.each([
  ["foo-1", "acme/foo-1"],
  ["Voice", "voice"],
  ["voice", "Voice"],
])("checks Send for %s separately from %s", (selected, sibling) => {
  it.each([true, false])("selected model ready: %s", (ready) => {
    const model = (id: string, available: boolean) => ({
      id,
      name: id,
      provider: "acme",
      available,
      ...(!available ? { unavailableReason: "missing-auth" as const } : {}),
    });
    const result = resolveChatModelSetup({
      ...loaded,
      selectedAgent: agentWithModel(`acme/${selected}`),
      chatModelCatalog: [model(selected, ready), model(sibling, !ready)],
      activeSession: {
        key: "main",
        kind: "direct",
        updatedAt: 1,
        modelProvider: "acme",
        model: selected,
      },
      modelOverrides: {},
      sessionKey: "main",
      sessionsResult: null,
      onSetup: () => {},
      onOpenModels: () => {},
    });
    expect(Boolean(result.requiredReason)).toBe(!ready);
  });
});

it("does not replace a hidden locked selection with a permitted default", () => {
  const setup = (locked: boolean, visible: boolean) =>
    resolveChatModelSetup({
      ...loaded,
      modelCatalogState: {
        ...loaded.modelCatalogState,
        modelSelectionPolicy: { restricted: true, defaultModel: "example/plain" },
      },
      chatModelCatalog: [{ provider: "example", id: "plain", name: "Plain", available: true }],
      activeSession: {
        key: "main",
        kind: "direct",
        updatedAt: 1,
        modelSelectionLocked: locked,
        ...(visible ? { model: "plain", modelProvider: "example" } : {}),
      },
      modelOverrides: {},
      sessionKey: "main",
      sessionsResult: null,
      onSetup: () => {},
      onOpenModels: () => {},
    }).requiredReason;
  expect(setup(true, false)).toContain("Start a new session with a permitted model");
  expect(setup(false, false)).toBeUndefined();
  expect(setup(true, true)).toBeUndefined();
});

it("reads credential readiness from the session's selected runtime route", () => {
  const route = (id: string, ready: boolean) => ({
    agentRuntime: { id, source: "model" as const },
    available: ready,
    ...(ready ? {} : { unavailableReason: "missing-auth" as const }),
  });
  const banner = (base: boolean, choice: boolean, runtime?: string) =>
    resolveChatModelSetup({
      ...loaded,
      selectedAgent: agentWithModel("anthropic/claude-opus-5-5"),
      chatModelCatalog: [
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          provider: "anthropic",
          ...route("openclaw", base),
          runtimeChoices: [route("claude-cli", choice)],
        },
      ],
      modelOverrides: {},
      sessionKey: "agent:main:main",
      sessionsResult: null,
      onSetup: () => undefined,
      onOpenModels: () => undefined,
      activeSession: {
        key: "agent:main:main",
        kind: "direct",
        updatedAt: 1,
        model: "claude-opus-5-5",
        modelProvider: "anthropic",
        ...(runtime ? { agentRuntime: { id: runtime, source: "session-key" as const } } : {}),
      },
    }).modelUnavailableBanner;

  expect(banner(false, true, "claude-cli")).toBeUndefined();
  expect(banner(false, true)).toBeDefined();
  expect(banner(true, false, "claude-cli")).toBeDefined();
});

it.each([true, false])(
  "reads a restricted replacement's selected runtime availability (%s)",
  (available) => {
    const result = resolveChatModelSetup({
      ...loaded,
      modelCatalogState: {
        ...loaded.modelCatalogState,
        modelSelectionPolicy: { restricted: true, defaultModel: "openai/voice" },
      },
      chatModelCatalog: [
        {
          id: "voice",
          name: "Voice",
          provider: "openai",
          agentRuntime: { id: "codex", source: "model" },
          available: !available,
          ...(available ? { unavailableReason: "missing-auth" as const } : {}),
          runtimeChoices: [
            {
              agentRuntime: { id: "openclaw", source: "session" },
              available,
              ...(!available ? { unavailableReason: "missing-auth" as const } : {}),
            },
          ],
        },
      ],
      activeSession: { key: "main", kind: "direct", updatedAt: 1 },
      modelOverrides: {},
      sessionKey: "main",
      sessionsResult: null,
      onSetup: () => {},
      onOpenModels: () => {},
    });
    expect(Boolean(result.requiredReason)).toBe(!available);
  },
);

it("offers Models for a rejected sign-in instead of setup or chat commands", () => {
  const opened: Array<string | undefined> = [];
  const setup: string[] = [];
  const banner = resolveChatModelSetup({
    ...loaded,
    selectedAgent: agentWithModel("gemini/gemini-flash"),
    chatModelCatalog: [
      {
        id: "gemini-flash",
        name: "Gemini Flash",
        provider: "gemini",
        available: false,
        unavailableReason: "auth-failed",
      },
    ],
    modelOverrides: {},
    sessionKey: "agent:main:main",
    sessionsResult: null,
    onSetup: () => setup.push("setup"),
    onOpenModels: (provider) => opened.push(provider),
    activeSession: {
      key: "agent:main:main",
      kind: "direct",
      updatedAt: 1,
      model: "gemini-flash",
      modelProvider: "gemini",
    },
  }).modelUnavailableBanner;
  expect(banner?.text).not.toMatch(/\/models|\/help/u);
  expect(banner?.actionLabel).toBe("Open Models");
  banner?.onAction?.();
  expect([opened, setup]).toEqual([["gemini"], []]);
});

it.each(["auth-failed", "cooldown"] as const)(
  "preserves a configured route during %s despite an empty auth inventory",
  (unavailableReason) => {
    const route = { available: false, unavailableReason };
    const model = { id: "model", name: "Model", provider: "example", ...route };
    for (const entry of [
      model,
      {
        ...model,
        unavailableReason: "missing-auth" as const,
        runtimeChoices: [{ ...route, agentRuntime: { id: "openclaw", source: "model" as const } }],
      },
    ]) {
      expect(
        requiresChatModelSetup({
          ...loaded,
          selectedAgent: agentWithModel("example/model"),
          chatModelCatalog: [entry],
          modelAuthStatusResult: { ts: 1, providers: [] },
        }),
      ).toBe(false);
    }
  },
);

it.each([
  ["empty catalog with a configured model", { chatModelCatalog: [] }, false],
  [
    "empty catalog with no model configured",
    { chatModelCatalog: [], selectedAgent: agentWithModel("") },
    true,
  ],
  ["unavailable built-in default", {}, true],
  ["auth still loading", { modelAuthStatusResult: null }, false],
  ["auth read failed", { modelAuthStatusResult: { ts: 0, providers: [] } }, false],
  [
    "catalog still discovering",
    { modelCatalogState: { ...loaded.modelCatalogState, pendingProviders: ["ollama"] } },
    false,
  ],
  ["retired catalog", { modelCatalogState: { ...loaded.modelCatalogState, retired: true } }, false],
  [
    "restricted account",
    {
      modelCatalogState: {
        ...loaded.modelCatalogState,
        modelSelectionPolicy: { restricted: true, defaultModel: null },
      },
    },
    false,
  ],
  [
    "available local model",
    {
      chatModelCatalog: [
        { id: "local", name: "Local model", provider: "ollama", available: true, local: true },
      ],
    },
    false,
  ],
  [
    "available alternate runtime",
    {
      chatModelCatalog: [
        {
          id: "model",
          name: "Model",
          provider: "example",
          available: false,
          runtimeChoices: [{ available: true, agentRuntime: { id: "openclaw", source: "model" } }],
        },
      ],
    },
    false,
  ],
  [
    "worker-owned inference",
    { activeSession: { key: "main", kind: "direct", updatedAt: 1, placement: active } },
    false,
  ],
  [
    "saved rejected key",
    {
      modelAuthStatusResult: {
        ts: 1,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            status: "missing",
            profiles: [{ profileId: "openai:default", type: "api_key", status: "missing" }],
          },
        ],
      },
    },
    false,
  ],
  [
    "environment key",
    {
      modelAuthStatusResult: {
        ts: 1,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            status: "static",
            profiles: [],
            apiKey: { source: "env" },
          },
        ],
      },
    },
    false,
  ],
] satisfies [string, Partial<ModelSetup>, boolean][])(
  "handles setup readiness: %s",
  (_name, overrides, expected) => {
    expect(
      requiresChatModelSetup({
        ...loaded,
        selectedAgent: agentWithModel("openai/gpt-6-astra"),
        chatModelCatalog: [
          { id: "gpt-6-astra", name: "GPT-6-Astra", provider: "openai", available: false },
        ],
        modelAuthStatusResult: { ts: 1, providers: [] },
        ...overrides,
      }),
    ).toBe(expected);
  },
);
