import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import * as timers from "node:timers";
import { expectDefined } from "@openclaw/normalization-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createEmptyPluginRegistry,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { withEnv, withServer } from "openclaw/plugin-sdk/test-env";
import * as ttsRuntime from "openclaw/plugin-sdk/tts-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAISpeechProvider } from "./speech-provider.js";

const REQUEST_TIMEOUT_MS = 100;
const STALLED_REQUEST_WATCHDOG_MS = 1_000;
const TIMEOUT_CASE_MS = 2_000;
const { clearTimeout: clearWatchdog, setTimeout: setWatchdog } = timers;

const { resolveTtsConfig, getTtsProvider } = ttsRuntime;
const { parseTtsDirectives, resolveModelOverridePolicy, getResolvedSpeechProviderConfig } =
  ttsRuntime.testApi;

function asLegacyTtsConfig(value: unknown): OpenClawConfig {
  return value as OpenClawConfig;
}

function createOpenAiSpeechCfg(
  model: "tts-1" | "gpt-4o-mini-tts" | "gpt-realtime-2.1-mini",
): OpenClawConfig {
  return asLegacyTtsConfig({
    tts: {
      provider: "openai",
      providers: {
        openai: {
          apiKey: "test-key",
          baseUrl: "https://api.openai.com/v1",
          model,
          voice: "alloy",
          instructions: "Speak warmly",
        },
      },
    },
  });
}

async function withHangingSpeechServer<T>(
  partialBody: boolean,
  start: (baseUrl: string) => Promise<T>,
  run: (
    operation: Promise<T>,
    getRequestCount: () => number,
    isConnectionClosed: () => boolean,
    getRequestStartedAt: () => number,
    requestStarted: Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const startedAt = Date.now();
  const watchdogDeadline = startedAt + TIMEOUT_CASE_MS - REQUEST_TIMEOUT_MS;
  const watchdogFailure = createDeferred<never>();
  const requestStarted = createDeferred<void>();
  let watchdog: ReturnType<typeof setWatchdog> | undefined;
  let requestCount = 0;
  let requestStartedAt = 0;
  let connectionClosed = false;
  let settlement: Promise<void> | undefined;
  const armWatchdog = (deadline: number) => {
    clearWatchdog(watchdog);
    watchdog = setWatchdog(
      () => {
        watchdogFailure.reject(
          new Error(
            `OpenAI speech did not time out (elapsed=${Date.now() - startedAt}ms, requests=${requestCount}, connectionClosed=${connectionClosed})`,
          ),
        );
      },
      Math.max(0, deadline - Date.now()),
    );
  };
  try {
    await withServer(
      (_req, res) => {
        requestCount += 1;
        if (requestCount === 1) {
          requestStartedAt = Date.now();
          armWatchdog(Math.min(watchdogDeadline, requestStartedAt + STALLED_REQUEST_WATCHDOG_MS));
          requestStarted.resolve();
        }
        res.on("close", () => {
          connectionClosed = true;
        });
        if (partialBody) {
          res.writeHead(200, { "content-type": "audio/mpeg" });
          res.write(Buffer.alloc(16));
        }
      },
      async (baseUrl) => {
        armWatchdog(watchdogDeadline);
        const operation = start(`${baseUrl}/v1`);
        const guardedOperation = Promise.race([operation, watchdogFailure.promise]);
        settlement = Promise.allSettled([operation, guardedOperation]).then(() => {});
        await run(
          guardedOperation,
          () => requestCount,
          () => connectionClosed,
          () => requestStartedAt,
          requestStarted.promise,
        );
      },
    );
  } finally {
    clearWatchdog(watchdog);
    await settlement;
  }
}

async function withMockedSpeechFetch(
  run: (fetchMock: ReturnType<typeof vi.fn>) => Promise<void>,
  audioLength: number,
) {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(async () => new Response(new Uint8Array(audioLength)));
  globalThis.fetch = fetchMock;
  try {
    await run(fetchMock);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("OpenAI speech public runtime contract", () => {
  let prefsPath: string;

  beforeEach(() => {
    prefsPath = path.join(tmpdir(), `openclaw-openai-tts-${randomUUID()}.json`);
    vi.stubEnv("OPENCLAW_TTS_PREFS", prefsPath);
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_TTS_BASE_URL", "");
    const registry = createEmptyPluginRegistry();
    registry.speechProviders = [
      { pluginId: "openai", provider: buildOpenAISpeechProvider(), source: "test" },
    ];
    setActivePluginRegistry(registry);
  });

  afterEach(() => {
    vi.useRealTimers();
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.unstubAllEnvs();
  });

  it.each([
    { name: "configured environment key", apiKey: "test-openai-key", expected: "openai" },
    { name: "missing environment key", apiKey: "", expected: "" },
  ])("selects OpenAI through public readiness resolution: $name", ({ apiKey, expected }) => {
    vi.stubEnv("OPENAI_API_KEY", apiKey);
    expect(getTtsProvider(resolveTtsConfig({ tts: {} }), prefsPath)).toBe(expected);
  });

  it.each([
    ["gpt-realtime-2.1-mini", "tts-1", true],
    ["tts-1", "gpt-realtime-2.1-mini", false],
  ] as const)(
    "keeps voice inventories separate for ordinary %s and Talk %s",
    async (model, modelId, talkHasNova) => {
      const cfg = createOpenAiSpeechCfg(model);
      cfg.talk = { provider: "openai", providers: { openai: { modelId } } };
      for (const talk of [true, false]) {
        const voices = await ttsRuntime.listSpeechVoices({ provider: "openai", cfg, talk });
        expect(voices.some(({ id }) => id === "nova")).toBe(talk ? talkHasNova : !talkHasNova);
      }
      expect(cfg.talk.providers?.openai?.modelId).toBe(modelId);
    },
  );

  it("uses the saved persona model for Talk without resolving a Talk API key", async () => {
    const cfg = createOpenAiSpeechCfg("tts-1");
    cfg.talk = {
      provider: "openai",
      providers: {
        openai: {
          modelId: "tts-1",
          apiKey: { source: "env", provider: "default", id: "UNAVAILABLE_TALK_KEY" },
        },
      },
    };
    cfg.tts = {
      ...cfg.tts,
      persona: "ordinary",
      personas: {
        ordinary: { providers: { openai: { model: "tts-1" } } },
        narrator: { providers: { openai: { model: "gpt-realtime-2.1-mini" } } },
      },
    };
    const list = async () =>
      (await ttsRuntime.listSpeechVoices({ provider: "openai", cfg, talk: true })).map(
        ({ id }) => id,
      );
    expect(await list()).toContain("nova");
    await writeFile(prefsPath, JSON.stringify({ tts: { persona: "narrator" } }));
    try {
      const voices = await list();
      expect(voices).not.toContain("nova");
      expect(voices).toContain("marin");
    } finally {
      await rm(prefsPath, { force: true });
    }
  });

  it("defers hosted Realtime Mini to one buffered attempt when the caller can play files", async () => {
    const streamSynthesize = vi.fn(async () => {
      throw new Error("unexpected streaming synthesis");
    });
    const registry = createEmptyPluginRegistry();
    registry.speechProviders = [
      {
        pluginId: "openai",
        provider: { ...buildOpenAISpeechProvider(), streamSynthesize },
        source: "test",
      },
    ];
    setActivePluginRegistry(registry);
    const req = {
      text: "Test number 42",
      cfg: createOpenAiSpeechCfg("tts-1"),
      prefsPath,
      disableFallback: true,
      overrides: { providerOverrides: { openai: { model: "gpt-realtime-2.1-mini" } } },
    };
    const result = await ttsRuntime.textToSpeechStream({ ...req, allowBufferedFallback: true });
    expect(result.attempts).toMatchObject([
      { provider: "openai", outcome: "skipped", reasonCode: "unsupported_for_streaming" },
    ]);
    expect(streamSynthesize).not.toHaveBeenCalled();
    await ttsRuntime.textToSpeechStream(req);
    expect(streamSynthesize).toHaveBeenCalledOnce();
    const fallback = vi.fn(async () => {
      throw new Error("fallback stream attempted");
    });
    registry.speechProviders.push({
      pluginId: "alternate",
      provider: {
        id: "alternate",
        label: "Alternate",
        isConfigured: () => true,
        synthesize: async () => {
          throw new Error("unexpected file request");
        },
        streamSynthesize: fallback,
      },
      source: "test",
    });
    setActivePluginRegistry(registry);
    const multiple = await ttsRuntime.textToSpeechStream({
      ...req,
      disableFallback: false,
      allowBufferedFallback: true,
    });
    expect(multiple.attempts?.map(({ provider, outcome }) => [provider, outcome])).toEqual([
      ["openai", "skipped"],
      ["alternate", "failed"],
    ]);
    expect(fallback).toHaveBeenCalledOnce();
    expect(streamSynthesize).toHaveBeenCalledOnce();
  });

  describe("parseTtsDirectives", () => {
    it("accepts custom voices and models when openaiBaseUrl is a non-default endpoint", () => {
      const policy = resolveModelOverridePolicy({ enabled: true });
      const input = "Hello [[tts:voice=kokoro-chinese model=kokoro-v1]] world";
      const result = parseTtsDirectives(input, policy, {
        providerConfigs: {
          openai: { baseUrl: "http://localhost:8880/v1" },
        },
      });
      const openaiOverrides = result.overrides.providerOverrides?.openai as
        | { voice?: string; model?: string }
        | undefined;

      expect(openaiOverrides?.voice).toBe("kokoro-chinese");
      expect(openaiOverrides?.model).toBe("kokoro-v1");
      expect(result.warnings).toHaveLength(0);
    });

    it("rejects unknown voices and models when openaiBaseUrl is the default OpenAI endpoint", () => {
      const policy = resolveModelOverridePolicy({ enabled: true });
      const input = "Hello [[tts:voice=kokoro-chinese model=kokoro-v1]] world";
      const result = parseTtsDirectives(input, policy, {
        providerConfigs: {
          openai: { baseUrl: "https://api.openai.com/v1" },
        },
      });
      const openaiOverrides = result.overrides.providerOverrides?.openai as
        | { voice?: string }
        | undefined;

      expect(openaiOverrides?.voice).toBeUndefined();
      expect(result.warnings).toContain('invalid OpenAI voice "kokoro-chinese"');
    });
  });

  describe("resolveTtsConfig – openai.baseUrl", () => {
    const baseCfg: OpenClawConfig = {
      agents: { defaults: { model: { primary: "openai/gpt-4o-mini" } } },
      tts: {},
    };

    it.each([
      {
        name: "default endpoint",
        cfg: baseCfg,
        env: { OPENAI_TTS_BASE_URL: undefined },
        expected: "https://api.openai.com/v1",
      },
      {
        name: "config wins over env",
        cfg: asLegacyTtsConfig({
          ...baseCfg,
          tts: {
            ...baseCfg.tts,
            providers: { openai: { baseUrl: "http://my-server:9000/v1///" } },
          },
        }),
        env: { OPENAI_TTS_BASE_URL: "http://localhost:8880/v1" },
        expected: "http://my-server:9000/v1",
      },
      {
        name: "env slash trimming",
        cfg: baseCfg,
        env: { OPENAI_TTS_BASE_URL: "http://localhost:8880/v1/" },
        expected: "http://localhost:8880/v1",
      },
    ] as const)(
      "resolves openai.baseUrl from config/env with config precedence and slash trimming: $name",
      (testCase) => {
        withEnv(testCase.env, () => {
          const config = resolveTtsConfig(testCase.cfg);
          const openaiConfig = getResolvedSpeechProviderConfig(config, "openai") as {
            baseUrl?: string;
          };
          expect(openaiConfig.baseUrl, testCase.name).toBe(testCase.expected);
        });
      },
    );

    it("hydrates provider config lazily when no explicit speech provider is configured", () => {
      withEnv({ OPENAI_TTS_BASE_URL: "http://localhost:8880/v1" }, () => {
        const config = resolveTtsConfig(baseCfg);
        const openaiConfig = getResolvedSpeechProviderConfig(config, "openai", baseCfg) as {
          baseUrl?: string;
        };

        expect(config.provider).toBe("");
        expect(openaiConfig.baseUrl).toBe("http://localhost:8880/v1");
      });
    });
  });
  it.each([
    {
      name: "tts-1 telephony omits instructions",
      model: "tts-1",
      expectedInstructions: undefined,
      responseFormat: "pcm",
      run: ttsRuntime.textToSpeechTelephony,
    },
    {
      name: "gpt-4o-mini-tts telephony keeps instructions",
      model: "gpt-4o-mini-tts",
      expectedInstructions: "Speak warmly",
      responseFormat: "pcm",
      run: ttsRuntime.textToSpeechTelephony,
    },
    {
      name: "ordinary synthesis keeps instructions",
      model: "gpt-4o-mini-tts",
      expectedInstructions: "Speak warmly",
      responseFormat: "mp3",
      run: ttsRuntime.synthesizeSpeech,
    },
  ] as const)(
    "forwards OpenAI config through public synthesis: $name",
    async ({ model, expectedInstructions, responseFormat, run }) => {
      await withMockedSpeechFetch(async (fetchMock) => {
        const result = await run({
          text: "Hello there, friendly caller.",
          cfg: createOpenAiSpeechCfg(model),
        });

        expect(result.success).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [, init] = expectDefined(fetchMock.mock.calls[0], "speech fetch call") as [
          string,
          RequestInit,
        ];
        expect(typeof init.body).toBe("string");
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        expect(body).toMatchObject({
          input: "Hello there, friendly caller.",
          model,
          voice: "alloy",
          response_format: responseFormat,
        });
        expect(body.instructions).toBe(expectedInstructions);
      }, 2);
    },
  );

  it.each(
    [
      {
        name: "ordinary synthesis",
        run: async (cfg: OpenClawConfig, timeoutMs: number) =>
          await ttsRuntime.textToSpeech({
            text: "Hello from the timeout contract.",
            cfg,
            disableFallback: true,
            timeoutMs,
          }),
      },
      {
        name: "telephony synthesis",
        run: async (cfg: OpenClawConfig, timeoutMs: number) =>
          await ttsRuntime.textToSpeechTelephony({
            text: "Hello from the telephony timeout contract.",
            cfg,
            timeoutMs,
          }),
      },
    ].flatMap(({ name, run }) =>
      [false, true].map((partialBody) => ({
        name,
        run,
        partialBody,
        stage: partialBody ? "response body" : "response headers",
      })),
    ),
  )(
    "aborts stalled OpenAI $name waiting for $stage within the caller timeout",
    { timeout: TIMEOUT_CASE_MS },
    async (testCase) => {
      if (!testCase.partialBody) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      await withHangingSpeechServer(
        testCase.partialBody,
        (baseUrl) => {
          const cfg = asLegacyTtsConfig({
            tts: {
              provider: "openai",
              providers: {
                openai: {
                  apiKey: "test-api-key",
                  baseUrl,
                  model: "gpt-4o-mini-tts",
                  voice: "alloy",
                },
              },
            },
          });
          return testCase.run(cfg, REQUEST_TIMEOUT_MS);
        },
        async (
          operation,
          getRequestCount,
          isConnectionClosed,
          getRequestStartedAt,
          requestStarted,
        ) => {
          if (!testCase.partialBody) {
            await Promise.race([requestStarted, operation]);
            await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
          }
          const result = await operation;

          expect(result.success).toBe(false);
          expect(result.error).toMatch(/aborted|timeout|timed out/i);
          expect(getRequestCount()).toBe(1);
          expect(Date.now() - getRequestStartedAt()).toBeLessThan(STALLED_REQUEST_WATCHDOG_MS);
          await vi.waitFor(() => expect(isConnectionClosed()).toBe(true), {
            timeout: STALLED_REQUEST_WATCHDOG_MS,
          });
        },
      );
    },
  );

  it("fails and drains a connection that never starts a speech request", async () => {
    let settled = false;
    const fixture = withHangingSpeechServer(
      false,
      async (baseUrl) => {
        const endpoint = new URL(baseUrl);
        const socket = connect({ host: endpoint.hostname, port: Number(endpoint.port) });
        await new Promise<void>((resolve, reject) => {
          socket.once("close", () => resolve());
          socket.once("error", reject);
        });
        settled = true;
      },
      async (operation) => {
        await operation;
      },
    );

    await expect(fixture).rejects.toThrow(/did not time out.*requests=0/);
    expect(settled).toBe(true);
  });

  it("settles interrupted synthesis after socket teardown before returning the watchdog failure", async () => {
    const interrupted = createDeferred<void>();
    const finish = createDeferred<void>();
    const watchdogError = new Error("speech watchdog failed");
    let settled = false;
    const fixture = withHangingSpeechServer(
      false,
      async (baseUrl) => {
        await fetch(baseUrl).catch(() => undefined);
        interrupted.resolve();
        await finish.promise;
        throw new Error("speech interrupted during fixture teardown");
      },
      async (_operation, getRequestCount) => {
        await vi.waitFor(() => expect(getRequestCount()).toBe(1));
        throw watchdogError;
      },
    );
    const outcome = fixture.then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await interrupted.promise;
      expect(settled).toBe(false);
    } finally {
      finish.resolve();
      expect(await outcome).toBe(watchdogError);
    }
  });
});
