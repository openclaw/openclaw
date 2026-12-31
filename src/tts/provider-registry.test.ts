import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { createSpeechProviderRegistry } from "./provider-registry-core.js";
import { speechProvider as provider } from "./speech-provider.test-support.js";
import {
  resolvePreparedTtsProvider,
  resolveTtsProviderAsync,
  resolveTtsProviderOrder,
} from "./tts-provider-resolution.js";
import { resolveTtsConfig, type TtsUserPrefs } from "./tts-settings.js";

const mocks = vi.hoisted(() => ({
  canonicalizeSpeechProviderId: vi.fn((providerId: string | undefined) => {
    const normalized = providerId?.trim().toLowerCase();
    return normalized === "edge" ? "microsoft" : normalized || undefined;
  }),
  getSpeechProvider: vi.fn(),
  listSpeechProviders: vi.fn(),
}));

vi.mock("./provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./provider-registry.js")>()),
  canonicalizeSpeechProviderId: mocks.canonicalizeSpeechProviderId,
  getSpeechProvider: mocks.getSpeechProvider,
  listSpeechProviders: mocks.listSpeechProviders,
}));

describe("speech provider registry", () => {
  const select = (
    cfg: OpenClawConfig,
    prefs: TtsUserPrefs,
    providers: readonly SpeechProviderPlugin[],
  ) => {
    mocks.listSpeechProviders.mockReturnValue(providers);
    return resolveTtsProviderAsync(resolveTtsConfig(cfg), "/unused", undefined, prefs);
  };
  const personaCfg = (extra: OpenClawConfig["tts"] = {}) =>
    ({
      tts: { persona: "p", personas: { p: { provider: "persona-provider" } }, ...extra },
    }) as OpenClawConfig;
  it("resolves deterministic fallback order and aliases from a supplied provider inventory", () => {
    const inventory = [
      provider("openai", { aliases: ["oai"], autoSelectOrder: 5 }),
      provider("google", { autoSelectOrder: 1 }),
      provider("azure", { autoSelectOrder: 1 }),
      provider("elevenlabs", { autoSelectOrder: 3 }),
    ];

    const order = resolveTtsProviderOrder(" OAI ", undefined, inventory);
    expect(order).toEqual(["openai", "azure", "google", "elevenlabs"]);
  });

  it("preserves explicit selection", async () => {
    mocks.canonicalizeSpeechProviderId.mockReturnValueOnce("openai");
    expect(
      await select({}, { tts: { provider: "oai" } }, [provider("openai", { aliases: ["oai"] })]),
    ).toBe("openai");
    expect(await select({ tts: { provider: "custom" } }, {}, [])).toBe("custom");
  });

  it("keeps persona selection conditional on provider availability", async () => {
    mocks.getSpeechProvider.mockReturnValueOnce(provider("persona-provider"));

    expect(await select(personaCfg(), {}, [])).toBe("persona-provider");
    expect(await select(personaCfg(), {}, [provider("fallback")])).toBe("fallback");
  });

  it("falls through an unregistered persona to tts.provider", async () => {
    const cfg = personaCfg({ provider: "custom" });
    const ready = provider("ready", { isConfigured: () => true });
    mocks.getSpeechProvider.mockReturnValue(undefined);

    expect(await select(cfg, {}, [ready])).toBe("custom");
  });

  it("selects providers through async availability and observes subsequent changes", async () => {
    let configured = true;
    let fallbackConfigured = true;
    const isConfigured = vi.fn(() => {
      throw new Error("sync availability must not run");
    });
    const first = provider("first", {
      autoSelectOrder: 1,
      isConfigured,
      resolveConfig: () => ({ apiKey: "fixture-key" }),
      isConfiguredAsync: async ({ providerConfig }) =>
        configured && providerConfig.apiKey === "fixture-key",
    });
    const fallback = provider("fallback", {
      autoSelectOrder: 2,
      models: ["voice"],
      isConfigured: ({ providerConfig }) =>
        fallbackConfigured || providerConfig.apiKey === "persona-key",
    });
    const availableProviders = [first, fallback];
    const config = resolveTtsConfig({});
    const registry = createSpeechProviderRegistry({
      getProvider: (id) => availableProviders.find((entry) => entry.id === id),
      listProviders: () => availableProviders,
    });

    expect(await resolveTtsProviderAsync(config, "/unused", registry, {})).toBe("first");
    configured = false;
    expect(await resolveTtsProviderAsync(config, "/unused", registry, {})).toBe("fallback");
    configured = true;
    const fallbackOnly = resolveTtsConfig({
      agents: { defaults: { voiceModel: { fallbacks: ["fallback/voice"] } } },
    });
    expect(await resolveTtsProviderAsync(fallbackOnly, "/unused", registry, {})).toBe("fallback");
    fallbackConfigured = false;
    expect(await resolveTtsProviderAsync(fallbackOnly, "/unused", registry, {})).toBe("first");
    const personaConfig = {
      ...fallbackOnly.sourceConfig,
      tts: {
        persona: "narrator",
        personas: { narrator: { providers: { fallback: { apiKey: "persona-key" } } } },
      },
    };
    expect(
      await resolveTtsProviderAsync(resolveTtsConfig(personaConfig), "/unused", registry, {}),
    ).toBe("fallback");
    expect(await select(personaConfig, {}, availableProviders)).toBe("fallback");
    for (const [binding, expected] of [
      [undefined, "fallback"],
      [{}, "first"],
    ] as const) {
      const strictPersona = resolveTtsConfig({
        ...fallbackOnly.sourceConfig,
        tts: {
          persona: "narrator",
          personas: {
            narrator: {
              fallbackPolicy: "fail",
              providers: { fallback: {}, ...(binding ? { first: binding } : {}) },
            },
          },
        },
      });
      expect
        .soft(await resolveTtsProviderAsync(strictPersona, "/unused", registry, {}))
        .toBe(expected);
      await expect
        .soft(
          resolvePreparedTtsProvider({
            config: strictPersona,
            prefs: {},
            providers: availableProviders,
            configuredByProvider: new Map([
              ["first", true],
              ["fallback", true],
            ]),
          }),
        )
        .resolves.toBe(expected);
    }
    const explicit = resolveTtsConfig({
      agents: { defaults: { voiceModel: { primary: "fallback/voice" } } },
    });
    expect(await resolveTtsProviderAsync(explicit, "/unused", registry, {})).toBe("fallback");
  });

  it.each([
    { name: "missing", binding: undefined, extraProbes: 0 },
    { name: "empty", binding: {}, extraProbes: 0 },
    { name: "applied", binding: { apiKey: "persona-key" }, extraProbes: 1 },
  ])("reuses prepared readiness with a $name persona binding", async ({ binding, extraProbes }) => {
    const probe = vi.fn<SpeechProviderPlugin["isConfigured"]>(
      ({ providerConfig }) => extraProbes === 0 || providerConfig.apiKey === "persona-key",
    );
    const providers = [
      provider("first", { models: ["voice"], isConfigured: () => false }),
      provider("later", { models: ["voice"], isConfigured: probe }),
    ];
    const config = resolveTtsConfig({
      agents: { defaults: { voiceModel: { fallbacks: ["first/voice", "later/voice"] } } },
      tts: {
        persona: "narrator",
        personas: {
          narrator: {
            providers: {
              first: { voiceId: "first-voice" },
              ...(binding ? { later: binding } : {}),
            },
          },
        },
      },
    });
    await expect(
      resolvePreparedTtsProvider({
        config,
        prefs: {},
        providers,
        configuredByProvider: new Map([
          ["first", false],
          ["later", extraProbes === 0],
        ]),
      }),
    ).resolves.toBe("later");
    expect(probe).toHaveBeenCalledTimes(extraProbes);
  });

  it("orders normalized speech-eligible providers once for status", () => {
    const inventory = [
      provider("google", { autoSelectOrder: 50, models: ["google-speech"] }),
      provider("openai", { autoSelectOrder: 10, models: ["gpt-4o-mini-tts"] }),
      provider("elevenlabs", {
        autoSelectOrder: 20,
        models: ["eleven_multilingual_v2", "eleven_flash_v2"],
        parseDirectiveToken: ({ value }) => ({
          handled: true,
          overrides: {
            modelId:
              value === "eleven_monolingual_v1" ? "eleven_multilingual_v2" : "eleven_flash_v2",
          },
        }),
      }),
    ];
    const voiceModel = {
      primary: "google/google-speech",
      fallbacks: [
        "openai/gpt-4o-transcribe",
        "elevenlabs/eleven_monolingual_v1",
        "elevenlabs/eleven_turbo_v2",
      ],
    };
    const cfg = { agents: { defaults: { voiceModel } } };
    expect(resolveTtsProviderOrder("google", cfg, inventory)).toEqual([
      "google",
      "elevenlabs",
      "openai",
    ]);
  });

  it("canonicalizes a voice-model alias omitted from the supplied inventory", () => {
    const inventory = [provider("openai")];
    const cfg = {
      agents: { defaults: { voiceModel: { primary: "edge/edge-tts" } } },
    } as OpenClawConfig;

    expect(resolveTtsProviderOrder("openai", cfg, inventory)).toEqual(["openai", "microsoft"]);
  });
});
