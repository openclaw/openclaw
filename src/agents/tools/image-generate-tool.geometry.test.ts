import { expect, it } from "vitest";
import type { ImageGenerationProvider } from "../../image-generation/provider-types.js";
import { createImageGenerateListActionResult } from "./image-generate-tool.actions.js";

it("lists image geometry by mode and distinguishes model-specific choices", async () => {
  const provider: ImageGenerationProvider = {
    id: "fal",
    defaultModel: "fal-ai/flux/dev",
    models: ["fal-ai/flux/dev"],
    isConfigured: () => true,
    capabilities: {
      generate: { supportsSize: false, supportsAspectRatio: true, supportsResolution: false },
      edit: {
        enabled: true,
        supportsSize: true,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      geometry: {
        sizes: ["1024x1024"],
        sizesByModel: { other: [] },
        aspectRatios: ["1:1"],
        resolutions: ["1K"],
      },
      output: {
        qualities: ["auto"],
        formats: ["png"],
        formatsByModel: { other: ["jpeg"] },
        backgroundsByModel: { other: ["opaque"] },
      },
    },
    generateImage: async () => {
      throw new Error("unexpected generation");
    },
  };
  const list = async () =>
    (await createImageGenerateListActionResult({ providers: [provider] })).content[0]?.text;
  const text = await list();
  expect(text).toContain("sizes (edit only) 1024x1024 (varies by model)");
  expect(text).toContain("aspect ratios (generate only) 1:1");
  expect(text).not.toContain("resolutions 1K");
  expect(text).toContain(
    "qualities auto; formats png (varies by model); backgrounds (varies by model)",
  );
  provider.capabilities.edit.enabled = false;
  expect(await list()).not.toContain("1024x1024");
});
