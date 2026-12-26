import { describe, expect, it } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import {
  buildOpenAICompatibleLiveModels,
  readLiveModelCatalogBooleanField,
  readLiveModelCatalogPositiveSafeIntegerField,
  readLiveModelCatalogStringField,
} from "./provider-catalog-live-normalize.internal.js";

describe("live model catalog primitive fields", () => {
  it("stops reading aliases after the first admitted value, including false", () => {
    const row = {
      primary: false,
      get fallback() {
        throw new Error("later alias must not be read");
      },
    };
    expect(readLiveModelCatalogBooleanField(row, ["primary", "fallback"])).toBe(false);
  });

  it.each<[unknown, string | readonly string[], string | undefined]>([
    [{ primary: "  ", fallback: "  model-id  " }, ["primary", "fallback"], "model-id"],
    [{ value: 42 }, "value", undefined],
    [[{ value: "model-id" }], "value", undefined],
  ])("reads the first nonblank trimmed string from %j", (row, keys, expected) => {
    expect(readLiveModelCatalogStringField(row, keys)).toBe(expected);
  });

  it.each<[unknown, string | readonly string[], number | undefined]>([
    [{ primary: 0, fallback: 8 }, ["primary", "fallback"], 8],
    [{ value: -1 }, "value", undefined],
    [{ value: 1.5 }, "value", undefined],
    [{ value: Number.MAX_SAFE_INTEGER + 1 }, "value", undefined],
    [{ value: "8" }, "value", undefined],
  ])("accepts only positive safe integer fields from %j", (row, keys, expected) => {
    expect(readLiveModelCatalogPositiveSafeIntegerField(row, keys)).toBe(expected);
  });

  it.each<[unknown, string | readonly string[], boolean | undefined]>([
    [{ primary: "false", fallback: false }, ["primary", "fallback"], false],
    [{ value: true }, "value", true],
    [{ value: 1 }, "value", undefined],
  ])("accepts only strict Boolean fields from %j", (row, keys, expected) => {
    expect(readLiveModelCatalogBooleanField(row, keys)).toBe(expected);
  });

  it("preserves advertised audio input modalities across OpenAI-compatible and Mistral live listings", () => {
    const fallback = {
      api: "openai-completions" as const,
      baseUrl: "https://api.example.com/v1",
      models: [
        {
          id: "seeded-voice",
          name: "Seeded Voice",
          reasoning: false,
          input: ["text", "image"] as Array<"text" | "image" | "audio">,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8192,
        },
      ],
    };
    const models = buildOpenAICompatibleLiveModels(
      [
        {
          id: "seeded-voice",
          architecture: { input_modalities: ["text", "image", "audio"] },
        },
        {
          id: "voxtral-small-latest",
          capabilities: { completion_chat: true, audio: true },
        },
        {
          id: "voxtral-transcribe-only",
          capabilities: { completion_chat: false, audio: true, audio_transcription: true },
        },
        {
          id: "omni-cap-object",
          capabilities: { audio_input: { supported: true }, image_input: { supported: true } },
        },
        {
          id: "mistralai/mistral-5-nano",
          modalities: { input: ["text"] },
          capabilities: { audio: true },
        },
      ],
      fallback,
    );
    const byId = new Map(models.map((model) => [model.id, model]));
    expect(byId.get("seeded-voice")?.input).toEqual(["text", "image", "audio"]);
    expect(byId.get("voxtral-small-latest")?.input).toEqual(["text", "audio"]);
    expect(byId.get("voxtral-transcribe-only")?.inference?.chat).toBe(false);
    expect(byId.get("voxtral-transcribe-only")?.input).toEqual(["text"]);
    expect(byId.get("omni-cap-object")?.input).toEqual(["text", "audio"]);
    expect(byId.get("mistralai/mistral-5-nano")?.input).toEqual(["text", "image"]);

    const anthropicModels = buildOpenAICompatibleLiveModels(
      [{ id: "claude-audio", input_modalities: ["text", "image", "audio"] }],
      { api: "anthropic-messages", baseUrl: "https://api.example.com", models: [] },
    );
    expect(anthropicModels[0]?.input).toEqual(["text", "image"]);

    const deniedSeedModels = buildOpenAICompatibleLiveModels(
      [
        {
          id: "seeded-audio",
          capabilities: { audio_input: { supported: false } },
        },
        {
          id: "vendor/claude-v2",
          input_modalities: ["text", "image", "audio"],
        },
      ],
      {
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [
          {
            id: "seeded-audio",
            name: "Seeded Audio",
            reasoning: false,
            input: ["text", "image", "audio"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
          {
            id: "vendor/claude-v1",
            name: "Vendor Claude",
            api: "anthropic-messages",
            reasoning: false,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
    );
    const deniedById = new Map(deniedSeedModels.map((model) => [model.id, model]));
    expect(deniedById.get("seeded-audio")?.input).toEqual(["text", "image"]);
    expect(deniedById.get("seeded-audio")?.inference).toMatchObject({
      chat: true,
      audioInput: false,
    });
    expect(deniedById.get("vendor/claude-v2")?.api).toBe("anthropic-messages");
    expect(deniedById.get("vendor/claude-v2")?.input).toEqual(["text", "image"]);

    const prefixCrossApi = buildOpenAICompatibleLiveModels(
      [
        { id: "vendor/voice-v2", input_modalities: ["text", "audio"] },
        { id: "vendor/voice-v3", input_modalities: ["text"] },
        { id: "vendor/match-v2", input_modalities: ["text", "audio"] },
        { id: "vendor/match-v3" },
      ],
      {
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [
          {
            id: "vendor/voice-v1",
            name: "Vendor Voice Responses",
            api: "openai-responses",
            reasoning: false,
            input: ["text", "audio"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
          {
            id: "vendor/match-v1",
            name: "Vendor Match Completions",
            api: "openai-completions",
            reasoning: false,
            input: ["text", "audio"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
    );
    const prefixById = new Map(prefixCrossApi.map((model) => [model.id, model]));
    expect(prefixById.get("vendor/voice-v2")?.api).toBe("openai-responses");
    expect(prefixById.get("vendor/voice-v2")?.input).toEqual(["text"]);
    expect(prefixById.get("vendor/voice-v3")?.api).toBe("openai-responses");
    expect(prefixById.get("vendor/voice-v3")?.inference?.audioInput).toBeUndefined();
    expect(prefixById.get("vendor/match-v2")?.api).toBe("openai-completions");
    expect(prefixById.get("vendor/match-v2")?.input).toEqual(["text", "audio"]);
    expect(prefixById.get("vendor/match-v3")?.input).toEqual(["text"]);

    for (const policy of [undefined, "account"] as const) {
      const [recovered] = buildOpenAICompatibleLiveModels(
        [{ id: "re-enabled-audio", input_modalities: ["text", "audio"] }],
        {
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          models: [
            {
              id: "re-enabled-audio",
              name: "Re-enabled Audio",
              reasoning: false,
              input: ["text"],
              inference: { chat: true, audioInput: false },
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
        undefined,
        undefined,
        policy,
      );
      expect(recovered?.input).toEqual(["text", "audio"]);
      expect(recovered?.inference?.audioInput).toBeUndefined();

      const [recoveredUnlikely] = buildOpenAICompatibleLiveModels(
        [{ id: "re-enabled-unlikely", input_modalities: ["text", "audio"] }],
        {
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          models: [
            {
              id: "re-enabled-unlikely",
              name: "Re-enabled Unlikely",
              reasoning: false,
              input: ["text"],
              inference: { chat: true, chatEvidence: "unlikely", audioInput: false },
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
        undefined,
        undefined,
        policy,
      );
      expect(recoveredUnlikely?.input).toEqual(["text", "audio"]);
      expect(recoveredUnlikely?.inference).toEqual({ chat: true, chatEvidence: "unlikely" });

      const [mismatchedStaysDenied] = buildOpenAICompatibleLiveModels(
        [{ id: "other-route-denied", input_modalities: ["text", "audio"] }],
        {
          api: "openai-completions",
          baseUrl: "https://a.example/v1",
          models: [
            {
              id: "other-route-denied",
              name: "Other Route Denied",
              baseUrl: "https://b.example/v1",
              reasoning: false,
              input: ["text"],
              inference: { chat: true, audioInput: false },
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
        undefined,
        undefined,
        policy,
      );
      expect(mismatchedStaysDenied?.input).toEqual(["text"]);
      expect(mismatchedStaysDenied?.inference).toEqual({ chat: true, audioInput: false });
    }

    const [exactModalityDenied] = buildOpenAICompatibleLiveModels(
      [{ id: "seeded-text-image", input_modalities: ["text"] }],
      {
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [
          {
            id: "seeded-text-image",
            name: "Seeded Text Image",
            reasoning: false,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
    );
    expect(exactModalityDenied?.input).toEqual(["text", "image"]);
    expect(exactModalityDenied?.inference).toEqual({ chat: true, audioInput: false });

    const [crossEndpointPreserved] = buildOpenAICompatibleLiveModels(
      [{ id: "bifrost/audio-model", input_modalities: ["text"] }],
      {
        api: "openai-completions",
        baseUrl: "https://a.example/v1",
        models: [
          {
            id: "bifrost/audio-model",
            name: "Bifrost Audio",
            baseUrl: "https://b.example/v1",
            reasoning: false,
            input: ["text", "audio"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
    );
    expect(crossEndpointPreserved?.input).toEqual(["text", "audio"]);
    expect(crossEndpointPreserved?.inference?.audioInput).toBeUndefined();

    const [accountCrossEndpointPreservedAudio] = buildOpenAICompatibleLiveModels(
      [{ id: "account/audio-model", input_modalities: ["text"] }],
      {
        api: "openai-completions",
        baseUrl: "https://a.example/v1",
        models: [
          {
            id: "account/audio-model",
            name: "Account Audio",
            baseUrl: "https://b.example/v1",
            reasoning: false,
            input: ["text", "audio"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
      undefined,
      undefined,
      "account",
    );
    expect(accountCrossEndpointPreservedAudio?.input).toEqual(["text", "audio"]);
    expect(accountCrossEndpointPreservedAudio?.inference?.audioInput).toBeUndefined();

    const [accountCrossEndpointNoGrant] = buildOpenAICompatibleLiveModels(
      [{ id: "account/text-model", input_modalities: ["text", "audio"] }],
      {
        api: "openai-completions",
        baseUrl: "https://a.example/v1",
        models: [
          {
            id: "account/text-model",
            name: "Account Text",
            baseUrl: "https://b.example/v1",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
      undefined,
      undefined,
      "account",
    );
    expect(accountCrossEndpointNoGrant?.input).toEqual(["text"]);

    const [azureDistinctResource] = buildOpenAICompatibleLiveModels(
      [{ id: "azure-audio-model", input_modalities: ["text"] }],
      {
        api: "azure-openai-responses",
        baseUrl: "https://a.openai.azure.com/openai/v1",
        models: [
          {
            id: "azure-audio-model",
            name: "Azure Audio",
            api: "azure-openai-responses",
            baseUrl: "https://b.openai.azure.com/openai/v1",
            reasoning: false,
            input: ["text", "audio"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
    );
    expect(azureDistinctResource?.input).toEqual(["text", "audio"]);
    expect(azureDistinctResource?.inference?.audioInput).toBeUndefined();

    const explicitChatAudio = {
      id: "chat-evidence-diff",
      capabilities: { completion_chat: true },
      input_modalities: ["text", "audio"],
    };
    const unspecifiedChatDenied = {
      id: "chat-evidence-diff",
      capabilities: { audio_input: { supported: false } },
    };
    for (const pair of [
      [explicitChatAudio, unspecifiedChatDenied],
      [unspecifiedChatDenied, explicitChatAudio],
    ]) {
      const [reconciled] = buildOpenAICompatibleLiveModels(
        pair,
        { api: "openai-completions", baseUrl: "https://proxy.example.com/v1", models: [] },
        undefined,
        undefined,
        "account",
      );
      expect(reconciled?.input).toEqual(["text"]);
      expect(reconciled?.inference).toMatchObject({ chat: true, audioInput: false });
    }

    const interveningEmbedding = {
      id: "chat-evidence-diff",
      type: "embedding",
      capabilities: { completion_chat: false },
    };
    for (const policy of [undefined, "account"] as const) {
      for (const rows of [
        [unspecifiedChatDenied, interveningEmbedding, explicitChatAudio],
        [explicitChatAudio, interveningEmbedding, unspecifiedChatDenied],
      ]) {
        const [reconciled] = buildOpenAICompatibleLiveModels(
          rows,
          { api: "openai-completions", baseUrl: "https://proxy.example.com/v1", models: [] },
          undefined,
          undefined,
          policy,
        );
        expect(reconciled?.input).toEqual(["text"]);
        expect(reconciled?.inference).toMatchObject({ chat: true, audioInput: false });
      }
      for (const rows of [
        [explicitChatAudio, interveningEmbedding],
        [interveningEmbedding, explicitChatAudio],
      ]) {
        const [reconciled] = buildOpenAICompatibleLiveModels(
          rows,
          { api: "openai-completions", baseUrl: "https://proxy.example.com/v1", models: [] },
          undefined,
          undefined,
          policy,
        );
        expect(reconciled?.input).toEqual(["text", "audio"]);
        expect(reconciled?.inference?.chat).not.toBe(false);
      }
      const bareAudio = { id: "vendor/voice", input_modalities: ["text", "audio"] };
      const disabledChat = { id: "vendor/voice", capabilities: { completion_chat: false } };
      for (const rows of [
        [bareAudio, disabledChat],
        [disabledChat, bareAudio],
      ]) {
        const [reconciled] = buildOpenAICompatibleLiveModels(
          rows,
          { api: "openai-completions", baseUrl: "https://proxy.example.com/v1", models: [] },
          undefined,
          undefined,
          policy,
        );
        expect(reconciled?.inference?.chat).toBe(false);
        expect(reconciled?.input).toEqual(["text"]);
      }
    }

    const acceptedAudio = {
      id: "gated/audio-model",
      endpoint: "chat",
      input_modalities: ["text", "audio"],
    };
    const rejectedText = {
      id: "gated/audio-model",
      endpoint: "unsupported",
      input_modalities: ["text"],
    };
    for (const rows of [
      [acceptedAudio, rejectedText],
      [rejectedText, acceptedAudio],
    ]) {
      const [model] = buildOpenAICompatibleLiveModels(
        rows,
        { api: "openai-completions", baseUrl: "https://api.example.com/v1", models: [] },
        ({ record }) => record.endpoint === "chat",
      );
      expect(model?.input).toEqual(["text", "audio"]);
      expect(model?.inference?.audioInput).toBeUndefined();
    }

    const acceptedUnspecified = { id: "gated/text-model", endpoint: "chat" };
    const rejectedAudio = {
      id: "gated/text-model",
      endpoint: "unsupported",
      input_modalities: ["text", "audio"],
    };
    for (const rows of [
      [acceptedUnspecified, rejectedAudio],
      [rejectedAudio, acceptedUnspecified],
    ]) {
      const [model] = buildOpenAICompatibleLiveModels(
        rows,
        { api: "openai-completions", baseUrl: "https://api.example.com/v1", models: [] },
        ({ record }) => record.endpoint === "chat",
      );
      expect(model?.input).toEqual(["text"]);
    }

    const ordinaryDenied = {
      id: "opencode/unknown-dup",
      capabilities: { audio_input: { supported: false } },
    };
    const ordinaryAudio = {
      id: "opencode/unknown-dup",
      input_modalities: ["text", "audio"],
    };
    for (const pair of [
      [ordinaryDenied, ordinaryAudio],
      [ordinaryAudio, ordinaryDenied],
    ]) {
      const [reconciled] = buildOpenAICompatibleLiveModels(pair, {
        api: "openai-completions",
        baseUrl: "https://opencode.ai/zen/v1",
        models: [],
      });
      expect(reconciled?.input).toEqual(["text"]);
      expect(reconciled?.inference).toMatchObject({ chat: true, audioInput: false });
    }

    const ordinaryGrant = {
      id: "opencode/unknown-grant",
      capabilities: { completion_chat: true },
      input_modalities: ["text", "audio"],
    };
    const ordinaryOmitted = {
      id: "opencode/unknown-grant",
      capabilities: { completion_chat: true },
    };
    for (const pair of [
      [ordinaryGrant, ordinaryOmitted],
      [ordinaryOmitted, ordinaryGrant],
    ]) {
      const [reconciled] = buildOpenAICompatibleLiveModels(pair, {
        api: "openai-completions",
        baseUrl: "https://opencode.ai/zen/v1",
        models: [],
      });
      expect(reconciled?.input).toEqual(["text", "audio"]);
    }

    const peerConflicted = buildOpenAICompatibleLiveModels(
      [
        {
          id: "shared-proxy-model",
          context_window: 32_000,
          input_modalities: ["text", "image", "audio"],
        },
        {
          id: "shared-proxy-model",
          context_window: 128_000,
          capabilities: { audio_input: { supported: false } },
        },
      ],
      { api: "openai-completions", baseUrl: "https://proxy.example.com/v1", models: [] },
      undefined,
      undefined,
      "account",
    );
    expect(peerConflicted[0]?.input).toEqual(["text", "image"]);
    expect(peerConflicted[0]?.inference).toMatchObject({ chat: true, audioInput: false });

    const mixedArrayCapabilities = buildOpenAICompatibleLiveModels(
      [
        {
          id: "mixed-proxy-model",
          context_window: 32_000,
          mode: "embedding",
          capabilities: ["completion_chat"],
          input_modalities: ["text", "image", "audio"],
        },
        {
          id: "mixed-proxy-model",
          context_window: 128_000,
          capabilities: ["completion_chat"],
          input_modalities: ["text"],
        },
      ],
      { api: "openai-completions", baseUrl: "https://proxy.example.com/v1", models: [] },
      undefined,
      undefined,
      "account",
    );
    expect(mixedArrayCapabilities[0]?.input).toEqual(["text", "image"]);
    expect(mixedArrayCapabilities[0]?.inference).toMatchObject({ chat: true, audioInput: false });

    const sparseConfigured = [
      { id: "sparse-audio", name: "Sparse Audio" },
      { id: "sparse-denied", name: "Sparse Denied" },
      { id: "sparse-plain", name: "Sparse Plain" },
    ] as unknown as ModelDefinitionConfig[];
    for (const deniedRows of [
      [
        { id: "sparse-denied", input_modalities: ["text", "audio"] },
        { id: "sparse-denied", capabilities: { audio_input: { supported: false } } },
      ],
      [
        { id: "sparse-denied", capabilities: { audio_input: { supported: false } } },
        { id: "sparse-denied", input_modalities: ["text", "audio"] },
      ],
      [
        { id: "sparse-denied" },
        { id: "sparse-denied", capabilities: { audio_input: { supported: false } } },
      ],
      [
        { id: "sparse-denied", capabilities: { audio_input: { supported: false } } },
        { id: "sparse-denied" },
      ],
    ]) {
      const reconciled = buildOpenAICompatibleLiveModels(
        [
          { id: "sparse-audio", input_modalities: ["text", "audio"] },
          ...deniedRows,
          { id: "sparse-plain" },
        ],
        {
          api: "openai-completions",
          baseUrl: "https://proxy.example.com/v1",
          models: sparseConfigured,
        },
      );
      const reconciledById = new Map(reconciled.map((model) => [model.id, model]));
      expect(reconciledById.get("sparse-audio")?.input).toEqual(["text", "audio"]);
      expect(reconciledById.get("sparse-audio")?.inference).toBeUndefined();
      expect(reconciledById.get("sparse-denied")?.input).toBeUndefined();
      expect(reconciledById.get("sparse-denied")?.inference).toEqual({
        chat: true,
        audioInput: false,
      });
      expect(reconciledById.get("sparse-plain")?.input).toBeUndefined();
      expect(reconciledById.get("sparse-plain")?.inference).toBeUndefined();
    }
  });
});
