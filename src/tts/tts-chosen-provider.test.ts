import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTtsTool } from "../agents/tools/tts-tool.js";
import type { OpenClawConfig } from "../config/types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";

const requests: string[] = [];
let state: OpenClawTestState;

function provider(id: string, autoSelectOrder: number, fails: boolean): SpeechProviderPlugin {
  return {
    id,
    label: id,
    autoSelectOrder,
    isConfigured: () => true,
    synthesize: async () => {
      requests.push(id);
      if (fails) {
        throw new Error(`${id} rejected the model`);
      }
      return {
        audioBuffer: Buffer.from("synthetic audio"),
        fileExtension: ".mp3",
        outputFormat: "mp3",
        voiceCompatible: false,
      };
    },
  };
}

async function speak(cfg: OpenClawConfig) {
  const result = await createTtsTool({ config: cfg }).execute("tts", { text: "Lobster check." });
  return result.details as { provider?: string };
}

describe("TTS with a provider the user chose", () => {
  beforeEach(async () => {
    state = await createOpenClawTestState({ layout: "home", prefix: "openclaw-tts-chosen-" });
    vi.stubEnv("OPENCLAW_TTS_PREFS", state.path("tts-prefs.json"));
    requests.length = 0;
    const registry = createTestRegistry([]);
    // The unconfigured provider sorts first, so automatic selection would prefer it.
    registry.speechProviders.push(
      { pluginId: "chosen", source: "test", provider: provider("chosen", 20, true) },
      { pluginId: "other", source: "test", provider: provider("other", 10, false) },
    );
    setActivePluginRegistry(registry);
  });

  afterEach(async () => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.unstubAllEnvs();
    await state.cleanup();
  });

  it("reports the refusal instead of switching to a provider the user never configured", async () => {
    await expect(speak({ tts: { provider: "chosen", providers: { chosen: {} } } })).rejects.toThrow(
      "chosen rejected the model",
    );
    expect(requests).toEqual(["chosen"]);
  });

  it.each([
    ["tts.providers", { provider: "chosen", providers: { chosen: {}, other: {} } }],
    [
      "the active persona",
      {
        persona: "alfred",
        personas: { alfred: { provider: "chosen", providers: { chosen: {}, other: {} } } },
      },
    ],
  ])("falls back to a provider configured in %s", async (_where, tts) => {
    const details = await speak({ tts } as OpenClawConfig);
    expect(details.provider).toBe("other");
    expect(requests).toEqual(["chosen", "other"]);
  });
});
