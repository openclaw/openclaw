import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";

describe("orvado plugin registration", () => {
  it("registers the Orvado LLM, image, and video providers", () => {
    const captured = capturePluginRegistration(plugin);

    expect(captured.providers).toHaveLength(1);
    expect(captured.providers[0]).toMatchObject({
      id: "orvado",
      label: "Orvado",
      docsPath: "/providers/orvado",
      envVars: ["ORVADO_API_KEY"],
    });
    expect(captured.providers[0]?.auth.map((method) => method.id)).toEqual(["api-key"]);

    expect(captured.imageGenerationProviders).toHaveLength(1);
    expect(captured.imageGenerationProviders[0]).toMatchObject({
      id: "orvado",
      label: "Orvado",
      defaultModel: "gpt-image-2.6-sunburst",
    });
    expect(captured.imageGenerationProviders[0]?.models).toEqual(
      expect.arrayContaining([
        "gpt-image-2.6-sunburst",
        "gpt-image-2.6-flare",
        "gpt-image-2.5-sunburst",
        "gpt-image-2.5-flare",
        "nano-banana-3",
        "nano-banana-pro",
        "nano-banana-2.1",
        "nano-banana-2",
        "nano-banana-2-lite",
      ]),
    );

    expect(captured.videoGenerationProviders).toHaveLength(1);
    expect(captured.videoGenerationProviders[0]).toMatchObject({
      id: "orvado",
      label: "Orvado",
      defaultModel: "kling-4.0",
    });
    expect(captured.videoGenerationProviders[0]?.models).toEqual(
      expect.arrayContaining([
        "kling-4.0",
        "kling-4.0-flash",
        "kling-4.5-preview",
        "kling-4.5-multi",
        "seedance-2.6",
        "seedance-2.6-flash",
        "seedance-2.5",
        "seedance-2.0",
        "seedance-2.0-fast",
        "seedance-2.0-mini",
        "magi-2",
        "runway-gen-4.5",
        "runway-gen-4-turbo",
      ]),
    );
  });
});
