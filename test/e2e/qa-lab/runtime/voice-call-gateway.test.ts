import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { testing } from "./voice-call-gateway.js";

describe("Voice Call QA Gateway producer", () => {
  it("grants the voice tool and pins classic responses to the session-aware mock provider", () => {
    const config = testing.withVoiceCallConfig({
      config: { tools: { profile: "coding", alsoAllow: ["existing"] } } as OpenClawConfig,
      pluginDir: "/tmp/qa-voice-call-runtime",
      servePort: 12345,
    });

    expect(config.tools).toEqual({ profile: "coding", alsoAllow: ["existing", "voice_call"] });
    expect(config.plugins?.entries?.["voice-call"]?.config).toMatchObject({
      provider: "mock",
      responseModel: "mock-openai/gpt-5.6-luna",
    });
  });
});
