import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeCompatibilityConfig } from "./doctor-contract-api.js";
import { speechMigrationCheck } from "./doctor-health-api.js";
import { migrateOpenAISpeech } from "./doctor-speech.js";

const model = "gpt-realtime-2.1-mini";
const apiKey = { source: "env", provider: "default", id: "SPEECH_TEST_KEY" } as const;
beforeEach(() => {
  vi.stubEnv("OPENAI_TTS_BASE_URL", "");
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

it.each([
  { voice: "nova" },
  { speakerVoice: "onyx" },
  { extraBody: { lang: "zh" } },
  { extra_body: { speed: 1 } },
])("keeps incompatible settings and reports a manual action for %j", (settings) => {
  const cfg = { tts: { providers: { openai: { model: "tts-1", ...settings } } } };
  const result = migrateOpenAISpeech(cfg);
  expect(result).toMatchObject({
    config: cfg,
    changes: [],
    warnings: [expect.stringMatching(/marin|extra_body/)],
  });
});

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

it("warns in automatic compatibility passes and applies speech changes only on explicit repair", async () => {
  const cfg = { tts: { providers: { openai: { model: "tts-1", apiKey } } } };
  expect(normalizeCompatibilityConfig({ cfg })).toMatchObject({
    config: cfg,
    changes: [],
    warnings: [expect.stringContaining("doctor --fix")],
  });
  const runtime = {
    log() {},
    error() {},
    exit(): never {
      throw new Error("unexpected exit");
    },
  };
  const ctx = { mode: "fix" as const, runtime, cfg, env: {} };
  const findings = await speechMigrationCheck.detect(ctx);
  expect(findings).toHaveLength(1);
  expect(await speechMigrationCheck.repair!({ ...ctx, dryRun: true }, findings)).not.toHaveProperty(
    "config",
  );
  expect(
    await speechMigrationCheck.repair!(
      { ...ctx, env: { OPENCLAW_UPDATE_IN_PROGRESS: "1" } },
      findings,
    ),
  ).not.toHaveProperty("config");
  const fixed = await speechMigrationCheck.repair!(ctx, findings);
  expect(fixed.config?.tts?.providers?.openai).toEqual({ model, apiKey });
  expect(await speechMigrationCheck.detect({ ...ctx, cfg: fixed.config! })).toEqual([]);
});
