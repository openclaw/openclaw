import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "../plugin-sdk/provider-http-test-mocks.js";
import { createCapturedPluginRegistration } from "../plugins/captured-registration.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { requireRegisteredProvider } from "../test-utils/plugin-registration.js";
import type { VideoGenerationProvider } from "./provider-types.js";
import { generateVideo } from "./runtime.js";

const {
  resolveApiKeyForProviderMock: auth,
  postJsonRequestMock: submit,
  fetchWithTimeoutMock: get,
} = getProviderHttpMocks();
installProviderHttpMockCleanup();

const key = "media.video.generation";
const unrelated = { "media.image.generation": 5_000 };
const videoUrl = "https://example.test/wan.mp4";

type Settings = { timeouts?: Record<string, number>; saved?: number; explicit?: number };

const cases: [string, Settings, number, number, number, number?][] = [
  ["empty captured config", {}, 116_000, 120_000, 119_000, 4_000],
  ["unrelated captured map", { timeouts: unrelated }, 116_000, 120_000, 119_000, 4_000],
  ["early result with a saved job timeout", { saved: 180_000 }, 1_000, 120_000, 120_000, 120_000],
  ["late result with a saved job timeout", { saved: 180_000 }, 151_000, 120_000, 120_000, 29_000],
  ["long operation default", { timeouts: { [key]: 240_000 } }, 211_000, 240_000, 239_000, 29_000],
  [
    "saved job with a short operation setting",
    { saved: 180_000, timeouts: { [key]: 30_000 } },
    151_000,
    30_000,
    30_000,
    29_000,
  ],
  [
    "explicit job overrides the saved job",
    { explicit: 160_000, saved: 180_000, timeouts: { [key]: 60_000 } },
    151_000,
    60_000,
    60_000,
    9_000,
  ],
  [
    "short explicit job expires after acceptance",
    { explicit: 15_000, saved: 180_000 },
    16_000,
    15_000,
    14_000,
  ],
];

describe.each(["alibaba", "qwen"])("%s Wan job and HTTP timeouts", (id) => {
  let provider: VideoGenerationProvider;
  beforeAll(async () => {
    const captured = createCapturedPluginRegistration();
    const plugin = await loadBundledPluginFacade<{
      default: { register: (api: typeof captured.api) => void };
    }>({ pluginId: id, artifactBasename: "index.js" });
    plugin.default.register(captured.api);
    provider = requireRegisteredProvider(captured.videoGenerationProviders, id);
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  const run = (cfg: OpenClawConfig, timeoutMs?: number) =>
    generateVideo(
      { cfg, modelOverride: `${id}/wan2.6-t2v`, prompt: "A lighthouse", timeoutMs },
      {
        getProvider: () => provider,
        listProviders: () => [provider],
        getProviderEnvVars: () => [],
      },
    );

  it("stops a stalled poll body at the HTTP limit and reports the accepted job", async () => {
    vi.useFakeTimers({ now: 0 });
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    submit.mockResolvedValue({
      response: Response.json({ output: { task_id: "accepted-wan" } }),
      release: async () => {},
    });
    const cancel = vi.fn();
    get.mockResolvedValue(new Response(new ReadableStream({ cancel })));
    const settled = vi.fn();
    const operation = run({
      timeouts: { [key]: 20_000 },
      agents: { defaults: { mediaModels: { video: { timeoutMs: 180_000 } } } },
    }).then(settled, settled);
    await vi.advanceTimersByTimeAsync(19_999);
    expect.soft(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect
      .soft(settled)
      .toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: expect.stringMatching(/task accepted-wan timed out/u) }),
      );
    await vi.advanceTimersByTimeAsync(10_000);
    await operation;
    expect(cancel).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();
  });

  it.each([
    { source: "saved", succeedsAt: 120, responseMs: 1_000, elapsed: 417_500 },
    { source: "explicit", succeedsAt: 121, responseMs: 0, elapsed: 300_000 },
    { source: "saved", succeedsAt: Infinity, responseMs: 0, elapsed: 300_000 },
  ])(
    "bounds $source jobs by poll count when success is at $succeedsAt",
    async ({ source, succeedsAt, responseMs, elapsed }) => {
      vi.useFakeTimers({ now: 0 });
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      submit.mockResolvedValue({
        response: Response.json({ output: { task_id: "accepted-wan" } }),
        release: async () => {},
      });
      const reads: number[] = [];
      get.mockImplementation(async (url) => {
        if (url === videoUrl) {
          return new Response("video-bytes", { headers: { "content-type": "video/mp4" } });
        }
        reads.push(Date.now());
        if (responseMs) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, responseMs);
          });
        }
        return Response.json({
          output:
            reads.length === succeedsAt
              ? { task_status: "SUCCEEDED", video_url: videoUrl }
              : { task_status: "RUNNING" },
        });
      });
      const operation =
        source === "saved"
          ? run({ agents: { defaults: { mediaModels: { video: { timeoutMs: 600_000 } } } } })
          : run({}, 600_000);
      const result = operation.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(Date.now()).toBe(elapsed);
      expect(reads).toEqual(
        Array.from({ length: 120 }, (_, index) => index * (2_500 + responseMs)),
      );
      expect(submit).toHaveBeenCalledOnce();
      expect(get.mock.calls[0]?.[2]).toBe(120_000);
      if (succeedsAt === 120) {
        expect(await result).toMatchObject({ videos: [{ buffer: Buffer.from("video-bytes") }] });
        expect(get.mock.calls.at(-1)?.[0]).toBe(videoUrl);
      } else {
        expect(await result).toMatchObject({
          message: expect.stringContaining("task accepted-wan did not finish in time"),
        });
        expect(get).toHaveBeenCalledTimes(120);
      }
    },
  );

  it.each(cases)(
    "%s",
    async (_name, { timeouts, saved, explicit }, readyAt, submitMs, firstPollMs, downloadMs) => {
      vi.useFakeTimers({ now: 0 });
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      const cfg: OpenClawConfig = {
        ...(timeouts && { timeouts }),
        ...(saved && { agents: { defaults: { mediaModels: { video: { timeoutMs: saved } } } } }),
      };
      setRuntimeConfigSnapshot(cfg);
      auth.mockImplementationOnce(async () => {
        setRuntimeConfigSnapshot({ timeouts: { [key]: 2_000 } });
        return { apiKey: "test-key" };
      });
      submit.mockResolvedValue({
        response: Response.json({ output: { task_id: "accepted-wan" } }),
        release: () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1_000);
          }),
      });
      get.mockImplementation(async (url) => {
        if (url === videoUrl) {
          return new Response("video-bytes", { headers: { "content-type": "video/mp4" } });
        }
        expect(String(url)).toMatch(/\/tasks\/accepted-wan$/u);
        return Response.json({
          output:
            Date.now() < readyAt
              ? { task_status: "RUNNING" }
              : { task_status: "SUCCEEDED", video_url: videoUrl },
        });
      });
      const operation = run(cfg, explicit);
      const outcome =
        downloadMs === undefined
          ? expect(operation).rejects.toThrow(/task accepted-wan timed out after 15000ms/u)
          : expect(operation).resolves.toMatchObject({
              provider: id,
              metadata: { taskId: "accepted-wan", taskStatus: "SUCCEEDED" },
              videos: [{ buffer: Buffer.from("video-bytes") }],
            });
      await vi.advanceTimersByTimeAsync(readyAt);
      await outcome;
      expect
        .soft(submit)
        .toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ timeoutMs: submitMs }));
      expect.soft(get.mock.calls[0]?.[2]).toBe(firstPollMs);
      if (downloadMs === undefined) {
        expect(get.mock.calls.map(([url]) => url)).not.toContain(videoUrl);
        expect(get).toHaveBeenCalledTimes(6);
      } else {
        expect(get.mock.calls.at(-1)?.slice(0, 3)).toEqual([
          videoUrl,
          { method: "GET" },
          downloadMs,
        ]);
        expect(get).toHaveBeenCalledTimes((readyAt - 1_000) / 2_500 + 2);
      }
    },
  );
});
