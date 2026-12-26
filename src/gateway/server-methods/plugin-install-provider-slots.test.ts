import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { planInstalledProviderSlots } from "./plugin-install-provider-slots.js";

const ready = vi.hoisted(() => ({ value: true, missingFor: "", second: false }));
vi.mock("../../plugins/capability-provider-runtime.js", async (original) => {
  const isConfiguredAsync = async ({ agentDir }: { agentDir?: string }) =>
    ready.value && agentDir !== ready.missingFor;
  const providers: Record<string, object[]> = {
    imageGenerationProviders: [
      { id: "canvas", defaultModel: "v1", isConfiguredAsync },
      { id: "sketch", defaultModel: "s1", isConfiguredAsync: async () => ready.second },
    ],
    videoGenerationProviders: [{ id: "film", defaultModel: "v3", isConfiguredAsync }],
    musicGenerationProviders: [{ id: "band", defaultModel: "m1", isConfiguredAsync }],
    speechProviders: [{ id: "voice" }],
  };
  return {
    ...(await original<typeof import("../../plugins/capability-provider-runtime.js")>()),
    resolvePluginCapabilityProviders: ({ key }: { key: string }) => providers[key] ?? [],
  };
});
vi.mock("../../tts/tts.js", async (original) => ({
  ...(await original<typeof import("../../tts/tts.js")>()),
  resolveTtsConfig: () => ({}),
  isTtsProviderConfiguredAsync: async () => ready.value,
}));
vi.mock("../../web-fetch/runtime.js", async (original) => ({
  ...(await original<typeof import("../../web-fetch/runtime.js")>()),
  listWebFetchProviders: () => [
    { id: "reader", pluginId: "studio-tools" },
    { id: "elsewhere", pluginId: "other" },
  ],
  isWebFetchProviderConfigured: () => ready.value,
}));

const pluginId = "studio-tools";
const metadata = createPluginMetadataSnapshotFixture({
  plugins: [
    {
      id: pluginId,
      origin: "global",
      contracts: {
        imageGenerationProviders: ["canvas", "sketch"],
        videoGenerationProviders: ["film"],
        musicGenerationProviders: ["band"],
        speechProviders: ["voice"],
        webFetchProviders: ["reader"],
      },
    },
  ],
});
const enabled: OpenClawConfig = { plugins: { entries: { [pluginId]: { enabled: true } } } };
const existing: OpenClawConfig = {
  ...enabled,
  agents: {
    defaults: {
      mediaModels: {
        image: "existing/v1",
        video: { primary: "existing/v1", fallbacks: ["film/v2"] },
      },
    },
  },
  tts: { provider: "existing-voice" },
  tools: { web: { fetch: { provider: "explicit" } } },
};

beforeEach(() => {
  ready.value = true;
  ready.missingFor = "";
  ready.second = false;
});

it("points every ready slot at the installed plugin and names what each replaced", async () => {
  const plans = await planInstalledProviderSlots({ metadata, pluginId, config: existing });
  expect(plans.map((plan) => plan.guidance)).toEqual([
    expect.stringMatching(
      /image_generate now defaults to canvas\/v1 instead of existing\/v1\. To switch back/,
    ),
    expect.stringMatching(/video_generate now defaults to film\/v3 instead of existing\/v1/),
    "music_generate now defaults to band/m1 (agents.defaults.mediaModels.music).",
    expect.stringMatching(
      /Text-to-speech now uses voice instead of existing-voice.*set tts.provider to existing-voice.*Preferences or personas/,
    ),
    expect.stringMatching(
      /web_fetch now falls back to reader instead of explicit.*set tools.web.fetch.provider to explicit/,
    ),
  ]);
  const draft = structuredClone(existing);
  for (const plan of plans) {
    plan.apply?.(draft);
  }
  expect(draft).toMatchObject({
    agents: {
      defaults: {
        mediaModels: {
          image: "canvas/v1",
          video: { primary: "film/v3", fallbacks: ["film/v2"] },
          music: "band/m1",
        },
      },
    },
    tts: { provider: "voice" },
    tools: { web: { fetch: { provider: "reader" } } },
  });
  expect(() => plans[0]?.apply?.(draft)).toThrow("Provider settings changed");
});

it.each(["/agents/main", "/agents/research"])(
  "keeps a shared media default when the provider is not ready for %s",
  async (missingFor) => {
    ready.missingFor = missingFor;
    const plans = await planInstalledProviderSlots({
      metadata,
      pluginId,
      config: existing,
      agentDirs: ["/agents/main", "/agents/research"],
    });
    expect(plans.map((plan) => [plan.slot, Boolean(plan.apply)])).toEqual([
      ["image", false],
      ["video", false],
      ["music", false],
      ["speech", true],
      ["fetch", true],
    ]);
    expect(plans[0]?.notice).toBe(
      "image_generate was not changed because canvas, sketch is not ready for every agent. To use it, finish its setup for each agent, then set agents.defaults.mediaModels.image.",
    );
  },
);

it("picks a media provider every agent can use when their first choices differ", async () => {
  ready.missingFor = "/agents/research";
  ready.second = true;
  const [image] = await planInstalledProviderSlots({
    metadata,
    pluginId,
    config: enabled,
    agentDirs: ["/agents/main", "/agents/research"],
  });
  expect(image).toMatchObject({
    slot: "image",
    guidance: "image_generate now defaults to sketch/s1 (agents.defaults.mediaModels.image).",
  });
  expect(image?.apply).toBeTypeOf("function");
});

it("keeps a slot that is already selected, disabled or not ready", async () => {
  const selected: OpenClawConfig = {
    ...enabled,
    agents: { defaults: { mediaModels: { image: "canvas/v2" } } },
    tts: { provider: "voice" },
    tools: { web: { fetch: { enabled: false } } },
  };
  ready.value = false;
  const plans = await planInstalledProviderSlots({ metadata, pluginId, config: selected });
  expect(plans.every((plan) => !plan.apply)).toBe(true);
  expect(plans.map((plan) => plan.notice)).toEqual([
    undefined,
    "video_generate was not changed because film needs setup. Finish the plugin's setup, then set agents.defaults.mediaModels.video.",
    "music_generate was not changed because band needs setup. Finish the plugin's setup, then set agents.defaults.mediaModels.music.",
    undefined,
    undefined,
  ]);
  expect(plans.map((plan) => plan.guidance)).toEqual([
    "image_generate already defaults to canvas/v2.",
    expect.stringContaining("video_generate provider film needs setup"),
    expect.stringContaining("music_generate provider band needs setup"),
    "Text-to-speech already uses voice.",
    "web_fetch is disabled. Leave it off.",
  ]);
  expect(
    (await planInstalledProviderSlots({ metadata, pluginId, config: enabled })).map(
      (plan) => plan.guidance,
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.stringContaining("Text-to-speech provider voice needs setup"),
      expect.stringContaining("web_fetch provider reader needs setup"),
    ]),
  );
});

it("ignores disabled and unknown plugins", async () => {
  const denied: OpenClawConfig = { plugins: { deny: [pluginId] } };
  expect(await planInstalledProviderSlots({ metadata, pluginId, config: denied })).toEqual([]);
  expect(
    await planInstalledProviderSlots({ metadata, pluginId: "unknown", config: enabled }),
  ).toEqual([]);
});
