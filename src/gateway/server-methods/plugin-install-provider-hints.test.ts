import { afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import {
  clearActiveRuntimeWebToolsMetadata,
  setActiveRuntimeWebToolsMetadata,
} from "../../secrets/runtime-web-tools-state.js";
import { resolvePluginInstallProviderHints } from "./plugin-install-provider-hints.js";

const pluginId = "studio-tools";
const metadata = createPluginMetadataSnapshotFixture({
  plugins: [
    {
      id: pluginId,
      origin: "global",
      contracts: {
        imageGenerationProviders: ["canvas"],
        videoGenerationProviders: ["film"],
        musicGenerationProviders: ["band"],
        speechProviders: ["voice"],
        webFetchProviders: ["reader"],
      },
    },
    { id: "search-only", origin: "global", contracts: { webSearchProviders: ["elsewhere"] } },
  ],
});
const config: OpenClawConfig = {
  plugins: { entries: { [pluginId]: { enabled: true }, "search-only": { enabled: true } } },
};

afterEach(clearActiveRuntimeWebToolsMetadata);

it("reports only the installed plugin's configured routes without promoting a fallback or assuming readiness", () => {
  const hints = resolvePluginInstallProviderHints({
    metadata,
    pluginId,
    config: {
      ...config,
      agents: {
        defaults: {
          mediaModels: {
            image: "canvas/v1",
            video: { primary: "existing/v1", fallbacks: ["film/v2"] },
            music: { fallbacks: ["other/m1"] },
          },
        },
      },
      tts: { provider: "existing-voice" },
      tools: { web: { fetch: { enabled: false, provider: "reader" } } },
    },
  });
  expect(hints).toEqual([
    expect.stringMatching(
      /image_generate providers: canvas.*Primary: canvas\/v1.*no selection change needed/,
    ),
    expect.stringMatching(
      /video_generate providers: film.*Primary: existing\/v1.*Fallbacks: film\/v2.*Already named in the fallback list/,
    ),
    expect.stringMatching(
      /music_generate providers: band.*No primary.*Fallbacks: other\/m1.*per-call model/,
    ),
    expect.stringMatching(
      /Text-to-speech providers: voice.*Global tts.provider: existing-voice.*Preferences or personas/,
    ),
    expect.stringMatching(
      /web_fetch fallback providers: reader.*web_fetch is disabled.*tools.web.fetch.provider: reader/,
    ),
  ]);
});

it("does not claim an automatic default without published selection evidence", () => {
  const hints = () => resolvePluginInstallProviderHints({ metadata, pluginId, config });
  expect(hints()).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /video_generate providers: film.*No primary or fallbacks.*may be auto-detected/,
      ),
      expect.stringContaining("No global tts.provider is set"),
      expect.stringContaining("No explicit fallback"),
    ]),
  );
  setActiveRuntimeWebToolsMetadata({
    fetch: { providerSource: "auto-detect", selectedProvider: "reader", diagnostics: [] },
    search: { providerSource: "none", diagnostics: [] },
    diagnostics: [],
  });
  expect(hints()).toContain(
    "web_fetch fallback providers: reader. Current auto-detected fallback: reader.",
  );
  expect(
    resolvePluginInstallProviderHints({
      metadata,
      pluginId,
      config: { ...config, tools: { web: { fetch: { provider: "explicit" } } } },
    }),
  ).toContain("web_fetch fallback providers: reader. tools.web.fetch.provider: explicit.");
});

it("ignores disabled, unknown, and search-only plugins", () => {
  expect(
    resolvePluginInstallProviderHints({
      metadata,
      pluginId,
      config: { plugins: { deny: [pluginId] } },
    }),
  ).toEqual([]);
  for (const id of ["unknown", "search-only"]) {
    expect(resolvePluginInstallProviderHints({ metadata, pluginId: id, config })).toEqual([]);
  }
});
