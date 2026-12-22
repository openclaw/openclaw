import { expect, it } from "vitest";
import { buildInventory } from "../fixtures/model-profile-parity/inventory.mjs";

const source = "extensions/demo/openclaw.plugin.json";

it("keeps task routes separate from aliases, discovery, auth and media registrations", () => {
  const manifest = {
    id: "demo",
    providers: ["host", "dynamic"],
    modelCatalog: {
      providers: {
        host: {
          api: "default-api",
          baseUrl: "https://example.org/v1",
          models: [
            { id: "chat" },
            {
              id: "both",
              compat: { thinkingRequired: true, supportsReasoningEffort: false },
              api: "override",
              baseUrl: "https://example.org/v2",
              inference: { chat: true, decision: { protocol: "typed" } },
            },
            { id: "typed", inference: { chat: false, decision: { protocol: "typed" } } },
          ],
        },
        dynamic: { models: [] },
      },
      aliases: { alternate: { provider: "host", api: "other-api" } },
      discovery: { host: "refreshable", dynamic: "runtime" },
      configuredEndpointDiscovery: ["dynamic"],
    },
    decisionModels: [{ provider: "local", id: "legacy" }],
    modelIdNormalization: { providers: { host: { aliases: { short: "chat" } } } },
    providerAuthAliases: { login: { provider: "host", baseUrls: ["https://example.org/v1"] } },
    providerAuthChoices: [
      { provider: "host", method: "device", choiceId: "one" },
      { provider: "host", method: "oauth", choiceId: "two" },
    ],
    activation: { onAgentHarnesses: ["native"], agentHarnessesUseProviderId: true },
    contracts: { speechProviders: ["voice", "voice-alias"] },
  };
  const inputs = [{ source, manifest }];
  const baseline = buildInventory("revision", inputs);
  expect(Object.keys(baseline)).toEqual(["revision", "counts", "plugins", "modelTaskRows"]);
  expect(baseline.plugins).toMatchObject([
    { aliases: { alternate: { provider: "host", api: "other-api" } } },
  ]);

  const data = buildInventory("revision", inputs, { coverage: true });
  expect(data.counts).toMatchObject({
    staticProviderModels: 4,
    modelTaskRows: 5,
    chat: 2,
    decision: 3,
    legacyDecision: 1,
    discoveryWithoutStaticModels: 1,
    authChoices: 2,
    harnesses: 1,
    contracts: { speechProviders: { owners: 1, ids: 2 } },
  });
  expect(data.modelTaskRows).toMatchObject([
    { modelId: "chat", task: "chat", api: "default-api", apiSource: "provider" },
    { modelId: "both", task: "chat", api: "override", apiSource: "model" },
    {
      source,
      modelIndex: 1,
      modelId: "both",
      task: "decision",
      decisionProtocol: "typed",
      baseUrl: "https://example.org/v2",
      baseUrlSource: "model",
    },
    { modelId: "typed", task: "decision", baseUrlSource: "provider" },
    { modelId: "legacy", legacy: true, api: "UNKNOWN", decisionProtocol: "UNKNOWN" },
  ]);
  expect(data.modelTaskRows[0]?.facts.defaultThinkingLevel).toBeUndefined();
  expect(data.modelTaskRows[0]?.facts.thinkingLevelMap).toBeUndefined();
  expect(data.modelTaskRows[0]?.facts.thinkingRequired).toBeUndefined();
  expect(data.modelTaskRows[0]?.facts.reasoningEffortMap).toBeUndefined();
  expect(data.modelTaskRows[1]?.facts).toMatchObject({
    thinkingRequired: true,
    supportsReasoningEffort: false,
  });
  expect(data.providerRows).toMatchObject([
    { provider: "host", registered: true, catalog: { modelCount: 3 }, discoveryOnly: false },
    { provider: "dynamic", discovery: "runtime", discoveryOnly: true, configuredEndpoint: true },
  ]);
  expect(data.aliasRows).toMatchObject([
    { kind: "catalog", alias: "alternate", api: "other-api" },
    { kind: "model", alias: "short", provider: "host", modelId: "chat" },
    { kind: "auth", alias: "login", baseUrls: ["https://example.org/v1"] },
  ]);
});

it("keeps declared decision reasoning and token limits separate from chat", () => {
  const manifest = {
    id: "demo",
    modelCatalog: {
      providers: {
        host: {
          models: [
            {
              id: "dual",
              reasoning: true,
              compat: {
                defaultThinkingLevel: "off",
                thinkingLevels: ["off", "high"],
                thinkingRequired: false,
                adaptiveThinking: true,
                thinkingLevelLabels: { high: "on", headers: "fixture-private" },
                thinkingFormat: "openai",
                supportsReasoningEffort: true,
                requiresReasoningContentOnAssistantMessages: true,
                codeMode: "capable",
                supportsPromptCacheKey: true,
                supportsLongCacheRetention: false,
                reasoningEffortMap: {
                  off: "none",
                  none: "none",
                  adaptive: "default",
                  high: "medium",
                  headers: "fixture-private",
                },
                supportedReasoningEfforts: ["high"],
                headers: "fixture-private",
              },
              thinkingLevelMap: { off: null, high: "high", headers: "fixture-private" },
              inference: {
                chat: true,
                decision: {
                  protocol: "typed",
                  input: ["text", "image"],
                  reasoning: { modes: ["auto"] },
                  limits: {
                    maxQuestions: 8,
                    maxRequestTokens: 32768,
                    maxStateAndQuestionTokens: 4096,
                    maxInputTokens: 16384,
                    inputTokenScope: "encoded-question",
                    image: {
                      maxBytes: 4096,
                      mimeTypes: ["image/png"],
                      remoteUrls: false,
                      headers: "fixture-private",
                    },
                  },
                },
              },
            },
            {
              id: "decision-only",
              inference: {
                chat: false,
                decision: {
                  protocol: "typed",
                  input: ["text"],
                  reasoning: { modes: ["auto", "off", "on"], default: "off", metadata: true },
                },
              },
            },
          ],
        },
      },
    },
    decisionModels: [
      {
        provider: "local",
        id: "encoder",
        capabilities: {
          maxQuestions: 32,
          maxInputTokens: 512,
          inputTokenScope: "encoded-question",
        },
      },
      {
        provider: "local",
        id: "classifier",
        capabilities: { inputTokenScope: "state-plus-each-criterion" },
      },
    ],
  };
  const { modelTaskRows } = buildInventory("revision", [{ source, manifest }], { coverage: true });
  const [chat, dual, typed, encoder, classifier] = modelTaskRows;
  expect(chat.facts.reasoning).toBe(true);
  expect(chat.facts).toMatchObject({
    defaultThinkingLevel: "off",
    thinkingLevels: ["off", "high"],
    supportedReasoningEfforts: ["high"],
    thinkingRequired: false,
    adaptiveThinking: true,
    thinkingFormat: "openai",
    supportsReasoningEffort: true,
    requiresReasoningContentOnAssistantMessages: true,
    codeMode: "capable",
    supportsPromptCacheKey: true,
    supportsLongCacheRetention: false,
  });
  expect(chat.facts.thinkingLevelLabels).toStrictEqual({ high: "on" });
  expect(chat.facts.reasoningEffortMap).toStrictEqual({
    off: "none",
    none: "none",
    adaptive: "default",
    high: "medium",
  });
  expect(chat.facts.thinkingLevelMap).toStrictEqual({ off: null, high: "high" });
  expect(chat.facts.maxQuestions).toBeUndefined();
  expect(chat.facts.maxRequestTokens).toBeUndefined();
  expect(chat.facts.maxStateAndQuestionTokens).toBeUndefined();
  expect(chat.facts.decisionImage).toBeUndefined();
  expect(chat.facts.decisionReasoning).toBeUndefined();
  expect(chat.facts.maxInputTokens).toBeUndefined();
  expect(chat.facts.inputTokenScope).toBeUndefined();
  expect(dual.facts.reasoning).toBe(true);
  expect(dual.facts.defaultThinkingLevel).toBeUndefined();
  expect(dual.facts.thinkingLevelMap).toBeUndefined();
  expect(dual.facts.thinkingLevels).toBeUndefined();
  for (const field of [
    "thinkingRequired",
    "adaptiveThinking",
    "thinkingLevelLabels",
    "thinkingFormat",
    "supportsReasoningEffort",
    "requiresReasoningContentOnAssistantMessages",
    "reasoningEffortMap",
    "codeMode",
    "supportsPromptCacheKey",
    "supportsLongCacheRetention",
  ]) {
    expect(dual.facts).not.toHaveProperty(field);
  }
  expect(dual.facts.supportedReasoningEfforts).toBeUndefined();
  expect(dual.facts).toMatchObject({
    maxQuestions: 8,
    maxRequestTokens: 32768,
    maxStateAndQuestionTokens: 4096,
  });
  expect(dual.facts.decisionImage).toStrictEqual({
    maxBytes: 4096,
    mimeTypes: ["image/png"],
    remoteUrls: false,
  });
  expect(JSON.stringify(modelTaskRows)).not.toContain("fixture-private");
  expect(dual.facts.decisionReasoning).toStrictEqual({ modes: ["auto"] });
  expect(dual.facts.maxInputTokens).toBe(16384);
  expect(dual.facts.inputTokenScope).toBe("encoded-question");
  expect(typed.facts.maxInputTokens).toBeUndefined();
  expect(typed.facts.inputTokenScope).toBeUndefined();
  expect(typed.facts.reasoning).toBeUndefined();
  expect(typed.facts.decisionReasoning).toStrictEqual({
    modes: ["auto", "off", "on"],
    default: "off",
  });
  expect(encoder.facts.inputTokenScope).toBe("encoded-question");
  expect(encoder.facts.maxInputTokens).toBe(512);
  expect(encoder.facts.maxQuestions).toBe(32);
  expect(encoder.facts.maxRequestTokens).toBeUndefined();
  expect(encoder.facts.maxStateAndQuestionTokens).toBeUndefined();
  expect(encoder.facts.decisionImage).toBeUndefined();
  expect(classifier.facts.maxInputTokens).toBeUndefined();
  expect(classifier.facts.inputTokenScope).toBe("state-plus-each-criterion");
  expect(classifier.facts.decisionReasoning).toBeUndefined();
});

it("keeps standalone declarations and excludes private data from coverage JSON", () => {
  const hidden = "fixture-private";
  const headers = { example: hidden };
  const data = buildInventory(
    "revision",
    [
      {
        source,
        manifest: {
          id: "demo",
          modelCatalog: {
            providers: {
              host: {
                headers,
                apiKey: hidden,
                baseUrl: `https://example.org/?value=${hidden}`,
                models: [{ id: "other", inference: { chat: false }, headers, compat: { headers } }],
              },
            },
          },
          decisionModels: [{ provider: "local", id: "legacy", headers }],
          providerEndpoints: [
            { endpointClass: "sample", baseUrls: [`https://${hidden}@example.org`] },
          ],
        },
      },
      {
        source: "extensions/other/openclaw.plugin.json",
        manifest: {
          id: "other",
          setup: { providers: [{ id: "remote", authMethods: ["local"], envVars: [hidden] }] },
          mediaUnderstandingProviderMetadata: {
            remote: { capabilities: ["audio"], defaultModels: { audio: "transcribe" }, headers },
          },
        },
      },
    ],
    { coverage: true },
  );
  expect(data.modelTaskRows).toMatchObject([
    { modelId: "other", task: "UNKNOWN", baseUrl: "UNKNOWN", wireModelId: "UNKNOWN" },
    { modelId: "legacy", task: "decision" },
  ]);
  expect(data.plugins).toMatchObject([
    { id: "demo" },
    {
      id: "other",
      setupProviders: [{ id: "remote", authMethods: ["local"] }],
      capabilityMetadata: {
        mediaUnderstandingProviderMetadata: { remote: { defaultModels: { audio: "transcribe" } } },
      },
    },
  ]);
  expect(JSON.stringify(data)).not.toMatch(/fixture-private|headers|apiKey|envVars/i);
});
