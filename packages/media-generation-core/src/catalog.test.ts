import { describe, expect, it } from "vitest";
import { synthesizeMediaGenerationCatalogEntries } from "./catalog.js";

describe("media-generation catalog", () => {
  it("synthesizes unique static rows with a trimmed default model", () => {
    const capabilities = { generate: { enabled: true } };

    const rows = synthesizeMediaGenerationCatalogEntries({
      kind: "image_generation",
      provider: {
        id: "example",
        label: "Example",
        defaultModel: " default-image ",
        models: [" alternate-image ", "default-image", "alternate-image", "  "],
        capabilities,
      },
    });

    const metadata = {
      kind: "image_generation",
      provider: "example",
      label: "Example",
      source: "static",
      capabilities,
    };
    expect(rows).toEqual([
      { ...metadata, model: "default-image", default: true },
      { ...metadata, model: "alternate-image" },
    ]);
  });

  it("uses per-model labels, capabilities, and modes when provided", () => {
    type VideoCapabilities = {
      generate?: { maxVideos: number };
      imageToVideo?: { enabled: boolean; maxInputImages: number };
    };
    const providerCapabilities: VideoCapabilities = {
      generate: { maxVideos: 1 },
    };
    const alternateCapabilities: VideoCapabilities = {
      imageToVideo: { enabled: true, maxInputImages: 1 },
    };

    const rows = synthesizeMediaGenerationCatalogEntries({
      kind: "video_generation",
      provider: {
        id: "example",
        label: "Example",
        defaultModel: "default-video",
        models: ["default-video", "image-video"],
        capabilities: providerCapabilities,
        catalogByModel: {
          "image-video": {
            label: "Image Video",
            capabilities: alternateCapabilities,
            modes: ["imageToVideo"],
          },
        },
      },
      modes: ["generate"],
    });

    expect(rows).toEqual([
      expect.objectContaining({
        model: "default-video",
        label: "Example",
        capabilities: providerCapabilities,
        modes: ["generate"],
      }),
      expect.objectContaining({
        model: "image-video",
        label: "Image Video",
        capabilities: alternateCapabilities,
        modes: ["imageToVideo"],
      }),
    ]);
  });

  it("derives each row's modes from its own capabilities unless explicitly restricted", () => {
    const rows = synthesizeMediaGenerationCatalogEntries({
      kind: "image_generation",
      provider: {
        id: "example",
        models: ["base", "editable", "restricted", "disabled"],
        capabilities: { edit: false },
        capabilitiesByModel: {
          editable: { edit: true },
          restricted: { edit: true },
          disabled: { edit: true },
        },
        catalogByModel: {
          restricted: { capabilities: { edit: false } },
          disabled: { modes: [] },
        },
      },
      modes: ["generate", "edit"],
      modesFromCapabilities: (capabilities) =>
        capabilities.edit ? ["generate", "edit"] : ["generate"],
    });

    expect(rows.map((entry) => entry.modes)).toEqual([
      ["generate"],
      ["generate", "edit"],
      ["generate"],
      [],
    ]);
  });

  it("synthesizes per-model capabilities from capabilitiesByModel with catalogByModel precedence", () => {
    type ImageCapabilities = {
      generate: { maxCount: number; supportsSize?: boolean };
      edit: { enabled: boolean; maxInputImages?: number };
    };
    const defaultCaps: ImageCapabilities = {
      generate: { maxCount: 9, supportsSize: false },
      edit: { enabled: true, maxInputImages: 1 },
    };
    const h3Caps: ImageCapabilities = {
      generate: { maxCount: 10, supportsSize: true },
      edit: { enabled: true, maxInputImages: 16 },
    };
    const catalogCaps: ImageCapabilities = {
      generate: { maxCount: 4, supportsSize: true },
      edit: { enabled: true, maxInputImages: 4 },
    };

    const rows = synthesizeMediaGenerationCatalogEntries({
      kind: "image_generation",
      provider: {
        id: "minimax",
        defaultModel: "image-01",
        models: ["image-01", "MiniMax-H3-Image", "catalog-override"],
        capabilities: defaultCaps,
        capabilitiesByModel: {
          "MiniMax-H3-Image": h3Caps,
          "catalog-override": h3Caps,
        },
        catalogByModel: {
          "catalog-override": { capabilities: catalogCaps },
        },
      },
      modes: ["generate", "edit"],
    });

    expect(rows).toEqual([
      expect.objectContaining({ model: "image-01", capabilities: defaultCaps }),
      expect.objectContaining({ model: "MiniMax-H3-Image", capabilities: h3Caps }),
      expect.objectContaining({ model: "catalog-override", capabilities: catalogCaps }),
    ]);
  });
});
