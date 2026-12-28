// @vitest-environment node
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import type {
  ModelAuthStatusProvider,
  ModelAuthStatusResult,
  ModelCatalogEntry,
  ModelCatalogProviderOutcome,
} from "../../api/types.ts";
import {
  buildModelProviderCards,
  buildUnconfiguredProviderOptions,
  listAgentUtilityOverrides,
  type DefaultModelSelection,
  modelCatalogRef,
  readModelProviderConfig,
  resolveDefaultModelPresentation,
} from "./data.ts";

function model(id: string, overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return { provider: "openai", id, name: "Model", available: false, ...overrides };
}
function provider(
  id: string,
  overrides: Partial<ModelAuthStatusProvider> = {},
): ModelAuthStatusProvider {
  return { provider: id, displayName: id, status: "ok", profiles: [], ...overrides };
}
function keyProvider(id: string, envVar: string, extra: Partial<ModelAuthStatusProvider> = {}) {
  return provider(id, { status: "static", apiKey: { source: "env", envVar }, ...extra });
}
function capability(id: string, quickApiKeySetup = true) {
  return { provider: id, apiKeySupported: true, quickApiKeySetup };
}
function usage(providerId: string, usedPercent?: number, plan?: string) {
  return {
    providerId,
    windows: usedPercent === undefined ? [] : [{ label: "5h", usedPercent }],
    plan,
  };
}
function profile(
  profileId: string,
  status: "ok" | "expired" | "expiring" = "ok",
  logoutSupported?: boolean,
) {
  return { profileId, type: "oauth" as const, status, logoutSupported };
}
type CardsInput = Parameters<typeof buildModelProviderCards>[0];
function input(
  providers: ModelAuthStatusProvider[],
  extra: Partial<CardsInput> = {},
  providerCapabilities?: ModelAuthStatusResult["providerCapabilities"],
): CardsInput {
  return {
    authStatus: { ts: 1, providers, providerCapabilities },
    models: null,
    providerUsage: null,
    ...extra,
  };
}
function build(...args: Parameters<typeof input>) {
  return buildModelProviderCards(input(...args));
}
function modelSelection(
  primary: string,
  fallbacks: string[] = [],
  utilityModel: DefaultModelSelection["utilityModel"] = null,
) {
  return { primary, fallbacks, utilityModel };
}
function defaults(selection: DefaultModelSelection) {
  return {
    ...selection,
    thinkingLevel: undefined,
    thinkingOverridden: false,
    fastMode: undefined,
    fastModeOverridden: false,
  };
}
function choices(models: ModelCatalogEntry[] | null, selection: DefaultModelSelection) {
  return resolveDefaultModelPresentation(
    { models: models ?? [], hasSnapshot: models !== null, retired: false },
    defaults(selection),
    null,
  ).configuredModels;
}
const outcome = (
  status: ModelCatalogProviderOutcome["status"],
  profileId?: string,
): ModelCatalogProviderOutcome => ({
  provider: "openai",
  status,
  ...(profileId ? { profileId } : {}),
});

it("retains a missing key's provider and declared owner before combining regional status", () => {
  const [regional] = build([
    provider("minimax", { status: "expired", profiles: [profile("minimax:old", "expired")] }),
    provider("minimax-cn", {
      authProvider: "regional-sign-in",
      status: "missing",
      profiles: [{ profileId: "regional-sign-in:key", type: "api_key", status: "missing" }],
    }),
  ]);
  expect(regional?.auth?.kind).toBe("expired");
  expect(regional?.rejectedKeyProviders).toEqual(["minimax-cn", "regional-sign-in"]);
});

it("does not infer a saved key from a configured provider's listed model", () => {
  const [listed] = build(
    [],
    {
      configProviders: [{ key: "tencent-tokenhub", hasApiKey: false }],
      models: [model("hy4-preview", { provider: "tencent-tokenhub", available: true })],
    },
    [capability("tencent-tokenhub")],
  );
  expect(listed?.availableModelCount).toBe(1);
  expect(listed?.credentialProviderIds).toEqual([]);
  expect(listed?.catalogProviderIds ?? []).toEqual([]);
});

it("retains model-service environment auth but excludes tool-only credentials", () => {
  const cards = build(
    [
      keyProvider("model-service", "MODEL_SERVICE_API_KEY"),
      keyProvider("web-search", "WEB_SEARCH_API_KEY", {
        profiles: [{ profileId: "search", type: "api_key", status: "static" }],
      }),
    ],
    {},
    [capability("model-service", false), capability("unconfigured-model")],
  );
  expect(cards).toMatchObject([
    {
      id: "model-service",
      modelCount: 0,
      apiKeySupported: true,
      apiKey: { source: "env", envVar: "MODEL_SERVICE_API_KEY" },
      credentialProviderIds: ["model-service"],
    },
  ]);
});

it.each<[string, ModelCatalogProviderOutcome[], ModelCatalogProviderOutcome["status"]]>([
  [
    "ready profile beats rejected sibling",
    [outcome("auth-rejected", "rejected"), outcome("ready", "ready")],
    "ready",
  ],
  [
    "unscoped rejection beats ready profile",
    [outcome("auth-rejected"), outcome("ready", "ready")],
    "auth-rejected",
  ],
  [
    "unscoped readiness beats rejected profile",
    [outcome("ready"), outcome("auth-rejected", "rejected")],
    "ready",
  ],
  ["worst unscoped diagnostic wins", [outcome("ready"), outcome("unavailable")], "unavailable"],
])("%s in either input order", (_name, outcomes, expected) => {
  for (const ordered of [outcomes, outcomes.toReversed()]) {
    expect(build([], { authStatus: null, providerOutcomes: ordered })).toMatchObject([
      { catalogStatus: expected },
    ]);
  }
});

it.each<[string, CardsInput, unknown[]]>([
  [
    "merges CLI aliases with canonical models and usage",
    input(
      [
        provider("claude-cli", {
          displayName: "Claude",
          profiles: [profile("p1")],
          usage: usage("anthropic", 40, "Max"),
        }),
      ],
      { models: [model("anthropic/model", { provider: "anthropic", available: true })] },
    ),
    [
      {
        id: "anthropic",
        credentialProviderIds: ["claude-cli"],
        catalogProviderIds: ["anthropic"],
        displayName: "Claude",
        auth: { kind: "ok" },
        usage: {
          provider: "anthropic",
          plan: "Max",
          windows: [{ label: "5h", usedPercent: 40 }],
        },
      },
    ],
  ],
  [
    "keeps urgent alias auth and each logout owner",
    input([
      provider("anthropic", {
        profiles: [profile("p1", "ok", true)],
      }),
      provider("claude-cli", {
        status: "expired",
        expiry: { at: 1, remainingMs: -1, label: "-1m" },
        profiles: [profile("p2", "expired", true)],
      }),
    ]),
    [
      {
        auth: { kind: "expired", expiryLabel: "-1m" },
        credentialProviderIds: ["anthropic", "claude-cli"],
        logoutTargets: [
          { provider: "anthropic", profileIds: ["p1"] },
          { provider: "claude-cli", profileIds: ["p2"] },
        ],
      },
    ],
  ],
  [
    "groups alias priority under the shared auth owner",
    input(
      ["anthropic", "claude-cli"].map((id, index) =>
        provider(id, {
          authProvider: "anthropic",
          profiles: [profile(`p${index + 1}`)],
          profileOrder: ["p2", "p1"],
          profileOrderStored: true,
          ...(index === 0 ? { profileOrderLocked: "provider-config" as const } : {}),
        }),
      ),
    ),
    [
      {
        profileProviderIds: { p1: "anthropic", p2: "anthropic" },
        profileOrders: { anthropic: ["p2", "p1"] },
        profileOrderExplicitProviders: ["anthropic"],
        profileOrderStoredProviders: ["anthropic"],
        profileOrderLocks: { anthropic: "provider-config" },
      },
    ],
  ],
  [
    "keeps a credential-less missing route beside CLI OAuth",
    input([
      provider("anthropic", { status: "missing" }),
      provider("claude-cli", {
        status: "expiring",
        profiles: [profile("anthropic:claude-cli", "expiring")],
      }),
    ]),
    [{ auth: { kind: "missing" } }],
  ],
  [
    "keeps API-key provenance and config-only providers",
    input([keyProvider("openai", "OPENAI_API_KEY")], {
      configProviders: [
        { key: "mistral", hasApiKey: false },
        { key: "OpenAI", hasApiKey: true, authMode: "api-key" },
      ],
    }),
    [
      { id: "mistral" },
      {
        id: "openai",
        apiKey: { source: "env", envVar: "OPENAI_API_KEY" },
        configKey: "OpenAI",
        configAuthMode: "api-key",
        credentialProviderIds: ["OpenAI"],
        configApiKeys: [{ key: "OpenAI", reference: true }],
        profiles: [],
      },
    ],
  ],
])("%s", (_name, data, expected) => {
  expect(buildModelProviderCards(data)).toMatchObject(expected);
});

it("prefers usage.status snapshots over the auth-status embed", () => {
  const cards = build([provider("openai", { usage: usage("openai", 10) })], {
    providerUsage: {
      updatedAt: 2,
      providers: [
        {
          provider: "openai",
          displayName: "OpenAI",
          windows: [{ label: "5h", usedPercent: 55 }],
          costHistory: { unit: "USD", periodDays: 30, daily: [], models: [], categories: [] },
        },
      ],
    },
  });
  expect(cards).toMatchObject([
    {
      usage: {
        windows: [{ label: "5h", usedPercent: 55 }],
        costHistory: { periodDays: 30 },
      },
    },
  ]);
});

it("keeps a fresh restricted catalog authoritative over a draft", () => {
  const configured = defaults(modelSelection("openai/configured-model"));
  const presentation = resolveDefaultModelPresentation(
    {
      models: [
        model("allowed-model", { available: true }),
        model("hidden-model", { manualSelectionAllowed: false }),
      ],
      hasSnapshot: true,
      retired: false,
      modelSelectionPolicy: { restricted: true, defaultModel: "openai/allowed-model" },
    },
    configured,
    { ...configured, primary: "openai/draft-model", fallbacks: ["openai/draft-fallback"] },
  );
  expect(presentation.defaults).toEqual({
    ...configured,
    primary: "openai/allowed-model",
    decisionModel: null,
  });
  expect(presentation.configuredModels.map(modelCatalogRef)).toEqual(["openai/allowed-model"]);
});

it.each([
  {
    name: "preserves saved unavailable refs and utility chains",
    models: [model("ready", { available: true }), model("disabled")],
    selection: modelSelection("openai/saved", ["openai/disabled"], {
      primary: "openai/utility",
      fallbacks: ["openai/backup"],
    }),
    expected: [
      "openai/ready",
      "openai/disabled",
      "openai/saved",
      "openai/utility",
      "openai/backup",
    ],
  },
  {
    name: "filters an unselected model by global base readiness without alternatives",
    models: [
      model("global-ready", {
        available: false,
        defaultModelRuntimes: {
          base: { agentRuntime: { id: "openclaw", source: "model" }, available: true },
          alternatives: [],
        },
      }),
      model("scoped-only-ready", {
        available: true,
        defaultModelRuntimes: {
          base: { agentRuntime: { id: "openclaw", source: "model" }, available: false },
          alternatives: [],
        },
      }),
    ],
    selection: modelSelection("openai/saved"),
    expected: ["openai/global-ready", "openai/saved"],
  },
  {
    name: "preserves alias-valued and bare model defaults",
    models: [model("claude-opus", { provider: "anthropic", alias: "Opus", available: true })],
    selection: modelSelection("opus", ["unknown-model"]),
    expected: ["anthropic/claude-opus", "opus", "unknown-model"],
  },
])("$name", ({ models, selection, expected }) => {
  expect(choices(models, selection).map(modelCatalogRef)).toEqual(expected);
});

it("distinguishes unknown and empty catalogs for saved models", () => {
  const saved = modelSelection("saved-model");
  expect(choices(null, saved)[0]).not.toHaveProperty("available");
  expect(choices([], saved)[0]).toMatchObject({ available: false });
});

it("keeps saved-selection additions out of the shared catalog", () => {
  const catalog = [model("ready", { available: true }), model("unavailable")];
  expect(choices(catalog, modelSelection("openai/saved")).map(modelCatalogRef)).toEqual([
    "openai/ready",
    "openai/saved",
  ]);
  expect(choices(catalog, modelSelection("openai/unavailable")).map(modelCatalogRef)).toEqual([
    "openai/ready",
    "openai/unavailable",
  ]);
  expect(catalog.map(modelCatalogRef)).toEqual(["openai/ready", "openai/unavailable"]);
});

it.each([
  { authProfile: "openai:account-a", tiers: ["priority", "ultrafast"] },
  { authProfile: "openai:account-b", tiers: [] },
])(
  "does not lend account-scoped speed evidence to saved $authProfile",
  ({ authProfile, tiers }) => {
    const entry = model("gpt-5", {
      provider: "openai",
      available: true,
      supportsFastMode: true,
      serviceTiers: tiers,
      supportsServiceTierRecovery: true,
      serviceTierObservation: { requestedTier: "ultrafast", responseTier: "priority" },
      serviceTierObservations: [{ requestedTier: "ultrafast", responseTier: "priority" }],
      thinkingLevels: [{ id: "max", label: "Maximum" }],
      runtimeChoices: [
        { agentRuntime: { id: "codex", source: "model" }, available: true, serviceTiers: tiers },
      ],
    });
    const primary = `openai/gpt-5@${authProfile}`;
    const entries = choices([entry], modelSelection(primary));
    const pinned = entries.find((candidate) => modelCatalogRef(candidate) === primary);
    expect(entries[0]).toBe(entry);
    expect(entry.serviceTiers).toEqual(tiers);
    expect(pinned).toMatchObject({
      provider: "openai",
      id: "gpt-5",
      name: entry.name,
      thinkingLevels: entry.thinkingLevels,
    });
    for (const field of [
      "available",
      "supportsFastMode",
      "supportsServiceTierRecovery",
      "serviceTiers",
      "serviceTierObservation",
      "serviceTierObservations",
      "runtimeChoices",
    ]) {
      expect(pinned).not.toHaveProperty(field);
    }
  },
);

it("reads string and object defaults and preserves disabled utility", () => {
  const read = (values: Record<string, unknown>, providers = {}) =>
    readModelProviderConfig({ models: { providers }, agents: { defaults: values } });
  expect(
    read(
      {
        model: { primary: "openai/main", fallbacks: ["anthropic/fallback", 42] },
        utilityModel: "openai/utility",
      },
      { openai: { apiKey: "[redacted]" }, anthropic: { auth: "oauth" } },
    ),
  ).toEqual({
    providers: [
      { key: "openai", hasApiKey: true, apiKeyReference: false },
      { key: "anthropic", hasApiKey: false, apiKeyReference: false, authMode: "oauth" },
    ],
    defaults: {
      primary: "openai/main",
      fallbacks: ["anthropic/fallback"],
      utilityModel: "openai/utility",
    },
  });
  expect(read({ model: "openai/main" }).defaults).toEqual(modelSelection("openai/main"));
  expect(read({ utilityModel: "" }).defaults.utilityModel).toBe("");
  expect(read({ subagents: { model: "openai/runner" } }).defaults.subagentModel).toBe(
    "openai/runner",
  );
});

it("offers only unconfigured providers with quick API-key setup", () => {
  expect(
    buildUnconfiguredProviderOptions(
      [capability("openai"), capability("anthropic"), capability("github-copilot", false)],
      ["openai"],
    ),
  ).toEqual([{ id: "anthropic", displayName: "Anthropic" }]);
});

it("keeps the first usage alias label and the last alias payload", () => {
  const cards = build([], {
    providerUsage: {
      updatedAt: 1,
      providers: [
        {
          provider: "claude-cli",
          displayName: "First label",
          windows: [{ label: "old", usedPercent: 10 }],
        },
        {
          provider: "anthropic",
          displayName: "Later label",
          windows: [{ label: "latest", usedPercent: 75 }],
        },
      ],
    },
  });
  expect(cards).toMatchObject([
    {
      id: "anthropic",
      displayName: "First label",
      usage: { windows: [{ label: "latest", usedPercent: 75 }] },
    },
  ]);
});

it("uses Gateway presentation ahead of auth and usage labels, retaining provider keys", () => {
  const providerId = "rtx-pro-workstation";
  const providerIcon = { source: "asset", url: "/provider-icon/opaque-version" } as const;
  const cards = buildModelProviderCards({
    authStatus: { ts: 1, providers: [provider(providerId, { displayName: "Auth label" })] },
    models: [
      model("local-model", { provider: providerId, providerName: "Workstation", providerIcon }),
    ],
    configProviders: [{ key: providerId, hasApiKey: false }],
    providerPresentations: { [providerId]: { providerName: "Workstation", providerIcon } },
    providerUsage: null,
  });
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({
    id: providerId,
    configKey: providerId,
    displayName: "Workstation",
    providerName: "Workstation",
    providerIcon,
    modelCount: 1,
  });
});

it("prefers the selected key’s presentation over the first model and first config", () => {
  const configProviders = [
    { key: "anthropic", hasApiKey: false, providerName: "First config" },
    { key: "claude-cli", hasApiKey: true, providerName: "Second config" },
  ];
  const models = [
    model("first", { provider: "claude-cli", providerName: "First model" }),
    model("second", { provider: "anthropic", providerName: "Second model" }),
  ];
  const providerPresentations = {
    anthropic: { providerName: "Canonical" },
    "claude-cli": { providerName: "Selected" },
  };
  expect(build([], { configProviders, models, providerPresentations })).toMatchObject([
    { id: "anthropic", configKey: "claude-cli", displayName: "Selected" },
  ]);
  expect(build([], { configProviders, models })).toMatchObject([{ displayName: "First model" }]);
  expect(build([], { configProviders })).toMatchObject([{ displayName: "First config" }]);
});

it("keeps the auth label when the first model has no presentation", () => {
  const providerIcon = { source: "asset", url: "/provider-icon/later" } as const;
  const cards = build([provider("openai", { displayName: "Auth label" })], {
    models: [model("first"), model("second", { providerName: "Later", providerIcon })],
    configProviders: [{ key: "openai", hasApiKey: false, providerName: "Config", providerIcon }],
  });
  const card = expectDefined(cards[0], "Expected the OpenAI provider card");
  expect(card.displayName).toBe("Auth label");
  expect(card.providerIcon).toBeUndefined();
});

it("lists agents with their own utility model or fallbacks and what they select", () => {
  const config = {
    agents: {
      defaults: { utilityModel: "openai/gpt-5-mini" },
      entries: {
        forge: { utilityModel: { primary: "anthropic/claude-sonnet-4-6", fallbacks: ["a/b"] } },
        quiet: { utilityModel: "" },
        backup: { utilityModel: { fallbacks: ["a/b", "c/d"] } },
      },
    },
  };
  const agents = ["forge", "quiet", "backup", "scout"].map((id) => ({ id, name: id }));
  expect(listAgentUtilityOverrides(config, agents)).toEqual([
    { agentId: "forge", label: "forge", model: "anthropic/claude-sonnet-4-6", fallbacks: ["a/b"] },
    { agentId: "quiet", label: "quiet", model: "", fallbacks: [] },
    { agentId: "backup", label: "backup", model: undefined, fallbacks: ["a/b", "c/d"] },
  ]);
});

it("scans authored keys once per roster and respects the first matching entry", () => {
  let scans = 0;
  const entries = new Proxy<Record<string, unknown>>(
    {
      Forge: { utilityModel: "a/b" },
      forge: { utilityModel: "shadowed" },
      Scout: null,
      scout: { utilityModel: "also shadowed" },
      " helper ": { utilityModel: "invalid key" },
      Constructor: { utilityModel: "blocked" },
      get unused() {
        throw new Error("Unrequested config entry");
      },
      backup: { utilityModel: { fallbacks: ["c/d"] } },
    },
    {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    },
  );
  const config = { agents: { entries } };
  const agents = ["backup", "scout", "helper", "constructor", " FORGE "].map((id) => ({ id }));
  expect(listAgentUtilityOverrides(config, agents)).toEqual([
    { agentId: "backup", label: "backup", model: undefined, fallbacks: ["c/d"] },
    { agentId: " FORGE ", label: " FORGE ", model: "a/b", fallbacks: [] },
  ]);
  expect(scans).toBe(1);

  delete entries.Forge;
  expect(listAgentUtilityOverrides(config, agents).map((entry) => entry.model)).toEqual([
    undefined,
    "shadowed",
  ]);
  expect(scans).toBe(2);
});
