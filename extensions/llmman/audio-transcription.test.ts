import { lookup as dnsLookup } from "node:dns/promises";
import fs from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import path from "node:path";
import { buffer as consumeBuffer } from "node:stream/consumers";
import { inspect } from "node:util";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveFfmpegBin } from "openclaw/plugin-sdk/media-ffmpeg";
import { transcribeAudioFile } from "openclaw/plugin-sdk/media-understanding-runtime";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { postTranscriptionRequest, ProviderHttpError } from "openclaw/plugin-sdk/provider-http";
import { withEnvAsync, withServer, withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { isSpeechReadyWav } from "./speech-wav.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const overrides = { lookup: vi.fn(actual.lookup) };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>();
  return { ...actual, postTranscriptionRequest: vi.fn(actual.postTranscriptionRequest) };
});

const SPEECH_MODEL = "hf.co/nvidia/nemotron-speech-streaming-en-0.6b";
const manifest = JSON.parse(
  await fs.readFile(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
);

function wav(sampleRate: number, channels = 1, seconds = 0.1): Buffer {
  const pcm = Buffer.alloc(Math.round(sampleRate * channels * seconds) * 2);
  for (let index = 0; index < pcm.length; index += 2) {
    pcm.writeInt16LE(Math.round(Math.sin(index / 20) * 8000), index);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

type Capture = {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  form: FormData;
};

async function withDaemon(
  audio: Buffer,
  run: (params: {
    baseUrl: string;
    filePath: string;
    requests: Capture[];
    cfg: (provider?: Record<string, unknown>, model?: string) => OpenClawConfig;
  }) => Promise<void>,
  respond: (res: ServerResponse) => void = (res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: "local transcript" }));
  },
) {
  await withTempHome(
    async (home) => {
      const filePath = `${home}/voice.wav`;
      await fs.writeFile(filePath, audio);
      const requests: Capture[] = [];
      await withServer(
        (req, res) => {
          void (async () => {
            const form = await new Response(await consumeBuffer(req), {
              headers: { "content-type": req.headers["content-type"] ?? "" },
            }).formData();
            requests.push({ url: req.url ?? "", headers: req.headers, form });
            respond(res);
          })().catch((error: unknown) =>
            res.destroy(error instanceof Error ? error : new Error(String(error))),
          );
        },
        async (origin) => {
          const baseUrl = `${origin}/v1`;
          const cfg = (
            provider?: Record<string, unknown>,
            model: string | undefined = SPEECH_MODEL,
          ) =>
            ({
              plugins: { allow: ["llmman"], entries: { llmman: { enabled: true } } },
              ...(provider
                ? { models: { providers: { llmman: { baseUrl, models: [], ...provider } } } }
                : {}),
              tools: {
                media: {
                  models: [
                    {
                      provider: "llmman",
                      capabilities: ["audio"],
                      ...(model ? { model } : {}),
                      ...(provider ? {} : { baseUrl, request: { allowPrivateNetwork: true } }),
                    },
                  ],
                  audio: { enabled: true },
                },
              },
            }) as OpenClawConfig;
          await run({ baseUrl, filePath, requests, cfg });
        },
      );
    },
    { env: { LLMMAN_API_KEY: undefined } },
  );
}

const registered = () => capturePluginRegistration(plugin).mediaUnderstandingProviders[0]!;

function endpointCfg(params: {
  providerBaseUrl?: string;
  entryBaseUrl?: string;
  audioBaseUrl?: string;
  apiKey?: string;
}): OpenClawConfig {
  return {
    plugins: { allow: ["llmman"], entries: { llmman: { enabled: true } } },
    models: {
      providers: {
        llmman: {
          ...(params.providerBaseUrl ? { baseUrl: params.providerBaseUrl } : {}),
          ...(params.apiKey ? { apiKey: params.apiKey } : {}),
          request: { allowPrivateNetwork: true },
          models: [],
        },
      },
    },
    tools: {
      media: {
        models: [
          {
            provider: "llmman",
            capabilities: ["audio"],
            model: SPEECH_MODEL,
            ...(params.entryBaseUrl ? { baseUrl: params.entryBaseUrl } : {}),
          },
        ],
        audio: { enabled: true, ...(params.audioBaseUrl ? { baseUrl: params.audioBaseUrl } : {}) },
      },
    },
  } as OpenClawConfig;
}

function withLlmmanEnv<T>(run: () => Promise<T>, apiKey?: string): Promise<T> {
  return withTempHome(async () => await run(), { env: { LLMMAN_API_KEY: apiKey } });
}

async function captureStrictUpload<T>(run: () => Promise<T>) {
  const upload = vi.mocked(postTranscriptionRequest);
  upload.mockClear();
  upload.mockImplementationOnce(async () => ({
    response: new Response(JSON.stringify({ text: "strict transcript" })),
    finalUrl: "http://llmman-box.example:17434/v1/audio/transcriptions",
    release: async () => {},
  }));
  const result = await run();
  expect(upload).toHaveBeenCalledTimes(1);
  return { result, params: upload.mock.calls[0]![0] };
}

function transcribeWithContext(params: {
  fetchFn: typeof fetch;
  baseUrl?: string;
  cfg?: OpenClawConfig;
  request?: {
    allowPrivateNetwork?: boolean;
    proxy?: { mode: "env-proxy" } | { mode: "explicit-proxy"; url: string };
  };
  timeoutMs?: number;
}) {
  return registered().transcribeAudioWithContext!({
    cfg: params.cfg ?? endpointCfg({}),
    buffer: wav(16_000),
    fileName: "voice.wav",
    mime: "audio/wav",
    model: SPEECH_MODEL,
    timeoutMs: params.timeoutMs ?? 5000,
    fetchFn: params.fetchFn,
    ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
    ...(params.request ? { request: params.request } : {}),
  });
}

describe("llmman speech to text provider", () => {
  it("registers an audio provider that auto-detection cannot pick on its own", () => {
    expect(capturePluginRegistration(plugin).mediaUnderstandingProviders).toEqual([
      {
        id: "llmman",
        capabilities: ["audio"],
        inheritConfiguredImageCapability: true,
        sharedEntryCapabilities: ["image"],
        autoSelect: { audio: false },
        isAudioConfigured: expect.any(Function),
        transcribeAudioWithContext: expect.any(Function),
      },
    ]);
    expect(manifest.contracts.mediaUnderstandingProviders).toEqual(["llmman"]);
    expect(manifest.mediaUnderstandingProviderMetadata).toEqual({
      llmman: { capabilities: ["audio"] },
    });
  });

  it("sends the key, headers and model to the configured daemon", async () => {
    const audio = wav(16_000);
    await withDaemon(audio, async ({ cfg, filePath, requests }) => {
      const result = await transcribeAudioFile({
        cfg: cfg({
          apiKey: "daemon-key",
          headers: { "x-team": "voice" },
          request: { allowPrivateNetwork: true },
        }),
        filePath,
        mime: "audio/wav",
      });
      expect(result).toMatchObject({
        text: "local transcript",
        provider: "llmman",
        model: SPEECH_MODEL,
        decision: { outcome: "success" },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("/v1/audio/transcriptions");
      expect(requests[0]?.headers).toMatchObject({
        authorization: "Bearer daemon-key",
        "x-team": "voice",
      });
      const form = requests[0]!.form;
      expect(form.get("model")).toBe(SPEECH_MODEL);
      expect(form.get("response_format")).toBe("json");
      const file = form.get("file") as File;
      expect(file.name).toBe("speech.wav");
      expect(Buffer.from(await file.arrayBuffer())).toEqual(audio);
    });
  });

  it("sends no Authorization header to a keyless loopback daemon", async () => {
    await withDaemon(wav(16_000), async ({ cfg, filePath, requests }) => {
      const result = await transcribeAudioFile({ cfg: cfg(), filePath, mime: "audio/wav" });
      expect(result.text).toBe("local transcript");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.headers.authorization).toBeUndefined();
    });
  });

  it("uses the default loopback base URL when none is configured", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ text: "default url" })),
    );
    const result = await withLlmmanEnv(() => transcribeWithContext({ fetchFn }));
    expect(result).toMatchObject({ ok: true, value: { text: "default url", model: SPEECH_MODEL } });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:17434/v1/audio/transcriptions");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  });

  describe("effective endpoint", () => {
    const REMOTE = "http://gpu-box.invalid:17434/v1";

    it("allows keyless access for a loopback entry address when the provider address is remote", async () => {
      await withDaemon(wav(16_000), async ({ baseUrl, filePath, requests }) => {
        const result = await transcribeAudioFile({
          cfg: endpointCfg({ providerBaseUrl: REMOTE, entryBaseUrl: baseUrl }),
          filePath,
          mime: "audio/wav",
        });
        expect(result.text).toBe("local transcript");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.headers.authorization).toBeUndefined();
      });
    });

    it("allows keyless access for a loopback audio section address when the provider address is remote", async () => {
      await withDaemon(wav(16_000), async ({ baseUrl, filePath, requests }) => {
        const result = await transcribeAudioFile({
          cfg: endpointCfg({ providerBaseUrl: REMOTE, audioBaseUrl: baseUrl }),
          filePath,
          mime: "audio/wav",
        });
        expect(result.text).toBe("local transcript");
        expect(requests).toHaveLength(1);
      });
    });

    it.each(["entryBaseUrl", "audioBaseUrl"] as const)(
      "sends nothing to a remote %s without a key when the provider address is loopback",
      async (field) => {
        await withDaemon(wav(16_000), async ({ baseUrl, filePath, requests }) => {
          const error = await transcribeAudioFile({
            cfg: endpointCfg({ providerBaseUrl: baseUrl, [field]: REMOTE }),
            filePath,
            mime: "audio/wav",
          }).catch((caught: unknown) => caught);
          expect(String(error)).toMatch(/will not send audio to http:\/\/gpu-box\.invalid:17434/);
          expect(String(error)).toMatch(/models\.providers\.llmman\.apiKey/);
          expect(String(error)).not.toMatch(/not reachable/);
          expect(requests).toHaveLength(0);
        });
      },
    );

    it("sends nothing to a remote provider address without a key", async () => {
      await withDaemon(wav(16_000), async ({ filePath, requests }) => {
        await expect(
          transcribeAudioFile({
            cfg: endpointCfg({ providerBaseUrl: REMOTE }),
            filePath,
            mime: "audio/wav",
          }),
        ).rejects.toThrow(/will not send audio to http:\/\/gpu-box\.invalid:17434.*apiKey/);
        expect(requests).toHaveLength(0);
      });
    });

    it("sends the provider key to a remote address set on the entry", async () => {
      const fetchFn = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ text: "remote transcript" })),
      );
      const result = await withLlmmanEnv(() =>
        transcribeWithContext({
          fetchFn,
          baseUrl: "http://192.0.2.10:17434/v1",
          cfg: endpointCfg({ providerBaseUrl: "http://127.0.0.1:1/v1", apiKey: "daemon-key" }),
        }),
      );
      expect(result).toMatchObject({ ok: true, value: { text: "remote transcript" } });
      const [url, init] = fetchFn.mock.calls[0]!;
      expect(url).toBe("http://192.0.2.10:17434/v1/audio/transcriptions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer daemon-key");
    });

    it("rejects a remote address without a key before any upload", async () => {
      const fetchFn = vi.fn<typeof fetch>();
      const result = await withLlmmanEnv(() =>
        transcribeWithContext({ fetchFn, baseUrl: "http://192.0.2.10:17434/v1" }),
      );
      expect(result).toMatchObject({ ok: false });
      expect(String((result as { error: unknown }).error)).toMatch(
        /will not send audio to http:\/\/192\.0\.2\.10:17434.*LLMMAN_API_KEY/,
      );
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it.each([
      ["no model", "", "http://127.0.0.1:17434/v1", undefined, false],
      ["loopback without a key", SPEECH_MODEL, "http://127.0.0.1:17434/v1", undefined, true],
      ["localhost without a key", SPEECH_MODEL, "http://localhost:17434/v1", undefined, true],
      ["IPv6 loopback without a key", SPEECH_MODEL, "http://[::1]:17434/v1", undefined, true],
      ["the default address without a key", SPEECH_MODEL, undefined, undefined, true],
      [
        "a remote address without a key",
        SPEECH_MODEL,
        "http://gpu-box.local:17434/v1",
        undefined,
        false,
      ],
      [
        "a remote address with a key",
        SPEECH_MODEL,
        "https://llmman.example/v1",
        "daemon-key",
        true,
      ],
      ["a remote address, key, no model", "", "https://llmman.example/v1", "daemon-key", false],
      ["loopback with a key", SPEECH_MODEL, "http://127.0.0.1:17434/v1", "daemon-key", true],
      [
        "loopback with the local placeholder",
        SPEECH_MODEL,
        "http://127.0.0.1:17434/v1",
        "llmman-local",
        true,
      ],
      [
        "localhost with the local placeholder",
        SPEECH_MODEL,
        "http://localhost:17434/v1",
        "llmman-local",
        true,
      ],
      [
        "the default address with the local placeholder",
        SPEECH_MODEL,
        undefined,
        "llmman-local",
        true,
      ],
      [
        "a LAN address with the local placeholder",
        SPEECH_MODEL,
        "http://192.168.1.50:17434/v1",
        "llmman-local",
        false,
      ],
      [
        "a remote host with the local placeholder",
        SPEECH_MODEL,
        "https://llmman.example/v1",
        " LLMMAN-Local ",
        false,
      ],
    ])("reports readiness for %s", async (_name, model, baseUrl, apiKey, ready) => {
      const cfg = endpointCfg({ providerBaseUrl: "http://127.0.0.1:1/v1", apiKey });
      expect(
        await withLlmmanEnv(async () =>
          registered().isAudioConfigured!({ cfg, model, ...(baseUrl ? { baseUrl } : {}) }),
        ),
      ).toBe(ready);
    });

    it("counts a key from the environment as credentials for a remote address", async () => {
      const cfg = endpointCfg({ providerBaseUrl: "http://127.0.0.1:1/v1" });
      const baseUrl = "https://llmman.example/v1";
      expect(
        await withLlmmanEnv(
          async () => registered().isAudioConfigured!({ cfg, model: SPEECH_MODEL, baseUrl }),
          "env-key",
        ),
      ).toBe(true);
    });
    describe("local placeholder key", () => {
      const placeholderCfg = (providerBaseUrl: string) =>
        endpointCfg({ providerBaseUrl, apiKey: "llmman-local" });

      it.each(["http://192.0.2.10:17434/v1", "https://llmman.example/v1"])(
        "sends nothing to %s",
        async (baseUrl) => {
          const fetchFn = vi.fn<typeof fetch>();
          const result = await withLlmmanEnv(() =>
            transcribeWithContext({
              fetchFn,
              baseUrl,
              cfg: placeholderCfg("http://127.0.0.1:1/v1"),
            }),
          );
          expect(result).toMatchObject({ ok: false });
          expect(String((result as { error: unknown }).error)).toMatch(
            /will not send audio to .*without an API key.*models\.providers\.llmman\.apiKey/,
          );
          expect(fetchFn).not.toHaveBeenCalled();
        },
      );

      it("sends nothing when the provider address itself is remote", async () => {
        await withDaemon(wav(16_000), async ({ filePath, requests }) => {
          await expect(
            transcribeAudioFile({
              cfg: placeholderCfg("http://gpu-box.invalid:17434/v1"),
              filePath,
              mime: "audio/wav",
            }),
          ).rejects.toThrow(/will not send audio to http:\/\/gpu-box\.invalid:17434.*apiKey/);
          expect(requests).toHaveLength(0);
        });
      });

      it("keeps sending it to a loopback daemon", async () => {
        const fetchFn = vi.fn<typeof fetch>(
          async () => new Response(JSON.stringify({ text: "local" })),
        );
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({
            fetchFn,
            baseUrl: "http://127.0.0.1:17434/v1",
            cfg: placeholderCfg("http://127.0.0.1:1/v1"),
          }),
        );
        expect(result).toMatchObject({ ok: true, value: { text: "local" } });
        expect(new Headers(fetchFn.mock.calls[0]![1]?.headers).get("authorization")).toBe(
          "Bearer llmman-local",
        );
      });

      it("is not tried as a rotation key at a remote address", async () => {
        const fetchFn = vi.fn<typeof fetch>(
          async () => new Response("rate limit exceeded", { status: 429 }),
        );
        const cfg = endpointCfg({
          providerBaseUrl: "http://127.0.0.1:1/v1",
          apiKey: "daemon-key",
        });
        await withTempHome(
          async () => {
            await transcribeWithContext({
              fetchFn,
              baseUrl: "http://192.0.2.10:17434/v1",
              cfg,
            }).catch(() => undefined);
          },
          { env: { LLMMAN_API_KEY: undefined, LLMMAN_API_KEYS: "llmman-local" } },
        );
        const sent = fetchFn.mock.calls.map(([, init]) =>
          new Headers(init?.headers).get("authorization"),
        );
        expect(sent.length).toBeGreaterThan(0);
        expect(sent).not.toContain("Bearer llmman-local");
      });
    });

    describe("network policy", () => {
      const policy = (allowPrivateNetwork: boolean | undefined) =>
        allowPrivateNetwork === undefined ? undefined : { allowPrivateNetwork };
      it.each([
        ["loopback", "http://127.0.0.1:17434/v1", "daemon-key", false, false],
        ["localhost", "http://localhost:17434/v1", undefined, false, false],
        ["IPv6 loopback", "http://[::1]:17434/v1", undefined, false, false],
        ["a LAN address", "http://192.168.1.50:17434/v1", "daemon-key", false, false],
        ["a .local name", "http://spark.local:17434/v1", "daemon-key", false, false],
        ["the default address", undefined, undefined, false, false],
        ["a public name", "https://llmman.example/v1", "daemon-key", false, true],
        ["loopback, private network allowed", "http://127.0.0.1:17434/v1", undefined, true, true],
        ["loopback, nothing set", "http://127.0.0.1:17434/v1", undefined, undefined, true],
        [
          "a LAN address, nothing set",
          "http://192.168.1.50:17434/v1",
          "daemon-key",
          undefined,
          true,
        ],
      ])("reports readiness for %s", async (_name, baseUrl, apiKey, allow, ready) => {
        const cfg = endpointCfg({ providerBaseUrl: "http://127.0.0.1:1/v1", apiKey });
        expect(
          await withLlmmanEnv(async () =>
            registered().isAudioConfigured!({
              cfg,
              model: SPEECH_MODEL,
              ...(baseUrl ? { baseUrl } : {}),
              ...(policy(allow) ? { request: policy(allow) } : {}),
            }),
          ),
        ).toBe(ready);
      });

      describe("a name that resolves to a private address", () => {
        const NAME = "llmman-box.example";
        const lookup = vi.mocked(dnsLookup);
        const baseUrl = `http://${NAME}:17434/v1`;
        const resolveTo = (address: string) => {
          lookup.mockReset();
          lookup.mockImplementation((async () => [{ address, family: 4 }]) as never);
        };
        afterEach(() => {
          lookup.mockReset();
        });

        it("reports ready from configuration alone, without a lookup", async () => {
          resolveTo("192.168.1.50");
          const cfg = endpointCfg({
            providerBaseUrl: "http://127.0.0.1:1/v1",
            apiKey: "daemon-key",
          });
          expect(
            await withLlmmanEnv(async () =>
              registered().isAudioConfigured!({
                cfg,
                model: SPEECH_MODEL,
                baseUrl,
                request: { allowPrivateNetwork: false },
              }),
            ),
          ).toBe(true);
          expect(lookup).not.toHaveBeenCalled();
        });

        it("refuses the upload with no request and names the setting", async () => {
          resolveTo("192.168.1.50");
          const calls: unknown[] = [];
          const fetchFn: typeof fetch = async (input) => {
            calls.push(input);
            return new Response("{}");
          };
          const cfg = endpointCfg({
            providerBaseUrl: "http://127.0.0.1:1/v1",
            apiKey: "daemon-key",
          });
          const error = await withLlmmanEnv(() =>
            transcribeWithContext({
              fetchFn,
              baseUrl,
              cfg,
              request: { allowPrivateNetwork: false },
            }),
          ).then(
            () => undefined,
            (caught: unknown) => caught,
          );
          expect(String(error)).toMatch(
            /Blocked: http:\/\/llmman-box\.example:17434 resolves to a private.*request\.allowPrivateNetwork is false/,
          );
          expect(lookup).toHaveBeenCalledWith(NAME, { all: true });
          expect(calls).toEqual([]);
        });

        it.each([
          { mode: "env-proxy" },
          { mode: "explicit-proxy", url: "http://127.0.0.1:3128" },
        ] as const)(
          "refuses a configured $mode override before any lookup when private access is refused",
          async (proxy) => {
            resolveTo("93.184.216.34");
            const fetchFn = vi.fn<typeof fetch>();
            const cfg = endpointCfg({
              providerBaseUrl: "http://127.0.0.1:1/v1",
              apiKey: "daemon-key",
            });
            const result = await withLlmmanEnv(() =>
              transcribeWithContext({
                fetchFn,
                baseUrl,
                cfg,
                request: { allowPrivateNetwork: false, proxy },
              }),
            );
            expect(result).toMatchObject({ ok: false });
            expect(String((result as { error: unknown }).error)).toMatch(/request\.proxy/);
            expect(lookup).not.toHaveBeenCalled();
            expect(fetchFn).not.toHaveBeenCalled();
          },
        );

        it("does not hand the upload to the runner's fetch when private access is refused", async () => {
          resolveTo("93.184.216.34");
          const fetchFn = vi.fn<typeof fetch>(
            async () => new Response(JSON.stringify({ text: "via runner fetch" })),
          );
          const cfg = endpointCfg({
            providerBaseUrl: "http://127.0.0.1:1/v1",
            apiKey: "daemon-key",
          });
          const { result, params } = await captureStrictUpload(() =>
            withLlmmanEnv(() =>
              transcribeWithContext({
                fetchFn,
                baseUrl,
                cfg,
                request: { allowPrivateNetwork: false },
              }),
            ),
          );
          expect(result).toMatchObject({ ok: true, value: { text: "strict transcript" } });
          expect(params).toMatchObject({
            mode: "strict",
            allowPrivateNetwork: false,
            fetchFn: globalThis.fetch,
          });
          expect(params.dispatcherPolicy).toBeUndefined();
          expect(fetchFn).not.toHaveBeenCalled();
          await withLlmmanEnv(() => transcribeWithContext({ fetchFn, baseUrl, cfg }));
          expect(fetchFn).toHaveBeenCalledTimes(1);
        });

        it("uploads when private network access is not refused", async () => {
          resolveTo("192.168.1.50");
          const fetchFn = vi.fn<typeof fetch>(
            async () => new Response(JSON.stringify({ text: "lan transcript" })),
          );
          const cfg = endpointCfg({
            providerBaseUrl: "http://127.0.0.1:1/v1",
            apiKey: "daemon-key",
          });
          const result = await withLlmmanEnv(() =>
            transcribeWithContext({ fetchFn, baseUrl, cfg }),
          );
          expect(result).toMatchObject({ ok: true, value: { text: "lan transcript" } });
          expect(fetchFn).toHaveBeenCalledTimes(1);
        });
      });

      describe("with an HTTP proxy selected by the environment", () => {
        const NAME = "llmman-box.example";
        const baseUrl = `http://${NAME}:17434/v1`;
        const lookup = vi.mocked(dnsLookup);
        const resolveTo = (address: string) => {
          lookup.mockReset();
          lookup.mockImplementation((async () => [{ address, family: 4 }]) as never);
        };
        afterEach(() => {
          lookup.mockReset();
        });

        type ProxyRun = {
          proxyLines: string[];
          daemonLines: string[];
          env: Record<string, string | undefined>;
        };

        async function withProxy(run: (params: ProxyRun) => Promise<void>) {
          const proxyLines: string[] = [];
          const daemonLines: string[] = [];
          const sockets = new Set<Socket>();
          const track = (server: Server) =>
            server.on("connection", (socket) => {
              sockets.add(socket);
              socket.once("close", () => sockets.delete(socket));
            });
          const listen = async (server: Server) => {
            track(server);
            await new Promise<void>((resolve) => {
              server.listen(0, "127.0.0.1", () => resolve());
            });
            return (server.address() as AddressInfo).port;
          };
          const daemon = createServer((req, res) => {
            req.resume();
            req.on("end", () => {
              daemonLines.push(`${req.method} ${req.url}`);
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify({ text: "went through the proxy" }));
            });
          });
          const proxy = createServer((req, res) => {
            proxyLines.push(`${req.method} ${req.url}`);
            res.writeHead(502).end();
          });
          const daemonPort = await listen(daemon);
          proxy.on("connect", (req, socket) => {
            proxyLines.push(`CONNECT ${req.url}`);
            const upstream = netConnect(daemonPort, "127.0.0.1", () => {
              socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
              upstream.pipe(socket);
              socket.pipe(upstream);
            });
            upstream.on("error", () => socket.destroy());
            socket.on("error", () => upstream.destroy());
          });
          const origin = `http://127.0.0.1:${await listen(proxy)}`;
          try {
            await run({
              proxyLines,
              daemonLines,
              env: {
                HTTP_PROXY: origin,
                http_proxy: origin,
                HTTPS_PROXY: undefined,
                https_proxy: undefined,
                NO_PROXY: undefined,
                no_proxy: undefined,
                OPENCLAW_PROXY_ACTIVE: undefined,
              },
            });
          } finally {
            for (const socket of sockets) {
              socket.destroy();
            }
            await Promise.all(
              [daemon, proxy].map(
                (server) =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                  }),
              ),
            );
          }
        }

        const cfg = () =>
          endpointCfg({ providerBaseUrl: "http://127.0.0.1:1/v1", apiKey: "daemon-key" });
        const transcribe = (env: ProxyRun["env"], allow: boolean | undefined) =>
          withTempHome(
            async () =>
              await transcribeWithContext({
                fetchFn: fetch,
                baseUrl,
                cfg: cfg(),
                ...(allow === undefined ? {} : { request: { allowPrivateNetwork: allow } }),
              }),
            { env: { LLMMAN_API_KEY: undefined, ...env } },
          );

        it("sends nothing to the proxy for a name that resolves privately when private access is refused", async () => {
          resolveTo("192.168.1.50");
          await withProxy(async ({ proxyLines, daemonLines, env }) => {
            const error = await transcribe(env, false).then(
              () => undefined,
              (caught: unknown) => caught,
            );
            expect(String(error)).toMatch(
              /Blocked: http:\/\/llmman-box\.example:17434 resolves to a private.*request\.allowPrivateNetwork is false/,
            );
            expect(lookup).toHaveBeenCalledWith(NAME, { all: true });
            expect(proxyLines).toEqual([]);
            expect(daemonLines).toEqual([]);
          });
        });

        it("does not use the proxy for a name that resolves publicly when private access is refused", async () => {
          resolveTo("93.184.216.34");
          await withProxy(async ({ proxyLines, daemonLines, env }) => {
            const { result, params } = await captureStrictUpload(() =>
              withTempHome(
                async () =>
                  await transcribeWithContext({
                    fetchFn: fetch,
                    baseUrl,
                    cfg: cfg(),
                    request: { allowPrivateNetwork: false },
                  }),
                { env: { LLMMAN_API_KEY: undefined, ...env } },
              ),
            );
            expect(result).toMatchObject({ ok: true, value: { text: "strict transcript" } });
            expect(params).toMatchObject({ mode: "strict", allowPrivateNetwork: false });
            expect(params.dispatcherPolicy).toBeUndefined();
            expect(proxyLines).toEqual([]);
            expect(daemonLines).toEqual([]);
          });
        });

        it("keeps the proxy route when private access is allowed", async () => {
          resolveTo("192.168.1.50");
          await withProxy(async ({ proxyLines, daemonLines, env }) => {
            await expect(transcribe(env, undefined)).resolves.toMatchObject({
              ok: true,
              value: { text: "went through the proxy" },
            });
            expect(proxyLines).toEqual([`CONNECT ${NAME}:17434`]);
            expect(daemonLines).toEqual(["POST /v1/audio/transcriptions"]);
          });
        });

        it("still reports ready from configuration alone", async () => {
          resolveTo("192.168.1.50");
          await withProxy(async ({ env }) => {
            const ready = await withTempHome(
              async () =>
                registered().isAudioConfigured!({
                  cfg: cfg(),
                  model: SPEECH_MODEL,
                  baseUrl,
                  request: { allowPrivateNetwork: false },
                }),
              { env: { LLMMAN_API_KEY: undefined, ...env } },
            );
            expect(ready).toBe(true);
            expect(lookup).not.toHaveBeenCalled();
          });
        });
      });

      it("refuses the upload for the same reason before converting or sending", async () => {
        const fetchFn = vi.fn<typeof fetch>();
        const request = { allowPrivateNetwork: false };
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({ fetchFn, baseUrl: "http://127.0.0.1:17434/v1", request }),
        );
        expect(result).toMatchObject({ ok: false });
        expect(String((result as { error: unknown }).error)).toMatch(/Blocked hostname/);
        expect(fetchFn).not.toHaveBeenCalled();
      });
    });
  });

  it("says how to start llmman when nothing answers", async () => {
    await withDaemon(wav(16_000), async ({ cfg, filePath }) => {
      await expect(
        transcribeAudioFile({
          cfg: cfg({ baseUrl: "http://127.0.0.1:1/v1", apiKey: "daemon-key" }),
          filePath,
          mime: "audio/wav",
        }),
      ).rejects.toThrow(/llmman is not reachable at http:\/\/127\.0\.0\.1:1.*llmman serve/);
    });
  });

  describe("configured address", () => {
    const PREFIX = "gw-prefix-41";
    const QUERY_VALUE = "qv-9f2e1";
    const USER = "alice-user";
    const PASSWORD = "s3cr3t-pass";
    const ROUTE = "/audio/transcriptions";

    type Answer = { status: number; body?: string; headers?: Record<string, string> };

    async function withRouteServer(
      answer: (target: string, authorization: string | undefined) => Answer,
      run: (params: { origin: string; filePath: string; lines: string[] }) => Promise<void>,
      options: { audio?: Buffer; env?: Record<string, string | undefined> } = {},
    ) {
      await withTempHome(
        async (home) => {
          const filePath = `${home}/voice.wav`;
          await fs.writeFile(filePath, options.audio ?? wav(16_000));
          const lines: string[] = [];
          await withServer(
            (req, res) => {
              req.resume();
              req.on("end", () => {
                const target = req.url ?? "";
                lines.push(`${req.method} ${target}`);
                const {
                  status,
                  body = "",
                  headers = {},
                } = answer(target, req.headers.authorization);
                res.writeHead(status, headers);
                res.end(body);
              });
            },
            async (origin) => await run({ origin, filePath, lines }),
          );
        },
        { env: { LLMMAN_API_KEY: undefined, ...options.env } },
      );
    }

    const transcribeFile = (baseUrl: string, filePath: string) =>
      transcribeAudioFile({
        cfg: endpointCfg({ providerBaseUrl: baseUrl, apiKey: "daemon-key" }),
        filePath,
        mime: "audio/wav",
      });

    const failure = async (promise: Promise<unknown>) =>
      (await promise.then(
        () => undefined,
        (caught: unknown) => caught,
      )) as (Error & Partial<ProviderHttpError>) | undefined;

    describe("supported forms", () => {
      it.each([
        ["a path prefix and the version", `/${PREFIX}/v1`, `/${PREFIX}/v1${ROUTE}`],
        ["the version only", "/v1", `/v1${ROUTE}`],
        ["a trailing slash", `/${PREFIX}/v1/`, `/${PREFIX}/v1${ROUTE}`],
        ["no path", "", ROUTE],
        ["dots, underscores and tildes in a segment", "/a.b_c~d-1/v1", `/a.b_c~d-1/v1${ROUTE}`],
      ])("sends the upload to the route under the path: %s", async (_name, routePath, expected) => {
        await withRouteServer(
          (target) =>
            target === expected
              ? { status: 200, body: JSON.stringify({ text: "routed" }) }
              : { status: 404, body: `no route ${target}` },
          async ({ origin, filePath, lines }) => {
            await expect(transcribeFile(`${origin}${routePath}`, filePath)).resolves.toMatchObject({
              text: "routed",
            });
            expect(lines).toEqual([`POST ${expected}`]);
          },
        );
      });
    });

    describe("refused forms", () => {
      const prefixed = (origin: string) => `${origin}/${PREFIX}/v1`;
      it.each([
        [
          "a query",
          (origin: string) => `${prefixed(origin)}?region=${QUERY_VALUE}`,
          "it contains a query or fragment",
        ],
        [
          "a short query value",
          (origin: string) => `${prefixed(origin)}?r=eu`,
          "it contains a query or fragment",
        ],
        ["an empty query", (origin: string) => `${prefixed(origin)}?`, "it contains a query"],
        [
          "a fragment",
          (origin: string) => `${prefixed(origin)}#${QUERY_VALUE}`,
          "a query or fragment",
        ],
        [
          "a user name and password",
          (origin: string) => prefixed(origin).replace("//", `//${USER}:${PASSWORD}@`),
          "it contains a user name or password",
        ],
        [
          "a user name only",
          (origin: string) => prefixed(origin).replace("//", `//${USER}@`),
          "user name",
        ],
        [
          "an encoded path character",
          (origin: string) => `${origin}/${PREFIX}%2Fv1`,
          "its path may only hold letters",
        ],
        [
          "an encoded dot segment",
          (origin: string) => `${origin}/${PREFIX}/%2e%2e/v1`,
          "its path may only hold letters",
        ],
        [
          "a dot segment",
          (origin: string) => `${origin}/${PREFIX}/../v1`,
          "its path may only hold letters",
        ],
        [
          "a backslash in the path",
          (origin: string) => `${origin}/${PREFIX}\\v1`,
          "its path may only hold letters",
        ],
        [
          "a space in the path",
          (origin: string) => `${origin}/${PREFIX} x/v1`,
          "its path may only hold letters",
        ],
        [
          "an empty path segment",
          (origin: string) => `${origin}/${PREFIX}//v1`,
          "its path may only hold letters",
        ],
        [
          "a scheme that is not http",
          (origin: string) => prefixed(origin).replace("http:", "ftp:"),
          "it is not an http or https address",
        ],
      ])("refuses %s before any conversion or upload", async (_name, address, reason) => {
        await withRouteServer(
          () => ({ status: 200, body: JSON.stringify({ text: "must not be reached" }) }),
          async ({ origin, filePath, lines }) => {
            const baseUrl = address(origin);
            const cfg = endpointCfg({ providerBaseUrl: baseUrl, apiKey: "daemon-key" });
            const ready = await withLlmmanEnv(async () =>
              registered().isAudioConfigured!({ cfg, model: SPEECH_MODEL, baseUrl }),
            );
            expect(ready).toBe(false);
            const error = await failure(transcribeAudioFile({ cfg, filePath, mime: "audio/wav" }));
            const message = String(error);
            expect(message).toContain("llmman speech to text cannot use the baseUrl for");
            expect(message).toContain(reason);
            expect(message).toContain("models.providers.llmman.baseUrl");
            expect(message).not.toMatch(/ffmpeg/);
            for (const leak of [PREFIX, QUERY_VALUE, USER, PASSWORD, "region=", "eu", "/v1"]) {
              expect(message).not.toContain(leak);
              expect(inspect(error, { depth: 10 })).not.toContain(leak);
            }
            expect(lines).toEqual([]);
          },
          { audio: wav(8000) },
        );
      });

      it("names only the origin of an address it refuses", async () => {
        await withRouteServer(
          () => ({ status: 200 }),
          async ({ origin, filePath }) => {
            const error = await failure(
              transcribeFile(`${prefixed(origin)}?region=${QUERY_VALUE}`, filePath),
            );
            expect(String(error)).toContain(`for ${origin}:`);
          },
        );
      });

      it("refuses an address that is not a URL", async () => {
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({
            fetchFn: vi.fn<typeof fetch>(),
            baseUrl: "not a url",
            cfg: endpointCfg({ apiKey: "daemon-key" }),
          }),
        );
        expect(String((result as { error: unknown }).error)).toContain(
          "cannot use the baseUrl for the configured address: it is not a URL",
        );
      });
    });

    describe("noncanonical forms", () => {
      afterEach(() => {
        vi.mocked(dnsLookup).mockReset();
      });
      type Parts = { host: string; port: string };
      const GENERIC = "it is not written as http(s)://host[:port][/path]";
      const HOST = "its host or port is not written in a plain form";
      const PATH = "its path may only hold letters";
      const CREDENTIALS = "it contains a user name or password";
      const WHITESPACE = "it has spaces or control characters around it";
      const NO_HOST = "it has no host";
      const listenerParts = (origin: string): Parts => {
        const { hostname, port } = new URL(origin);
        return { host: hostname, port };
      };

      it.each<[string, (p: Parts) => string, string]>([
        ["no slashes after the scheme", (p) => `http:${p.host}:${p.port}/tenant-9/v1`, GENERIC],
        ["one slash after the scheme", (p) => `http:/${p.host}:${p.port}/tenant-9/v1`, GENERIC],
        ["three slashes after the scheme", (p) => `http:///${p.host}:${p.port}/v1`, NO_HOST],
        ["backslashes after the scheme", (p) => `http:\\\\${p.host}:${p.port}/v1`, GENERIC],
        ["a scheme with no host", () => "http://", NO_HOST],
        ["a leading space", (p) => ` http://${p.host}:${p.port}/v1`, WHITESPACE],
        ["a trailing space", (p) => `http://${p.host}:${p.port}/v1 `, WHITESPACE],
        ["a trailing newline", (p) => `http://${p.host}:${p.port}/v1\n`, WHITESPACE],
        ["a leading tab", (p) => `\thttp://${p.host}:${p.port}/v1`, WHITESPACE],
        [
          "a control character at the end",
          (p) => `http://${p.host}:${p.port}/v1\u0000`,
          WHITESPACE,
        ],
        ["a tab inside the host", (p) => `http://${p.host}\t:${p.port}/v1`, HOST],
        [
          "a newline inside the port",
          (p) => `http://${p.host}:${p.port.slice(0, 2)}\n${p.port.slice(2)}/v1`,
          HOST,
        ],
        ["a newline inside the path", (p) => `http://${p.host}:${p.port}/v\n1`, PATH],
        ["a tab inside the scheme", (p) => `ht\ttp://${p.host}:${p.port}/v1`, "it is not a URL"],
        ["a backslash after the authority", (p) => `http://${p.host}:${p.port}\\v1`, HOST],
        [
          "a backslash in front of an at sign",
          (p) => `http://x.example\\@${p.host}:${p.port}/v1`,
          CREDENTIALS,
        ],
        ["an empty port", (p) => `http://${p.host}:/v1`, HOST],
        ["a port with a leading zero", (p) => `http://${p.host}:0${p.port}/v1`, HOST],
        ["port zero", (p) => `http://${p.host}:0/v1`, HOST],
        ["a port above 65535", (p) => `http://${p.host}:65536/v1`, HOST],
        ["a bare at sign", (p) => `http://@${p.host}:${p.port}/v1`, CREDENTIALS],
        ["an empty user name and password", (p) => `http://:@${p.host}:${p.port}/v1`, CREDENTIALS],
        ["a user name", (p) => `http://alice-user@${p.host}:${p.port}/v1`, CREDENTIALS],
        ["a percent-encoded host", (p) => `http://%31%32%37.0.0.1:${p.port}/v1`, HOST],
        ["a percent sign in the host", (p) => `http://${p.host}%2e:${p.port}/v1`, HOST],
        ["a non-ASCII host", (p) => `http://127.0.0.\u0661:${p.port}/v1`, HOST],
        [
          "an ideographic full stop in the host",
          (p) => `http://${p.host.replaceAll(".", "\u3002")}:${p.port}/v1`,
          HOST,
        ],
        ["a full-width host", (p) => `http://\uff11\uff12\uff17.0.0.1:${p.port}/v1`, HOST],
        ["a trailing dot", (p) => `http://${p.host}.:${p.port}/v1`, HOST],
        ["a trailing dot on localhost", (p) => `http://localhost.:${p.port}/v1`, HOST],
        ["an empty host", (p) => `http://:${p.port}/v1`, HOST],
        ["an empty label", (p) => `http://${p.host}..:${p.port}/v1`, HOST],
        ["a short IPv4 spelling", (p) => `http://127.1:${p.port}/v1`, HOST],
        ["a hexadecimal IPv4 spelling", (p) => `http://0x7f.0.0.1:${p.port}/v1`, HOST],
        ["an octal IPv4 spelling", (p) => `http://0177.0.0.1:${p.port}/v1`, HOST],
        ["a decimal IPv4 spelling", (p) => `http://2130706433:${p.port}/v1`, HOST],
        ["an IPv4 spelling with leading zeros", (p) => `http://127.000.000.001:${p.port}/v1`, HOST],
        ["an IPv4 address mapped into IPv6", (p) => `http://[::ffff:127.0.0.1]:${p.port}/v1`, HOST],
        ["a long IPv6 spelling", (p) => `http://[0:0:0:0:0:0:0:1]:${p.port}/v1`, HOST],
        ["an IPv6 zone", (p) => `http://[fe80::1%25lo]:${p.port}/v1`, HOST],
        ["text after an IPv6 literal", (p) => `http://[::1]x:${p.port}/v1`, HOST],
        ["an unclosed IPv6 literal", (p) => `http://[::1:${p.port}/v1`, HOST],
        ["a path that ends in two slashes", (p) => `http://${p.host}:${p.port}/v1//`, PATH],
        [
          "a scheme that is not http",
          (p) => `file://${p.host}:${p.port}/v1`,
          "it is not an http or https address",
        ],
        [
          "a scheme with a plus",
          (p) => `http+unix://${p.host}:${p.port}/v1`,
          "it is not an http or https address",
        ],
      ])("refuses %s before any conversion or upload", async (_name, address, reason) => {
        await withRouteServer(
          () => ({ status: 200, body: JSON.stringify({ text: "must not be reached" }) }),
          async ({ origin, filePath, lines }) => {
            const baseUrl = address(listenerParts(origin));
            const cfg = endpointCfg({ providerBaseUrl: baseUrl, apiKey: "daemon-key" });
            const ready = await withLlmmanEnv(async () =>
              registered().isAudioConfigured!({ cfg, model: SPEECH_MODEL, baseUrl }),
            );
            expect(ready).toBe(false);
            const error = await failure(transcribeAudioFile({ cfg, filePath, mime: "audio/wav" }));
            const message = String(error);
            expect(message).toContain("llmman speech to text cannot use the baseUrl for");
            expect(message).toContain(reason);
            expect(message).toContain("models.providers.llmman.baseUrl");
            expect(message).not.toMatch(/ffmpeg/);
            expect(message).not.toContain("tenant-9");
            expect(message).not.toContain("alice-user");
            expect(lines).toEqual([]);
          },
          { audio: wav(8000) },
        );
      });

      it("shows the origin as written only when the parser reads the same origin", async () => {
        const show = async (baseUrl: string) =>
          String(
            (
              (await withLlmmanEnv(() =>
                transcribeWithContext({
                  fetchFn: vi.fn<typeof fetch>(),
                  baseUrl,
                  cfg: endpointCfg({ apiKey: "daemon-key" }),
                }),
              )) as { error: unknown }
            ).error,
          );
        expect(await show("http://127.0.0.1:17434/v1//")).toContain("for http://127.0.0.1:17434:");
        expect(await show("http://127.1:17434/v1")).toContain("for the configured address:");
        expect(await show("http://127.0.0.1:17434\\v1")).toContain("for the configured address:");
      });

      it("shows the configured address, not a repaired one, for a form it refuses", async () => {
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({
            fetchFn: vi.fn<typeof fetch>(),
            baseUrl: "http:127.0.0.1:17434/tenant-9/v1",
            cfg: endpointCfg({ apiKey: "daemon-key" }),
          }),
        );
        const message = String((result as { error: unknown }).error);
        expect(message).toContain("cannot use the baseUrl for the configured address:");
        expect(message).not.toContain("17434");
      });

      it.each([
        [
          "an upper-case scheme and host",
          "HTTP://Gpu-Box.Local:17434/V1",
          "http://gpu-box.local:17434/V1",
        ],
        ["a mixed-case scheme", "Https://llmman.example/v1", "https://llmman.example/v1"],
        ["the default http port", "http://llmman.example:80/v1", "http://llmman.example/v1"],
        ["the default https port", "https://llmman.example:443/v1", "https://llmman.example/v1"],
        ["an underscore in the host", "http://llmman_1:17434/v1", "http://llmman_1:17434/v1"],
        ["IPv6 loopback", "http://[::1]:17434/v1", "http://[::1]:17434/v1"],
        ["IPv6 in upper case", "http://[FD00::A]:17434/v1", "http://[fd00::a]:17434/v1"],
        ["a dotted IPv4 address", "http://192.168.1.50:17434/v1", "http://192.168.1.50:17434/v1"],
        ["a name with a hyphen and digits", "http://gpu-2.lan:1/v1", "http://gpu-2.lan:1/v1"],
        ["one trailing slash", "http://llmman.example:17434/v1/", "http://llmman.example:17434/v1"],
        ["a bare origin", "http://llmman.example:17434", "http://llmman.example:17434"],
        [
          "a bare origin with a slash",
          "http://llmman.example:17434/",
          "http://llmman.example:17434",
        ],
      ])("accepts %s and uploads to the origin it names", async (_name, address, expected) => {
        vi.mocked(dnsLookup).mockImplementation((async () => [
          { address: "192.168.1.50", family: 4 },
        ]) as never);
        const fetchFn = vi.fn<typeof fetch>(
          async () => new Response(JSON.stringify({ text: "ok" })),
        );
        const cfg = endpointCfg({ apiKey: "daemon-key" });
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({ fetchFn, baseUrl: address, cfg }),
        );
        expect(result).toMatchObject({ ok: true, value: { text: "ok" } });
        expect(fetchFn.mock.calls[0]?.[0]).toBe(`${expected}/audio/transcriptions`);
      });

      it("treats a blank address as the default one", async () => {
        const fetchFn = vi.fn<typeof fetch>(
          async () => new Response(JSON.stringify({ text: "ok" })),
        );
        await withLlmmanEnv(() => transcribeWithContext({ fetchFn, baseUrl: "   \n" }));
        expect(fetchFn.mock.calls[0]?.[0]).toBe("http://127.0.0.1:17434/v1/audio/transcriptions");
      });
    });

    describe("messages never carry the path", () => {
      const PATH_PART = "tenant-77";
      const withPath = (origin: string) => `${origin}/v1/${PATH_PART}`;
      const expectNoPath = (text: string) => {
        expect(text).not.toContain(PATH_PART);
        expect(text).not.toContain("/v1");
      };
      const secretCfg = (baseUrl: string, apiKey?: string, allowPrivateNetwork = true) =>
        ({
          ...endpointCfg({ providerBaseUrl: baseUrl, apiKey }),
          models: {
            providers: {
              llmman: {
                baseUrl,
                ...(apiKey ? { apiKey } : {}),
                request: { allowPrivateNetwork },
                models: [],
              },
            },
          },
        }) as OpenClawConfig;

      it.each([
        [
          "a connection code",
          (url: string) => Object.assign(new Error(`connect ${url}`), { code: "ECONNREFUSED" }),
          "(ECONNREFUSED)",
        ],
        [
          "error text that carries the URL",
          (url: string) => new Error(`Failed to parse URL from ${url}/audio/transcriptions`),
          "",
        ],
      ])(
        "keeps the path out of the reachability error with %s",
        async (_name, makeCause, detail) => {
          const baseUrl = withPath("http://127.0.0.1:1");
          const fetchFn = vi.fn<typeof fetch>(async () => {
            throw new TypeError(`fetch failed for ${baseUrl}`, { cause: makeCause(baseUrl) });
          });
          const error = await withLlmmanEnv(() =>
            transcribeWithContext({ fetchFn, baseUrl, cfg: secretCfg(baseUrl, "daemon-key") }),
          ).then(
            () => undefined,
            (caught: unknown) => caught,
          );
          expect(error).toBeInstanceOf(Error);
          const message = (error as Error).message;
          expect(message).toContain("llmman is not reachable at http://127.0.0.1:1");
          expect(message).toContain(detail);
          expect(message).toContain("llmman serve");
          expectNoPath(message);
          expectNoPath(inspect(error, { depth: 10 }));
          expect(fetchFn).toHaveBeenCalled();
        },
      );

      it("keeps the path out of the error for a real refused connection", async () => {
        await withDaemon(wav(16_000), async ({ filePath }) => {
          const baseUrl = withPath("http://127.0.0.1:1");
          const error = await transcribeAudioFile({
            cfg: secretCfg(baseUrl, "daemon-key"),
            filePath,
            mime: "audio/wav",
          }).then(
            () => undefined,
            (caught: unknown) => caught,
          );
          expect(String(error)).toContain("llmman is not reachable at http://127.0.0.1:1");
          expectNoPath(inspect(error, { depth: 10 }));
        });
      });

      it("keeps the path out of the refusal for a missing key", async () => {
        const baseUrl = withPath("http://gpu-box.invalid:17434");
        const fetchFn = vi.fn<typeof fetch>();
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({ fetchFn, baseUrl, cfg: secretCfg(baseUrl) }),
        );
        const message = String((result as { error: unknown }).error);
        expect(message).toContain("will not send audio to http://gpu-box.invalid:17434 without");
        expectNoPath(message);
        expect(fetchFn).not.toHaveBeenCalled();
      });

      it("keeps the path out of the refusal for the network policy", async () => {
        const baseUrl = withPath("http://127.0.0.1:17434");
        const fetchFn = vi.fn<typeof fetch>();
        const result = await withLlmmanEnv(() =>
          transcribeWithContext({
            fetchFn,
            baseUrl,
            cfg: secretCfg(baseUrl, "daemon-key", false),
            request: { allowPrivateNetwork: false },
          }),
        );
        const message = String((result as { error: unknown }).error);
        expect(message).toContain("Blocked hostname or private/internal/special-use IP address");
        expect(message).toContain("http://127.0.0.1:17434 ");
        expectNoPath(message);
        expect(fetchFn).not.toHaveBeenCalled();
      });
    });

    describe("HTTP errors", () => {
      const pathOf = (target: string) => target.split("?")[0]!;
      const run = async (
        answer: (target: string, authorization: string | undefined) => Answer,
        routePath = `/${PREFIX}/v1`,
        env?: Record<string, string | undefined>,
      ) => {
        let captured: Awaited<ReturnType<typeof failure>>;
        let origin = "";
        let requestCount = 0;
        await withRouteServer(
          (target, authorization) => {
            requestCount += 1;
            return answer(target, authorization);
          },
          async (server) => {
            origin = server.origin;
            const baseUrl = `${server.origin}${routePath}`;
            captured = await failure(
              transcribeWithContext({
                fetchFn: fetch,
                baseUrl,
                cfg: endpointCfg({ providerBaseUrl: baseUrl, apiKey: "daemon-key" }),
              }),
            );
          },
          { env },
        );
        expect(captured).toBeInstanceOf(Error);
        return { error: captured!, origin, requestCount };
      };
      const expectNothingOfTheAddress = (error: Error, extra: string[] = []) => {
        for (const text of [
          String(error),
          inspect(error, { depth: 10, showHidden: true }),
          JSON.stringify(error, Object.getOwnPropertyNames(error)),
        ]) {
          for (const leak of [PREFIX, ...extra]) {
            expect(text).not.toContain(leak);
          }
        }
      };
      const NO_MESSAGE = "sent no llmman error message; check that baseUrl reaches `llmman serve`";

      it.each([
        [
          "the key guidance",
          401,
          { error: "this llmman serve requires an API key: set LLMMAN_API_KEY" },
          "HTTP 401): this llmman serve requires an API key: set LLMMAN_API_KEY",
        ],
        [
          "an unknown model",
          404,
          {
            error:
              "model 'hf.co/nvidia/not-pulled' not found: run `llmman pull hf.co/nvidia/not-pulled`",
          },
          "HTTP 404): model 'hf.co/nvidia/not-pulled' not found: run `llmman pull hf.co/nvidia/not-pulled`",
        ],
        [
          "an audio format refusal in the object shape",
          415,
          {
            error: {
              code: 415,
              message: "the file must be a PCM16 mono 16 kHz WAV",
              type: "invalid_request_error",
            },
          },
          "HTTP 415): the file must be a PCM16 mono 16 kHz WAV",
        ],
        [
          "a missing field",
          400,
          { error: 'transcription request is missing a required "model" form field' },
          'HTTP 400): transcription request is missing a required "model" form field',
        ],
      ])("shows the daemon's answer for %s", async (_name, status, body, expected) => {
        const { error } = await run(() => ({ status, body: JSON.stringify(body) }));
        expect(error).toBeInstanceOf(ProviderHttpError);
        expect(error.status).toBe(status);
        expect(error.message).toContain(expected);
        expectNothingOfTheAddress(error);
      });

      it.each([
        ["a plain text echo", (t: string) => ({ status: 404, body: `no route for POST ${t}` })],
        [
          "an HTML page echo",
          (t: string) => ({
            status: 404,
            headers: { "content-type": "text/html" },
            body: `<html><body><p>The requested URL ${t} was not found.</p></body></html>`,
          }),
        ],
        [
          "a message field outside the daemon's shape",
          (t: string) => ({ status: 404, body: JSON.stringify({ message: `no route ${t}` }) }),
        ],
        [
          "a detail field",
          (t: string) => ({ status: 404, body: JSON.stringify({ detail: `no route ${t}` }) }),
        ],
        [
          "a list of errors",
          (t: string) => ({ status: 404, body: JSON.stringify({ errors: [{ message: t }] }) }),
        ],
        ["a JSON string", (t: string) => ({ status: 404, body: JSON.stringify(t) })],
        [
          "an error object without a message",
          (t: string) => ({ status: 404, body: JSON.stringify({ error: { path: t } }) }),
        ],
        ["an error list", (t: string) => ({ status: 404, body: JSON.stringify({ error: [t] }) })],
        ["an empty body", () => ({ status: 404 })],
        [
          "a body that is not complete JSON",
          (t: string) => ({ status: 404, body: `{"error": "${t}` }),
        ],
      ])("shows no text from a proxy that sends %s", async (_name, answer) => {
        const { error, origin } = await run((target) => answer(pathOf(target)));
        expect(error).toBeInstanceOf(ProviderHttpError);
        expect(error.status).toBe(404);
        expect(error.message).toBe(
          `Audio transcription failed (HTTP 404): ${origin} ${NO_MESSAGE}`,
        );
        expectNothingOfTheAddress(error);
      });

      it("shows no text from a body over the read limit", async () => {
        const { error, origin } = await run(() => ({
          status: 404,
          body: JSON.stringify({ error: "long ".repeat(5000) }),
        }));
        expect(error.message).toBe(
          `Audio transcription failed (HTTP 404): ${origin} ${NO_MESSAGE}`,
        );
      });

      it("does not publish the request id, the body or the type", async () => {
        const { error } = await run((target) => ({
          status: 404,
          headers: { "x-request-id": `req-${pathOf(target)}`, "request-id": pathOf(target) },
          body: JSON.stringify({
            error: { message: "model not found", type: pathOf(target), code: "model_not_found" },
          }),
        }));
        expect(error.message).toContain("HTTP 404): model not found");
        expect(error).toMatchObject({ code: "model_not_found" });
        expect(error.requestId).toBeUndefined();
        expect(error.errorBody).toBeUndefined();
        expect(error.errorType).toBeUndefined();
        expect(error.message).not.toContain("request_id");
        expectNothingOfTheAddress(error);
      });

      it.each([
        ["the path", (t: string) => `no route POST ${pathOf(t)}`],
        ["the prefix alone", () => `unknown tenant ${PREFIX}`],
        ["the prefix in other letters", () => `unknown tenant ${PREFIX.toUpperCase()}`],
        ["an encoded path", (t: string) => `no route ${encodeURIComponent(pathOf(t))}`],
      ])("drops a daemon-shaped message that repeats %s", async (_name, text) => {
        const { error, origin } = await run((target) => ({
          status: 404,
          body: JSON.stringify({ error: text(target) }),
        }));
        expect(error.message).toBe(
          `Audio transcription failed (HTTP 404): ${origin} ${NO_MESSAGE}`,
        );
        expectNothingOfTheAddress(error, [PREFIX.toUpperCase()]);
      });

      it("drops a daemon-shaped message that repeats a very short path segment", async () => {
        const { error, origin } = await run(
          () => ({ status: 404, body: JSON.stringify({ error: "unknown tenant ab" }) }),
          "/ab/v1",
        );
        expect(error.message).toBe(
          `Audio transcription failed (HTTP 404): ${origin} ${NO_MESSAGE}`,
        );
      });

      it("drops a code that repeats the path or is not a plain label", async () => {
        for (const code of [PREFIX, "has space", "x".repeat(80)]) {
          const { error } = await run(() => ({
            status: 404,
            body: JSON.stringify({ error: { message: "model not found", code } }),
          }));
          expect(error.message).toContain("HTTP 404): model not found");
          expect(error.code).toBeUndefined();
        }
      });

      it("drops a message that repeats a path segment even inside the model name", async () => {
        const { error, origin } = await run(
          () => ({
            status: 404,
            body: JSON.stringify({ error: `model '${SPEECH_MODEL}' not found` }),
          }),
          "/streaming/v1",
        );
        expect(error.message).toBe(
          `Audio transcription failed (HTTP 404): ${origin} ${NO_MESSAGE}`,
        );
      });

      it("keeps the key remedy when a 401 message is withheld", async () => {
        const { error, origin } = await run(
          () => ({ status: 401, body: JSON.stringify({ error: "requires an API key" }) }),
          "/a/v1",
        );
        expect(error.message).toBe(
          `Audio transcription failed (HTTP 401): ${origin} refused the request; set models.providers.llmman.apiKey or LLMMAN_API_KEY to one of the daemon's LLMMAN_API_KEYS`,
        );
      });

      it("shows one line of bounded length", async () => {
        const { error } = await run(() => ({
          status: 400,
          body: JSON.stringify({ error: `bad\u001b[31m input\n${"x".repeat(2000)}` }),
        }));
        expect(
          error.message.split("").every((char) => char.charCodeAt(0) > 31 && char !== "\u007f"),
        ).toBe(true);
        expect(error.message).toContain("bad [31m input xxx");
        expect(error.message.length).toBeLessThan(600);
        expect(error.message.endsWith("…")).toBe(true);
      });

      it("keeps the status, the retry hint and the error class the runner reads", async () => {
        const { error } = await run((target) => ({
          status: 429,
          headers: { "retry-after": "7" },
          body: `slow down ${pathOf(target)}`,
        }));
        expect(error).toBeInstanceOf(ProviderHttpError);
        expect(error).toMatchObject({ status: 429, statusCode: 429, retryAfterMs: 7000 });
        expectNothingOfTheAddress(error);
      });

      it("still rotates to the next key after a 429 with a proxy page", async () => {
        const seen: (string | undefined)[] = [];
        await withRouteServer(
          (target, authorization) => {
            seen.push(authorization);
            return authorization === "Bearer daemon-key"
              ? { status: 429, headers: { "content-type": "text/html" }, body: `<p>${target}</p>` }
              : { status: 200, body: JSON.stringify({ text: "second key" }) };
          },
          async ({ origin, filePath }) => {
            await expect(transcribeFile(`${origin}/v1`, filePath)).resolves.toMatchObject({
              text: "second key",
            });
          },
          { env: { LLMMAN_API_KEYS: "other-key" } },
        );
        expect(seen).toEqual(["Bearer daemon-key", "Bearer other-key"]);
      });

      it("still retries a transient 503 on the same key", async () => {
        let calls = 0;
        await withRouteServer(
          () => {
            calls += 1;
            return calls === 1
              ? { status: 503, body: "<p>busy</p>", headers: { "retry-after": "0" } }
              : { status: 200, body: JSON.stringify({ text: "second try" }) };
          },
          async ({ origin, filePath }) => {
            await expect(transcribeFile(`${origin}/v1`, filePath)).resolves.toMatchObject({
              text: "second try",
            });
          },
        );
        expect(calls).toBe(2);
      });

      it("does not echo the key the daemon repeats", async () => {
        const { error } = await run(() => ({
          status: 401,
          body: JSON.stringify({ error: "bad key daemon-key, try again" }),
        }));
        expect(String(error)).not.toContain("daemon-key");
      });
    });
  });

  it("lets the operator refuse private network addresses", async () => {
    await withDaemon(wav(16_000), async ({ cfg, filePath, requests }) => {
      const refusing = cfg({ apiKey: "daemon-key", request: { allowPrivateNetwork: false } });
      await expect(
        transcribeAudioFile({ cfg: refusing, filePath, mime: "audio/wav" }),
      ).rejects.toThrow(/Blocked hostname/);
      expect(requests).toHaveLength(0);
      expect(
        await withLlmmanEnv(async () =>
          registered().isAudioConfigured!({
            cfg: refusing,
            model: SPEECH_MODEL,
            baseUrl: refusing.models!.providers!.llmman!.baseUrl,
            request: { allowPrivateNetwork: false },
          }),
        ),
      ).toBe(false);
    });
  });

  it("names the missing model instead of sending a request", async () => {
    await withDaemon(wav(16_000), async ({ cfg, filePath, requests }) => {
      await expect(
        transcribeAudioFile({ cfg: cfg(undefined, ""), filePath, mime: "audio/wav" }),
      ).rejects.toThrow(/needs a model/);
      expect(requests).toHaveLength(0);
    });
  });

  it("passes the daemon's error text through", async () => {
    await withDaemon(
      wav(16_000),
      async ({ cfg, filePath, requests }) => {
        await expect(
          transcribeAudioFile({ cfg: cfg(), filePath, mime: "audio/wav" }),
        ).rejects.toThrow(/404.*not found/i);
        expect(requests).toHaveLength(1);
      },
      (res) => {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { message: "model 'x' not found" } }));
      },
    );
  });

  describe("input conversion", () => {
    it.each([
      [wav(16_000), true],
      [wav(8000), false],
      [wav(16_000, 2), false],
      [wav(44_100), false],
      [Buffer.from("OggS not a wav"), false],
      [Buffer.alloc(0), false],
    ])("recognises a ready upload %#", (buffer, ready) => {
      expect(isSpeechReadyWav(buffer)).toBe(ready);
    });

    const hasFfmpeg = (() => {
      try {
        resolveFfmpegBin();
        return true;
      } catch {
        return false;
      }
    })();
    it.skipIf(!hasFfmpeg).each([
      ["a short 8 kHz stereo WAV", 2, 0.5],
      ["a WAV that converts to more than 16 MiB", 1, 540],
    ])("converts %s to 16 kHz mono WAV before upload", async (_name, channels, seconds) => {
      await withDaemon(wav(8000, channels, seconds), async ({ cfg, filePath, requests }) => {
        await transcribeAudioFile({ cfg: cfg(), filePath, mime: "audio/wav" });
        const file = requests[0]!.form.get("file") as File;
        expect(file.name).toBe("speech.wav");
        expect(file.size).toBeGreaterThan(seconds * 32_000);
        expect(isSpeechReadyWav(Buffer.from(await file.arrayBuffer()))).toBe(true);
      });
    });
  });

  describe("auto-detection", () => {
    it("leaves a chat-only host's voice notes alone", async () => {
      await withDaemon(wav(16_000), async ({ baseUrl, filePath, requests }) => {
        const chatOnly = {
          plugins: { allow: ["llmman"], entries: { llmman: { enabled: true } } },
          models: {
            providers: {
              llmman: {
                baseUrl,
                apiKey: "llmman-local",
                request: { allowPrivateNetwork: true },
                models: [
                  {
                    id: "qwen3.8",
                    name: "qwen3.8",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 32768,
                    maxTokens: 4096,
                  },
                ],
              },
            },
          },
        } as OpenClawConfig;
        // No local speech tools: the only candidate left would be llmman itself.
        const noLocalTools = {
          PATH: path.dirname(filePath),
          SHERPA_ONNX_MODEL_DIR: undefined,
          WHISPER_CPP_MODEL: undefined,
        };
        for (const activeModel of [undefined, { provider: "llmman", model: "qwen3.8" }]) {
          const result = await withEnvAsync(noLocalTools, () =>
            transcribeAudioFile({ cfg: chatOnly, filePath, mime: "audio/wav", activeModel }),
          );
          expect(result.text).toBeUndefined();
          expect(result.decision?.outcome).toBe("skipped");
          expect(result.decision?.attachments.flatMap((entry) => entry.attempts)).toEqual([]);
        }
        expect(requests).toHaveLength(0);
      });
    });
  });
});
