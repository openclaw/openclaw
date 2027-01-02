import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig, TtsConfig } from "../config/types.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { resolveStatusTtsSnapshot } from "./status-config.js";
import {
  readTtsPrefs,
  resolveConfiguredTtsMode,
  resolveEffectiveTtsConfig,
  shouldAttemptTtsPayload,
  shouldCleanTtsDirectiveText,
} from "./tts-config.js";
import { setTtsMaxLength } from "./tts-settings-writes.js";
import * as settings from "./tts-settings.js";

const tempDirs = createTempDirTracker();
afterAll(tempDirs.cleanup);
afterEach(restoreMocksAndEnvs);

describe("shouldAttemptTtsPayload", () => {
  let prefsPath: string;

  beforeEach(() => {
    prefsPath = path.join(tempDirs.make("openclaw-tts-config-"), "tts.json");
    vi.stubEnv("OPENCLAW_TTS_PREFS", prefsPath);
  });

  const attempt = (
    params: Omit<Parameters<typeof shouldAttemptTtsPayload>[0], "preparedTtsPreferences">,
  ) => shouldAttemptTtsPayload({ preparedTtsPreferences: {}, ...params });
  const writePrefs = (tts: Record<string, unknown>) =>
    writeFileSync(prefsPath, JSON.stringify({ tts }));

  it.each(["constructor", "__proto__", "__PROTO__"])("own persona lookup: %s", async (persona) => {
    const configured = persona === "__PROTO__";
    const chosen = { label: "Chosen", provider: "google" };
    const personas: TtsConfig["personas"] = configured ? { __PROTO__: chosen } : {};
    const cfg: OpenClawConfig = { tts: { auto: "always", persona, personas } };
    const config = settings.resolveTtsConfig(cfg);
    expect.soft(Object.hasOwn(config.personas, persona.toLowerCase())).toBe(configured);
    expect(Object.getPrototypeOf(config.personas)).toBe(Object.prototype);
    const expected = configured ? expect.objectContaining(chosen) : undefined;
    expect(settings.resolveTtsPersonaFromPrefs(config, { tts: { persona } })).toEqual(expected);
    const snapshot = settings.resolveTtsSettingsSnapshot({ cfg, preparedTtsPreferences: {} });
    expect(snapshot.persona).toEqual(expected);
    const hint = await settings.buildTtsSystemPromptHintAsync(cfg);
    const line = hint?.match(/^Active TTS persona:.*$/m)?.[0];
    expect(line).toBe(configured ? "Active TTS persona: Chosen." : undefined);
  });

  it("warns for malformed optional preferences but keeps missing files quiet", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(readTtsPrefs(prefsPath)).toEqual({});
    expect(warn).not.toHaveBeenCalled();

    writeFileSync(prefsPath, '{"tts":');
    expect(await attempt({ cfg: { tts: { auto: "always" } } })).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain(prefsPath);
    expect(warn.mock.calls[0]?.[0]).toContain("Repair the file or its permissions");
  });

  it("refuses a preference update without overwriting unread existing settings", async () => {
    const malformed = '{"tts":{"provider":"custom",';
    writeFileSync(prefsPath, malformed);

    expect(() => setTtsMaxLength(prefsPath, 2000)).toThrow("Repair the file or its permissions");
    expect(readFileSync(prefsPath, "utf8")).toBe(malformed);
  });

  it("creates missing preferences and preserves settings during ordinary updates", async () => {
    setTtsMaxLength(prefsPath, 1800);
    expect(JSON.parse(readFileSync(prefsPath, "utf8"))).toEqual({ tts: { maxLength: 1800 } });

    writePrefs({ provider: "custom", summarize: false });
    setTtsMaxLength(prefsPath, 2000);
    expect(JSON.parse(readFileSync(prefsPath, "utf8"))).toEqual({
      tts: { provider: "custom", summarize: false, maxLength: 2000 },
    });
  });

  it("does not infer automatic TTS from a dashboard text turn without opt-in state", async () => {
    expect(
      await attempt({
        cfg: {} as OpenClawConfig,
        agentId: "main",
        channelId: "webchat",
        accountId: "dashboard",
      }),
    ).toBe(false);
  });

  it("honors session auto state before prefs and config", async () => {
    writePrefs({ auto: "off" });
    const cfg = { tts: { auto: "off" } } as OpenClawConfig;

    expect(await attempt({ cfg, ttsAuto: "always" })).toBe(true);
    expect(await attempt({ cfg, ttsAuto: "off" })).toBe(false);
    expect(
      await shouldCleanTtsDirectiveText({ preparedTtsPreferences: {}, cfg, ttsAuto: "off" }),
    ).toBe(true);
    expect(
      await shouldCleanTtsDirectiveText({
        preparedTtsPreferences: {},
        cfg: { tts: { auto: "tagged", modelOverrides: { enabled: false } } },
      }),
    ).toBe(true);
  });

  it("uses local prefs before config auto mode", async () => {
    const cfg = { tts: { auto: "off" } } as OpenClawConfig;

    writePrefs({ enabled: true });
    expect(await attempt({ cfg })).toBe(true);

    writePrefs({ auto: "off" });
    expect(await attempt({ cfg: { tts: { enabled: true } } })).toBe(false);
  });

  it("uses per-agent TTS auto and mode overrides", async () => {
    const cfg = {
      tts: { auto: "off", mode: "final" },
      agents: { entries: { voice: { tts: { auto: "always", mode: "all" } } } },
    } as OpenClawConfig;

    expect(await attempt({ cfg, agentId: "voice" })).toBe(true);
    expect(resolveConfiguredTtsMode(cfg, "voice")).toBe("all");
    expect(await attempt({ cfg, agentId: "main" })).toBe(false);
    expect(resolveConfiguredTtsMode(cfg, "main")).toBe("final");
  });

  it("merges channel and account TTS overrides after agent overrides", async () => {
    const cfg = {
      tts: {
        auto: "off",
        mode: "final",
        provider: "openai",
        providers: { openai: { model: "gpt-4o-mini-tts", voice: "alloy" } },
      },
      agents: { entries: { reader: { tts: { providers: { openai: { voice: "nova" } } } } } },
      channels: {
        feishu: {
          tts: { auto: "always" },
          accounts: {
            EnglishBot: {
              tts: {
                mode: "all",
                providers: { openai: { voice: "shimmer" } },
              },
            },
          },
        },
      },
    } as OpenClawConfig;

    const resolved = resolveEffectiveTtsConfig(cfg, {
      agentId: "reader",
      channelId: "FEISHU",
      accountId: "englishbot",
    });

    expect(resolved).toMatchObject({
      auto: "always",
      mode: "all",
      provider: "openai",
      providers: { openai: { model: "gpt-4o-mini-tts", voice: "shimmer" } },
    });
  });

  it("preserves null and array override semantics while blocking prototype keys", async () => {
    const agentTts = JSON.parse(
      '{"providers":{"custom":{"nullable":null,"voices":["override"],"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true}}}}',
    );
    const cfg = {
      tts: { providers: { custom: { model: "base", nullable: "base", voices: ["base"] } } },
      agents: { entries: { reader: { tts: agentTts } } },
    } as OpenClawConfig;

    expect(resolveEffectiveTtsConfig(cfg, "reader").providers?.custom).toEqual({
      model: "base",
      nullable: null,
      voices: ["override"],
    });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("resolveStatusTtsSnapshot", () => {
  let home: string;

  beforeEach(() => {
    home = tempDirs.make("openclaw-tts-status-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
  });

  function writePrefs(tts: Record<string, unknown>, stateDir = path.join(home, ".openclaw")) {
    const prefsPath = path.join(stateDir, "settings", "tts.json");
    mkdirSync(path.dirname(prefsPath), { recursive: true });
    writeFileSync(prefsPath, JSON.stringify({ tts }));
    return prefsPath;
  }

  function expectStatus(
    tts: TtsConfig,
    details: Partial<NonNullable<ReturnType<typeof resolveStatusTtsSnapshot>>>,
    agents?: OpenClawConfig["agents"],
  ) {
    expect(
      resolveStatusTtsSnapshot({
        cfg: { tts: { auto: "always", ...tts }, agents },
        agentId: agents ? "reader" : undefined,
      }),
    ).toEqual({
      autoMode: "always",
      maxLength: 1500,
      summarize: true,
      ...details,
    });
  }

  it("reports auto provider when tts is on without an explicit provider", () => {
    expectStatus({}, { provider: "auto" });
  });

  it("reports per-agent persona provider over global persona", () => {
    expectStatus(
      {
        persona: "alfred",
        personas: { alfred: { provider: "google" }, jarvis: { provider: "edge" } },
      },
      { provider: "microsoft", persona: "jarvis" },
      { entries: { reader: { tts: { persona: "jarvis" } } } },
    );
  });

  it.each([
    [
      "sanitized custom endpoint",
      "openai",
      {
        displayName: "NeuTTS local",
        baseUrl: "http://username@127.0.0.1:18801/v1?token=hidden#fragment",
        model: "neutts-nano",
        voice: "clara",
      },
      {
        displayName: "NeuTTS local",
        model: "neutts-nano",
        voice: "clara",
        baseUrl: "http://127.0.0.1:18801/v1",
        customBaseUrl: true,
      },
    ],
    [
      "UTF-16-safe truncation",
      "elevenlabs",
      {
        displayName: `${"d".repeat(92)}😀tail`,
        model: `${"m".repeat(92)}😀tail`,
        voice: `${"v".repeat(92)}😀tail`,
      },
      {
        displayName: `${"d".repeat(92)}...`,
        model: `${"m".repeat(92)}...`,
        voice: `${"v".repeat(92)}...`,
      },
    ],
    [
      "canonical speaker voice",
      "elevenlabs",
      { speakerVoiceId: "voice-123" },
      { voice: "voice-123" },
    ],
  ] as const)("reports %s", (_name, provider, config, expected) => {
    expectStatus({ provider, providers: { [provider]: config } }, { provider, ...expected });
  });

  it("uses provider metadata for local provider prefs overrides", () => {
    const prefsPath = writePrefs({ auto: "always", provider: "edge" });
    vi.stubEnv("OPENCLAW_TTS_PREFS", prefsPath);
    expectStatus(
      {
        auto: undefined,
        provider: "openai",
        providers: {
          microsoft: { voice: "en-US-AvaMultilingualNeural" },
          openai: { model: "gpt-4o-mini-tts", voice: "coral" },
        },
      },
      { provider: "microsoft", voice: "en-US-AvaMultilingualNeural" },
    );
  });

  it("derives the default prefs path from OPENCLAW_CONFIG_PATH when set", () => {
    const stateDir = path.join(home, ".openclaw-dev");
    writePrefs({ auto: "always", provider: "openai" }, stateDir);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
    expectStatus({ auto: undefined }, { provider: "openai" });
  });
});
