import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  migrateElevenLabsModelConfig,
  migrateElevenLabsLegacyTalkConfig,
  resolveElevenLabsApiKeyWithProfileFallback,
} from "./config-compat.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("elevenlabs config compat", () => {
  it("moves legacy ElevenLabs model keys to modelId across TTS and Talk", () => {
    const result = migrateElevenLabsModelConfig({
      tts: {
        providers: { elevenlabs: { model: "eleven_v3" } },
        personas: {
          narrator: { providers: { elevenlabs: { model: "eleven_flash_v2" } } },
        },
      },
      agents: {
        entries: {
          reader: { tts: { providers: { elevenlabs: { model: "eleven_turbo_v2" } } } },
        },
      },
      talk: { providers: { elevenlabs: { model: "eleven_multilingual_v2" } } },
    });

    expect(result.config).toEqual({
      tts: {
        providers: { elevenlabs: { modelId: "eleven_v3" } },
        personas: {
          narrator: { providers: { elevenlabs: { modelId: "eleven_flash_v2" } } },
        },
      },
      agents: {
        entries: {
          reader: { tts: { providers: { elevenlabs: { modelId: "eleven_turbo_v2" } } } },
        },
      },
      talk: { providers: { elevenlabs: { modelId: "eleven_multilingual_v2" } } },
    });
    expect(result.changes).toEqual([
      "Moved tts.providers.elevenlabs.model → tts.providers.elevenlabs.modelId.",
      "Moved tts.personas.narrator.providers.elevenlabs.model → tts.personas.narrator.providers.elevenlabs.modelId.",
      "Moved agents.entries.reader.tts.providers.elevenlabs.model → agents.entries.reader.tts.providers.elevenlabs.modelId.",
      "Moved talk.providers.elevenlabs.model → talk.providers.elevenlabs.modelId.",
    ]);
    expect(migrateElevenLabsModelConfig(result.config)).toEqual({
      config: result.config,
      changes: [],
    });
  });

  it("preserves explicit ElevenLabs modelId while removing the legacy model key", () => {
    const result = migrateElevenLabsModelConfig({
      tts: {
        providers: {
          elevenlabs: { model: "eleven_v3", modelId: "eleven_flash_v2" },
        },
      },
    });

    expect(result.config).toEqual({
      tts: { providers: { elevenlabs: { modelId: "eleven_flash_v2" } } },
    });
    expect(result.changes).toEqual([
      "Removed tts.providers.elevenlabs.model because tts.providers.elevenlabs.modelId is already set.",
    ]);
  });

  it("moves legacy talk fields into talk.providers.elevenlabs", () => {
    const result = migrateElevenLabsLegacyTalkConfig({
      talk: {
        providers: { elevenlabs: { voiceId: "existing-voice" } },
        voiceId: "voice-123",
        modelId: "eleven_v3",
        outputFormat: "pcm_44100",
        apiKey: "secret-key", // pragma: allowlist secret
      },
    });

    expect(result.changes).toEqual([
      "Moved talk legacy fields (voiceId, modelId, outputFormat, apiKey) → talk.providers.elevenlabs (filled missing provider fields only).",
    ]);
    expect(result.config).toEqual({
      talk: {
        providers: {
          elevenlabs: {
            voiceId: "existing-voice",
            modelId: "eleven_v3",
            outputFormat: "pcm_44100",
            apiKey: "secret-key", // pragma: allowlist secret
          },
        },
      },
    });
    expect(migrateElevenLabsLegacyTalkConfig(result.config)).toEqual({
      config: result.config,
      changes: [],
    });
  });

  it.each([
    { provider: "custom", providers: { custom: { voiceId: "current" }, other: {} } },
    { provider: undefined, providers: { custom: { voiceId: "current" } } },
  ])("fills only the selected provider's missing fields ($provider)", ({ provider, providers }) => {
    const talk = {
      ...(provider ? { provider } : {}),
      providers,
      voiceId: "legacy",
      voiceAliases: { greeting: "welcome" },
    };
    const migrated = migrateElevenLabsLegacyTalkConfig({ talk });
    expect(migrated.config).toEqual({
      talk: {
        ...(provider ? { provider } : {}),
        providers: {
          ...providers,
          custom: { voiceId: "current", voiceAliases: { greeting: "welcome" } },
        },
      },
    });
    expect(migrateElevenLabsLegacyTalkConfig(migrated.config)).toEqual({
      config: migrated.config,
      changes: [],
    });
  });

  it("preserves ambiguous legacy Talk fields for actionable doctor guidance", () => {
    const config = {
      talk: {
        providers: { acme: { modelId: "acme-model" }, other: { modelId: "other-model" } },
        voiceId: "legacy-voice",
      },
    };
    expect(migrateElevenLabsLegacyTalkConfig(config)).toEqual({
      config,
      changes: [expect.stringContaining("multiple providers")],
    });
  });

  it("reads ELEVENLABS_API_KEY from profile when env is missing", () => {
    vi.stubEnv("ELEVENLABS_API_KEY", undefined);
    const readFileSync = vi
      .spyOn(fs, "readFileSync")
      .mockReturnValue("export ELEVENLABS_API_KEY=profile-key\n");
    vi.spyOn(os, "homedir").mockReturnValue("/tmp/home");

    const value = resolveElevenLabsApiKeyWithProfileFallback();

    expect(value).toBe("profile-key");
    expect(readFileSync).toHaveBeenCalledOnce();
  });

  it("prefers ELEVENLABS_API_KEY env over profile", () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "env-key");
    const readFileSync = vi.spyOn(fs, "readFileSync").mockReturnValue("");

    const value = resolveElevenLabsApiKeyWithProfileFallback();

    expect(value).toBe("env-key");
    expect(readFileSync).not.toHaveBeenCalled();
  });
});
