import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeCompatibilityConfig } from "./doctor-contract-api.js";
import { speechEncoderCheck, speechMigrationCheck } from "./doctor-health-api.js";
import { migrateOpenAISpeech } from "./doctor-speech.js";

const runCommandBuffered = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/process-runtime").runCommandBuffered>(),
);
vi.mock("openclaw/plugin-sdk/media-ffmpeg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/media-ffmpeg")>()),
  resolveFfmpegBin: () => "/usr/bin/ffmpeg",
}));
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runCommandBuffered,
}));

function encoders(names: string) {
  runCommandBuffered.mockResolvedValue({
    stdout: Buffer.from(names),
    stderr: Buffer.alloc(0),
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
  });
}

const model = "gpt-realtime-2.1-mini";
const apiKey = { source: "env", provider: "default", id: "SPEECH_TEST_KEY" } as const;
beforeEach(() => {
  vi.stubEnv("OPENAI_TTS_BASE_URL", "");
  runCommandBuffered.mockReset();
  encoders("libmp3lame libopus pcm_s16le");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  "tts-1",
  "tts-1-hd",
  "gpt-4o-mini-tts",
  "gpt-4o-mini-tts-2025-03-20",
  "gpt-4o-mini-tts-2025-12-15",
])("previews migration of %s and leaves the source and secret reference intact", (old) => {
  const settings = {
    model: old,
    apiKey,
    speakerVoice: "coral",
    speed: 1.2,
    responseFormat: "opus",
  };
  const cfg = { tts: { providers: { openai: settings, other: { model: old } } } };
  const original = structuredClone(cfg);
  const result = migrateOpenAISpeech(cfg);
  expect(cfg).toEqual(original);
  expect(result.config.tts?.providers).toEqual({
    openai: { ...settings, model },
    other: { model: old },
  });
  expect(result.changes).toHaveLength(1);
  expect(JSON.stringify(result.changes)).not.toContain(apiKey.id);
  expect(migrateOpenAISpeech(result.config).changes).toEqual([]);
});

it("preserves chat, Talk credentials, unrelated fallbacks and timeouts", () => {
  const cfg: OpenClawConfig = {
    agents: {
      defaults: {
        model: "openai/tts-1",
        voiceModel: {
          primary: "openai/tts-1",
          fallbacks: ["clawrouter/openai/tts-1", "openai/tts-1-hd"],
          timeoutMs: 20000,
        },
      },
    },
    talk: {
      provider: "openai",
      providers: { openai: { apiKey, modelId: "tts-1", voiceId: "alloy" } },
    },
  };
  const { config } = migrateOpenAISpeech(cfg);
  expect(config.talk?.providers?.openai).toEqual({ apiKey, modelId: model, voiceId: "alloy" });
  expect(config.agents?.defaults).toEqual({
    model: "openai/tts-1",
    voiceModel: {
      primary: "openai/" + model,
      fallbacks: ["clawrouter/openai/tts-1"],
      timeoutMs: 20000,
    },
  });
  expect(config.tts).toBeUndefined();
});

it.each([{ voice: "unknown-voice" }, { extraBody: { lang: "zh" } }, { extra_body: { speed: 1 } }])(
  "keeps incompatible settings and reports a manual action for %j",
  (settings) => {
    const cfg = { tts: { providers: { openai: { model: "tts-1", ...settings } } } };
    const result = migrateOpenAISpeech(cfg);
    expect(result).toMatchObject({
      config: cfg,
      changes: [],
      warnings: [expect.stringMatching(/marin|extra_body/)],
    });
  },
);

it("keeps custom endpoints and independent speech providers unchanged", () => {
  const tts = { providers: { openai: { model: "tts-1", baseUrl: "https://example.invalid/v1" } } };
  expect(migrateOpenAISpeech({ tts }).changes).toEqual([]);
  expect(
    migrateOpenAISpeech({ tts: { providers: { "openai-realtime-tts": { model: "tts-1" } } } })
      .changes,
  ).toEqual([]);
  expect(
    migrateOpenAISpeech({ tts: { provider: "openai" } }).config.tts?.providers?.openai?.model,
  ).toBe(model);
  vi.stubEnv("OPENAI_TTS_BASE_URL", "https://example.invalid/v1");
  expect(
    migrateOpenAISpeech({ tts: { providers: { openai: { model: "tts-1" } } } }).changes,
  ).toEqual([]);
});

const runtime = {
  log() {},
  error() {},
  exit(): never {
    throw new Error("unexpected exit");
  },
};

function update(cfg: OpenClawConfig) {
  return {
    mode: "fix" as const,
    runtime,
    cfg,
    env: {
      OPENCLAW_UPDATE_IN_PROGRESS: "1",
      OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
    },
  };
}

it.each(["nova", "onyx", "fable", "juniper"])(
  "reports the replacement of %s on update and preserves credentials",
  async (voice) => {
    const cfg = { tts: { providers: { openai: { model: "tts-1", apiKey, voice } } } };
    const original = structuredClone(cfg);
    expect(normalizeCompatibilityConfig({ cfg })).toMatchObject({
      config: cfg,
      changes: [],
      warnings: [expect.stringContaining("automatically during update repairs")],
    });
    const ctx = update(cfg);
    const findings = await speechMigrationCheck.detect(ctx);
    const preview = await speechMigrationCheck.repair!({ ...ctx, dryRun: true }, findings);
    expect(preview).not.toHaveProperty("config");
    const fixed = await speechMigrationCheck.repair!(ctx, findings);
    expect(fixed.config?.tts?.providers?.openai).toEqual({ model, apiKey, voice: "coral" });
    expect(fixed.changes).toEqual(preview.changes);
    expect(fixed.changes.join(" ")).toContain(voice + " → coral");
    expect(fixed.changes.join(" ")).not.toContain(apiKey.id);
    expect(cfg).toEqual(original);
    expect(await speechMigrationCheck.detect({ ...ctx, cfg: fixed.config! })).toEqual([]);
  },
);

it("migrates inherited voices across agents, personas, Talk, channels and accounts", () => {
  const scope = (voice: string) => ({ providers: { openai: { voice } } });
  const cfg: OpenClawConfig = {
    tts: { provider: "openai", personas: { narrator: scope("fable") } },
    agents: { entries: { reader: { tts: scope("nova") } } },
    talk: { providers: { openai: { voiceId: "onyx" } } },
    channels: {
      discord: {
        voice: { tts: scope("alloy") },
        accounts: { work: { voice: { tts: scope("juniper") } } },
      },
    },
  };
  const result = migrateOpenAISpeech(cfg);
  expect(result.config).toMatchObject({
    tts: { providers: { openai: { model } }, personas: { narrator: scope("coral") } },
    agents: { entries: { reader: { tts: scope("coral") } } },
    talk: { providers: { openai: { voiceId: "coral" } } },
    channels: {
      discord: {
        voice: { tts: scope("alloy") },
        accounts: { work: { voice: { tts: scope("coral") } } },
      },
    },
  });
  expect(result.changes).toHaveLength(5);
  expect(migrateOpenAISpeech(result.config).changes).toEqual([]);
});

const custom = "https://example.invalid/v1";
it("does not change a shared model inherited by a custom account endpoint", () => {
  const cfg = {
    tts: { provider: "openai" },
    channels: {
      fixture: { accounts: { work: { tts: { providers: { openai: { baseUrl: custom } } } } } },
    },
  };
  expect(migrateOpenAISpeech(cfg)).toMatchObject({
    config: cfg,
    changes: [],
    warnings: [expect.stringContaining("accounts")],
  });
});

it("keeps custom Talk independent and protects shared Talk defaults", () => {
  const tts = { providers: { openai: { model: "tts-1", voice: "nova" } } };
  const talk = { providers: { openai: { baseUrl: custom, modelId: "tts-1", voiceId: "nova" } } };
  expect(migrateOpenAISpeech({ tts, talk }).config).toEqual({
    tts: { providers: { openai: { model, voice: "coral" } } },
    talk,
  });
  for (const openai of [{ baseUrl: custom }, { baseUrl: custom, modelId: "tts-1" }]) {
    expect(migrateOpenAISpeech({ tts, talk: { providers: { openai } } })).toMatchObject({
      changes: [],
      warnings: [expect.stringContaining("custom Talk")],
    });
  }
});

it("migrates hosted Talk without changing the inherited custom TTS voice", () => {
  const tts = { providers: { openai: { baseUrl: custom, model: "tts-1", voice: "onyx" } } };
  const openai = { baseUrl: "https://api.openai.com/v1", modelId: "tts-1" };
  const result = migrateOpenAISpeech({ tts, talk: { providers: { openai } } });
  expect(result.config).toEqual({
    tts,
    talk: { providers: { openai: { ...openai, modelId: model, voiceId: "coral" } } },
  });
});

it("covers automatic OpenAI selection without pinning the provider or enabling replies", () => {
  const cfg = { tts: { auto: "always" as const } };
  const env = { OPENAI_API_KEY: "test-key" };
  expect(migrateOpenAISpeech(cfg, env).config.tts).toEqual({
    auto: "always",
    providers: { openai: { model } },
  });
  expect(migrateOpenAISpeech(cfg, {}).changes).toEqual([]);
  expect(migrateOpenAISpeech({ tts: { auto: "off" } }, env).changes).toEqual([]);
  expect(migrateOpenAISpeech({ tts: { ...cfg.tts, provider: "other" } }, env).changes).toEqual([]);
  expect(migrateOpenAISpeech(cfg, { ...env, OPENAI_TTS_BASE_URL: custom }).changes).toEqual([]);
});

it("defers updates until all needed encoders are available", async () => {
  const ctx = update({ tts: { provider: "openai" } });
  const findings = await speechMigrationCheck.detect(ctx);
  runCommandBuffered.mockRejectedValueOnce(new Error("missing FFmpeg"));
  const missing = await speechMigrationCheck.repair!(ctx, findings);
  expect(missing).toMatchObject({
    status: "skipped",
    changes: [],
    reason: expect.stringContaining("libopus"),
  });
  expect(missing).not.toHaveProperty("config");
  encoders("libopus");
  const partial = await speechMigrationCheck.repair!(ctx, findings);
  expect(partial.reason).toContain("libmp3lame");
  expect(partial).not.toHaveProperty("config");
  const opus = update({
    tts: { providers: { openai: { model: "tts-1", responseFormat: "opus" } } },
  });
  expect(
    (await speechMigrationCheck.repair!(opus, await speechMigrationCheck.detect(opus))).config?.tts
      ?.providers?.openai?.model,
  ).toBe(model);
});

it("skips FFmpeg for normal WAV and checks inherited formats and speed overrides", async () => {
  const tts = { providers: { openai: { model: "tts-1", responseFormat: "wav" } } };
  const ctx = update({ tts });
  const result = await speechMigrationCheck.repair!(ctx, await speechMigrationCheck.detect(ctx));
  expect(result.config?.tts?.providers?.openai?.model).toBe(model);
  expect(runCommandBuffered).not.toHaveBeenCalled();
  encoders("libmp3lame");
  const scoped = update({
    tts,
    agents: { entries: { reader: { tts: { providers: { openai: { responseFormat: "opus" } } } } } },
    talk: { providers: { openai: { speed: 1.2 } } },
  });
  const blocked = await speechMigrationCheck.repair!(
    scoped,
    await speechMigrationCheck.detect(scoped),
  );
  expect(blocked.reason).toContain("libopus");
  expect(blocked.reason).toContain("pcm_s16le");
  expect(blocked).not.toHaveProperty("config");
  expect(
    await speechEncoderCheck.detect(
      update({ tts: { providers: { openai: { model, responseFormat: "mp3" } } } }),
    ),
  ).toEqual([]);
});

it("defers a shared voice model change inherited by a custom Talk endpoint", () => {
  const agents = { defaults: { voiceModel: "openai/tts-1" } };
  const talk = { providers: { openai: { baseUrl: custom } } };
  const cfg = { agents, talk };
  expect(migrateOpenAISpeech(cfg)).toMatchObject({
    config: cfg,
    changes: [],
    warnings: [expect.stringContaining("custom Talk")],
  });
  const explicit = { providers: { openai: { baseUrl: custom, modelId: "tts-1" } } };
  expect(migrateOpenAISpeech({ agents, talk: explicit }).config).toEqual({
    agents: { defaults: { voiceModel: "openai/" + model } },
    talk: explicit,
  });
});

it("checks inherited Talk Opus before updating a WAV speech installation", async () => {
  const ctx = update({
    agents: { defaults: { voiceModel: "openai/tts-1" } },
    tts: { providers: { openai: { responseFormat: "wav" } } },
    talk: { providers: { openai: { responseFormat: "opus", voiceId: "nova" } } },
  });
  const findings = await speechMigrationCheck.detect(ctx);
  encoders("libmp3lame");
  const blocked = await speechMigrationCheck.repair!(ctx, findings);
  expect(blocked.reason).toContain("libopus");
  expect(blocked).not.toHaveProperty("config");
  encoders("libopus");
  const fixed = await speechMigrationCheck.repair!(ctx, findings);
  expect(fixed.config?.agents?.defaults?.voiceModel).toBe("openai/" + model);
  expect(fixed.config?.talk?.providers?.openai).toEqual({ responseFormat: "opus", voiceId: "coral" });
  expect(fixed.changes.join(" ")).toContain("nova → coral");
  expect(await speechMigrationCheck.detect({ ...ctx, cfg: fixed.config! })).toEqual([]);
});

it("warns about saved /tts selection without enabling replies or pinning a provider", async () => {
  const ctx = { ...update({}), env: { OPENAI_API_KEY: "test-key" } };
  const findings = await speechMigrationCheck.detect(ctx);
  expect(findings[0]?.message).toContain("/tts");
  expect(findings[0]?.message).toContain(model);
  const result = await speechMigrationCheck.repair!(ctx, findings);
  expect(result).not.toHaveProperty("config");
  expect(ctx.cfg).toEqual({});
  expect(runCommandBuffered).not.toHaveBeenCalled();
});

it.each(["plugin", "number"])("protects inherited Voice Call models at %s scope", (scope) => {
  const tts = { providers: { openai: { baseUrl: custom } } };
  const config = scope === "plugin" ? { tts } : { numbers: { "+12025550123": { tts } } };
  const cfg = {
    tts: { providers: { openai: { model: "tts-1", voice: "nova" } } },
    plugins: { entries: { "voice-call": { config } } },
  };
  const original = structuredClone(cfg);
  const result = migrateOpenAISpeech(cfg);
  expect(result).toMatchObject({
    config: original,
    changes: [],
    warnings: [expect.stringContaining("voice-call")],
  });
  expect(JSON.stringify(result.warnings)).not.toContain("+12025550123");
});

it("migrates a sole hosted Talk provider without creating ordinary TTS settings", () => {
  const providers = { openai: { apiKey, voiceId: "nova" } };
  const result = migrateOpenAISpeech({ talk: { providers } }, {});
  expect(result.config).toEqual({
    talk: { providers: { openai: { apiKey, voiceId: "coral", modelId: model } } },
  });
  expect(result.changes.join(" ")).toContain("nova → coral");
  expect(migrateOpenAISpeech(result.config, {}).changes).toEqual([]);
  const multiple = { ...providers, other: {} };
  expect(migrateOpenAISpeech({ talk: { providers: multiple } }, {}).changes).toEqual([]);
  expect(migrateOpenAISpeech({ talk: { provider: "other", providers } }, {}).changes).toEqual([]);
});

it("checks Talk WAV at persona speed before writing an MP3 migration", async () => {
  const ctx = update({
    tts: {
      providers: { openai: { model: "tts-1", responseFormat: "mp3" } },
      personas: { narrator: { providers: { openai: { speed: 1.2 } } } },
    },
    talk: { providers: { openai: { responseFormat: "wav" } } },
  });
  const findings = await speechMigrationCheck.detect(ctx);
  encoders("libmp3lame");
  const blocked = await speechMigrationCheck.repair!(ctx, findings);
  expect(blocked.reason).toContain("pcm_s16le");
  expect(blocked).not.toHaveProperty("config");
  encoders("libmp3lame pcm_s16le");
  const fixed = await speechMigrationCheck.repair!(ctx, findings);
  expect(fixed.config?.tts?.providers?.openai?.model).toBe(model);
  expect(fixed.config?.tts?.personas).toEqual(ctx.cfg.tts?.personas);
});

it("keeps explicit hosted agent and channel models explicit during migration", () => {
  const scope = (value: string) => ({ providers: { openai: { model: value, voice: "ash" } } });
  const cfg = {
    tts: scope("tts-1"),
    agents: { entries: { reader: { tts: scope("tts-1") } } },
    channels: { fixture: { tts: scope("tts-1-hd") } },
  };
  const result = migrateOpenAISpeech(cfg);
  expect(result.config).toEqual({
    tts: scope(model),
    agents: { entries: { reader: { tts: scope(model) } } },
    channels: { fixture: { tts: scope(model) } },
  });
  expect(migrateOpenAISpeech(result.config).changes).toEqual([]);
  const channels = { fixture: { tts: scope("private-model") } };
  expect(migrateOpenAISpeech({ ...cfg, channels }).changes).toEqual([]);
});

it("warns when saved OpenAI preferences could override another provider", () => {
  const cfg = { tts: { provider: "other", auto: "always" as const } };
  expect(migrateOpenAISpeech(cfg, { OPENAI_API_KEY: "test-key" })).toMatchObject({
    config: cfg,
    changes: [],
    warnings: [expect.stringContaining("/tts")],
  });
  expect(migrateOpenAISpeech(cfg, {}).warnings).toBeUndefined();
});

it("migrates hosted modelId settings and checks their encoders before writing", async () => {
  const openai = { modelId: "tts-1", apiKey, voice: "nova", responseFormat: "opus" };
  const ctx = update({ tts: { providers: { openai } } });
  const findings = await speechMigrationCheck.detect(ctx);
  encoders("libmp3lame");
  const blocked = await speechMigrationCheck.repair!(ctx, findings);
  expect(blocked.reason).toContain("libopus");
  expect(blocked).not.toHaveProperty("config");
  encoders("libopus");
  const fixed = await speechMigrationCheck.repair!(ctx, findings);
  expect(fixed.config?.tts?.providers?.openai).toEqual({
    ...openai,
    modelId: model,
    voice: "coral",
  });
  expect(fixed.changes.join(" ")).toContain("tts.providers.openai.modelId");
  expect(migrateOpenAISpeech(fixed.config!, {}).changes).toEqual([]);
  const customTts = { providers: { openai: { ...openai, baseUrl: custom } } };
  expect(migrateOpenAISpeech({ tts: customTts }, {}).changes).toEqual([]);
});

it("keeps an already migrated agent while updating inherited and explicit hosted routes", () => {
  const tts = { providers: { openai: { model: "tts-1" } } };
  const agents = { entries: { reader: { tts: { providers: { openai: { model } } } } } };
  const channels = { fixture: { tts: { providers: { openai: { modelId: "tts-1-hd" } } } } };
  const result = migrateOpenAISpeech({ tts, agents, channels }, {});
  expect(result.config).toEqual({
    tts: { providers: { openai: { model } } },
    agents,
    channels: { fixture: { tts: { providers: { openai: { modelId: model } } } } },
  });
  expect(result.changes.join(" ")).not.toContain("agents.entries");
});
