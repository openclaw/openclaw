import { clearRuntimeAuthProfileStoreSnapshots } from "openclaw/plugin-sdk/agent-runtime";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import {
  expectDashscopeVideoTaskPoll,
  expectSuccessfulDashscopeVideoResult,
  mockSuccessfulDashscopeVideoTask,
} from "openclaw/plugin-sdk/provider-test-contracts";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";

const { postJsonRequestMock, fetchWithTimeoutMock } = getProviderHttpMocks();

let qwenVideoGenerationProvider: typeof import("./video-generation-provider.js").qwenVideoGenerationProvider;

beforeAll(async () => {
  ({ qwenVideoGenerationProvider } = await import("./video-generation-provider.js"));
});

installProviderHttpMockCleanup();

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  vi.unstubAllEnvs();
});

function qwenConfig(baseUrl: string) {
  return { models: { providers: { qwen: { baseUrl, models: [] } } } };
}

function generateVideo(
  overrides: Partial<Parameters<typeof qwenVideoGenerationProvider.generateVideo>[0]>,
) {
  return qwenVideoGenerationProvider.generateVideo({
    provider: "qwen",
    model: "wan2.6-t2v",
    prompt: "animate this shot",
    cfg: {},
    ...overrides,
  });
}

function expectPostJsonRequest(
  call: unknown,
  expected: { url: string; body: Record<string, unknown>; elapsedMs: number },
) {
  assert(call && typeof call === "object" && "timeoutMs" in call && "headers" in call);
  expect(call).toHaveProperty("url", expected.url);
  expect(call).toHaveProperty("body", expected.body);
  expect(call.timeoutMs).toBeGreaterThan(0);
  expect(call.timeoutMs).toBeLessThanOrEqual(120_000);
  expect(call.timeoutMs).toBeGreaterThanOrEqual(120_000 - expected.elapsedMs);
  expect(call).toMatchObject({ fetchFn: globalThis.fetch, allowPrivateNetwork: false });
  expect(Reflect.get(call, "dispatcherPolicy")).toBeUndefined();
  assert(call.headers instanceof Headers);
  expect(Array.from(call.headers.entries())).toEqual([
    ["authorization", "Bearer provider-key"],
    ["content-type", "application/json"],
    ["x-dashscope-async", "enable"],
  ]);
}

it("submits async Wan generation, polls task status, and downloads the resulting video", async () => {
  mockSuccessfulDashscopeVideoTask({ postJsonRequestMock, fetchWithTimeoutMock });
  let nowMs = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => nowMs++);
  try {
    const startedAt = performance.now();
    const result = await generateVideo({
      model: "wan2.6-r2v-flash",
      inputImages: [{ url: "https://example.com/ref.png" }],
      durationSeconds: 6,
      audio: true,
    });

    expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
    expectPostJsonRequest(postJsonRequestMock.mock.calls[0]?.[0], {
      elapsedMs: performance.now() - startedAt,
      url: "https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis",
      body: {
        model: "wan2.6-r2v-flash",
        input: {
          prompt: "animate this shot",
          reference_urls: ["https://example.com/ref.png"],
        },
        parameters: { duration: 6, audio: true },
      },
    });
    expectDashscopeVideoTaskPoll(fetchWithTimeoutMock);
    expectSuccessfulDashscopeVideoResult(result);
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { installed: 240_000, map: undefined, env: undefined, caller: undefined, expected: 240_000 },
  { installed: 240_000, map: 30_000, env: 15_000, caller: undefined, expected: 30_000 },
  { installed: 240_000, map: -1, env: 15_000, caller: undefined, expected: 240_000 },
  { installed: undefined, map: 30_000, env: 30_000, caller: 120_000, expected: 120_000 },
  { installed: undefined, map: 120_000, env: 120_000, caller: 30_000, expected: 30_000 },
  { installed: undefined, map: undefined, env: 30_000, caller: undefined, expected: 30_000 },
  { installed: undefined, map: 45_000, env: 30_000, caller: undefined, expected: 45_000 },
  { installed: undefined, map: 30_000, env: 30_000, caller: 0, expected: 30_000 },
  { installed: undefined, map: undefined, env: undefined, caller: 180_000, expected: 180_000 },
])(
  "shares a Wan deadline across stages (caller $caller, map $map, installed $installed, env $env)",
  async ({ installed, map, env, caller, expected }) => {
    vi.useFakeTimers();
    const previous = getRuntimeConfigSnapshot();
    try {
      if (installed) {
        setRuntimeConfigSnapshot({ timeouts: { "media.video.generation": installed } });
      }
      const timeouts: Record<string, number> = { "plugin.feishu.http": 500 };
      if (map !== undefined) {
        timeouts["media.video.generation"] = map;
      }
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "media.video.generation": env }));
      mockSuccessfulDashscopeVideoTask({ postJsonRequestMock, fetchWithTimeoutMock });
      postJsonRequestMock.mockImplementationOnce(async () => ({
        response: Response.json({ request_id: "req-1", output: { task_id: "task-1" } }),
        release: async () => {
          vi.advanceTimersByTime(1_000);
        },
      }));
      const result = await generateVideo({ timeoutMs: caller, cfg: { timeouts } });
      expectSuccessfulDashscopeVideoResult(result);
      expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
      expect(postJsonRequestMock.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: expected });
      expect(fetchWithTimeoutMock.mock.calls.map((call) => call[2])).toEqual([
        expected - 1_000,
        expected - 1_000,
      ]);
    } finally {
      if (installed) {
        if (previous) {
          setRuntimeConfigSnapshot(previous);
        } else {
          clearRuntimeConfigSnapshot();
        }
      }
      vi.useRealTimers();
    }
  },
);

it("finishes a slow Wan task beyond the attempt fallback without resubmitting", async () => {
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 120; i++) {
      fetchWithTimeoutMock.mockResolvedValueOnce(
        Response.json({ output: { task_status: "RUNNING" } }),
      );
    }
    mockSuccessfulDashscopeVideoTask({ postJsonRequestMock, fetchWithTimeoutMock });
    const result = generateVideo({
      cfg: { timeouts: { "media.video.generation": 600_000 } },
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await result).toMatchObject({
      metadata: { taskId: "task-1", taskStatus: "SUCCEEDED" },
      videos: [{ mimeType: "video/mp4" }],
    });
    expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(122);
    expect(fetchWithTimeoutMock.mock.calls.at(-1)?.[2]).toBe(300_000);
  } finally {
    vi.useRealTimers();
  }
});

it("routes a custom Standard endpoint to its own AIGC host", async () => {
  const aigcBaseUrl = "https://proxy.example.test/vendor-prefix";
  mockSuccessfulDashscopeVideoTask({ postJsonRequestMock, fetchWithTimeoutMock });

  await generateVideo({ cfg: qwenConfig(`${aigcBaseUrl}/`) });

  expect(postJsonRequestMock.mock.calls[0]?.[0]).toMatchObject({
    url: `${aigcBaseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
  });
  expectDashscopeVideoTaskPoll(fetchWithTimeoutMock, { baseUrl: aigcBaseUrl });
});

it("rejects Wan generation through a subscription endpoint", async () => {
  await expect(
    generateVideo({
      cfg: qwenConfig("https://coding-intl.dashscope.aliyuncs.com/v1"),
    }),
  ).rejects.toThrow(/Standard DashScope endpoint.*same-region Standard API key/i);

  expect(postJsonRequestMock).not.toHaveBeenCalled();
});
