import { describe, expect, it } from "vitest";
import { resolveEffectiveMediaEntryCapabilities } from "./entry-capabilities.js";
import { buildMediaUnderstandingCapabilityRegistry } from "./provider-capability-registry.js";
import type {
  MediaUnderstandingCapability,
  MediaUnderstandingCapabilityRegistry,
} from "./types.js";

describe("shared media entry capability inference", () => {
  const capabilities: MediaUnderstandingCapability[] = ["audio", "image"];
  it.each([
    { sharedEntryCapabilities: undefined, expected: ["audio", "image"] },
    { sharedEntryCapabilities: [], expected: [] },
    {
      sharedEntryCapabilities: ["image", "video"] as MediaUnderstandingCapability[],
      expected: ["image"],
    },
  ])(
    "narrows shared metadata $sharedEntryCapabilities against effective capabilities",
    ({ sharedEntryCapabilities, expected }) => {
      const providerRegistry: MediaUnderstandingCapabilityRegistry = new Map([
        ["acme", { capabilities, sharedEntryCapabilities }],
      ]);
      expect(
        resolveEffectiveMediaEntryCapabilities({ entry: { provider: "acme" }, providerRegistry }),
      ).toEqual(expected);
      expect(
        resolveEffectiveMediaEntryCapabilities({
          entry: { provider: "acme", capabilities: ["video"] },
          providerRegistry,
        }),
      ).toEqual(["video"]);
      expect(
        resolveEffectiveMediaEntryCapabilities({
          entry: { provider: "acme", type: "cli", command: "fixture" },
          providerRegistry,
        }),
      ).toBeUndefined();
    },
  );

  it("uses the bundled google-vertex provider for audio only when the entry is tagged", () => {
    const entry = { provider: "google-vertex", model: "gemini-2.5-flash" };
    const providerRegistry = buildMediaUnderstandingCapabilityRegistry({
      tools: { media: { models: [entry] } },
    });
    expect(providerRegistry.get("google-vertex")?.capabilities).toContain("audio");
    expect(resolveEffectiveMediaEntryCapabilities({ entry, providerRegistry })).not.toContain(
      "audio",
    );
    expect(
      resolveEffectiveMediaEntryCapabilities({
        entry: { ...entry, capabilities: ["audio"] },
        providerRegistry,
      }),
    ).toEqual(["audio"]);
  });

  it("does not grant runtime aliases shared inference or metadata without effective capability", () => {
    const providerRegistry: MediaUnderstandingCapabilityRegistry = new Map([
      ["acme", { sharedEntryCapabilities: ["image"] }],
    ]);
    expect(
      resolveEffectiveMediaEntryCapabilities({ entry: { provider: "acme" }, providerRegistry }),
    ).toEqual([]);
    expect(
      resolveEffectiveMediaEntryCapabilities({
        entry: { provider: "acme-alias" },
        providerRegistry,
      }),
    ).toBeUndefined();
  });
});
