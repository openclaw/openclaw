import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { applyProviderAuthConfigPatch } from "openclaw/plugin-sdk/provider-auth";
import type { WizardPrompter } from "openclaw/plugin-sdk/setup";
import { jsonResponse, requestBodyText, requestUrl } from "openclaw/plugin-sdk/test-env";
import { oversizedJsonResponse } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOllamaModelDefinition } from "./provider-models.js";
import { ensureOllamaModelPulled, promptAndConfigureOllama } from "./setup.js";
import { checkOllamaCloudAuth, validateOllamaNonInteractive } from "./setup.runtime.js";
import {
  configureInteractive,
  createLocalPrompter,
  createOllamaFetchMock,
  startNonInteractive,
} from "./setup.test-support.js";

const fetchWithSsrFGuardMock = vi.hoisted(() =>
  vi.fn(async (params: { url: string; init?: RequestInit; signal?: AbortSignal }) => ({
    response: await globalThis.fetch(params.url, {
      ...params.init,
      ...(params.signal ? { signal: params.signal } : {}),
    }),
    finalUrl: params.url,
    release: async () => {},
  })),
);

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (...args: Parameters<typeof actual.fetchWithSsrFGuard>) =>
      fetchWithSsrFGuardMock(...args),
  };
});

function mockCallArg(mock: { mock: { calls: unknown[][] } }, index = 0, argIndex = 0) {
  return mock.mock.calls.at(index)?.at(argIndex);
}

function abortReasonAsError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Request aborted", { cause: signal.reason });
}

function createDefaultOllamaConfig(primary: string) {
  return {
    agents: { defaults: { model: { primary } } },
    models: { providers: { ollama: { baseUrl: "http://127.0.0.1:11434", models: [] } } },
  };
}

function ensurePulled(model: string, prompter: WizardPrompter) {
  return ensureOllamaModelPulled({ config: createDefaultOllamaConfig(model), model, prompter });
}

function pendingResponse(signal: AbortSignal | null | undefined, message: string) {
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) {
      reject(new Error(message));
      return;
    }
    signal.addEventListener("abort", () => reject(abortReasonAsError(signal)), { once: true });
  });
}

describe("ollama setup", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fetchWithSsrFGuardMock.mockClear();
  });

  it.each([
    ["http://127.0.0.1:11434/v1/", 4096, 4096, 8192, 4096],
    ["http://127.0.0.1:11434", 49_152, 32_768, 8192, 49_152],
    ["http://other.example.invalid", 4096, 16_384, 16_384, undefined],
  ] as const)(
    "keeps output limits on the same Ollama server (%s, %s)",
    async (baseUrl, maxTokens, expected, override, providerLimit) => {
      const id = "setup-model";
      const pinned = "configured:latest";
      const exact = "explicit:latest";
      const cfg = {
        models: {
          providers: {
            ollama: {
              baseUrl,
              api: "ollama" as const,
              maxTokens,
              models: [
                {
                  ...buildOllamaModelDefinition("configured", 65_536),
                  contextTokens: 21_000,
                  params: { num_ctx: 22_000 },
                  maxTokens: 8192,
                },
                {
                  ...buildOllamaModelDefinition(exact, 131_072),
                  maxTokens: 8192,
                  contextTokens: 12_288,
                  params: { num_ctx: 12_345 },
                  api: "ollama" as const,
                  baseUrl,
                },
                { ...buildOllamaModelDefinition("explicit", 131_072), maxTokens: 512 },
                {
                  ...buildOllamaModelDefinition("setup-model:latest", 131_072),
                  baseUrl: "https://elsewhere.example.invalid",
                  maxTokens: 512,
                },
              ],
            },
          },
        },
      };
      const { configure } = startNonInteractive(
        {
          tags: [id, pinned, exact],
          show: { [id]: 131_072, [pinned]: 131_072, [exact]: 131_072 },
          capabilities: Object.fromEntries(
            [id, pinned, exact].map((name) => [name, ["completion", "tools"]]),
          ),
          fallbackCapabilities: true,
        },
        cfg,
      );
      const interactive = await promptAndConfigureOllama({ cfg, prompter: createLocalPrompter() });
      const nonInteractive = await configure({ customModelId: id });
      for (const result of [
        interactive.config,
        applyProviderAuthConfigPatch(cfg, interactive.config),
        nonInteractive,
      ]) {
        const provider = result.models?.providers?.ollama;
        expect(provider?.maxTokens).toBe(providerLimit);
        expect(provider?.models?.find((row) => row.id === id)).toMatchObject({
          contextWindow: 131_072,
          contextTokens: 32_768,
          maxTokens: expected,
        });
        const configured = provider?.models?.find((row) => row.id === pinned);
        if (providerLimit === undefined) {
          expect(configured?.contextTokens).toBe(32_768);
          expect(configured?.params).toBeUndefined();
        } else {
          expect(configured).toMatchObject({
            contextWindow: 131_072,
            contextTokens: 21_000,
            params: { num_ctx: 22_000 },
          });
        }
        const matching = provider?.models?.find((row) => row.id === exact);
        const sameServer = providerLimit !== undefined;
        expect(matching?.baseUrl).toBe(sameServer ? baseUrl : undefined);
        expect(matching?.api).toBe(sameServer ? "ollama" : undefined);
        expect(matching?.contextTokens).toBe(sameServer ? 12_288 : 32_768);
        expect(matching?.params).toEqual(sameServer ? { num_ctx: 12_345 } : undefined);
        for (const tag of [pinned, exact]) {
          expect(provider?.models?.find((row) => row.id === tag)?.maxTokens).toBe(override);
        }
      }
    },
  );

  it("Docker setup hints the host Ollama endpoint and uses it for blank input", async () => {
    vi.stubEnv("OPENCLAW_DOCKER_SETUP", "1");
    const text = vi.fn().mockResolvedValueOnce("");
    const { result, fetchMock } = await configureInteractive({ tags: ["llama3:8b"] }, { text });

    const baseUrlPrompt = mockCallArg(text) as {
      initialValue?: string;
      placeholder?: string;
      validate: (value: string) => string | undefined;
    };
    expect(baseUrlPrompt.initialValue).toBeUndefined();
    expect(baseUrlPrompt).toMatchObject({
      message: "Ollama base URL",
      placeholder: "http://host.docker.internal:11434",
    });
    for (const input of ["https://ollama.com", "ollama.com"]) {
      expect(baseUrlPrompt.validate(input)).toContain("--auth-choice ollama-cloud");
    }
    expect(mockCallArg(fetchMock)).toBe("http://host.docker.internal:11434/api/tags");
    expect(result.config.models?.providers?.ollama?.baseUrl).toBe(
      "http://host.docker.internal:11434",
    );
  });

  it.each([
    ["localhost:11434", "http://localhost:11434"],
    ["192.168.1.5:11434", "http://192.168.1.5:11434"],
    ["  localhost:11434/v1///  ", "http://localhost:11434"],
    ["http://localhost:11434", "http://localhost:11434"],
    ["https://ollama.example:11434", "https://ollama.example:11434"],
    ["  ", "http://127.0.0.1:11434"],
  ])("normalizes interactive base URL %j before requests and config", async (input, baseUrl) => {
    vi.stubEnv("OPENCLAW_DOCKER_SETUP", "");
    const { result, fetchMock } = await configureInteractive(
      { tags: ["llama3:8b"] },
      { text: vi.fn().mockResolvedValueOnce(input) },
    );

    expect(fetchMock.mock.calls.map(([url]) => requestUrl(url))).toEqual([
      `${baseUrl}/api/tags`,
      `${baseUrl}/api/show`,
    ]);
    expect(result.config.models?.providers?.ollama?.baseUrl).toBe(baseUrl);
  });

  it("cancels setup without offering a pull when the address has no Ollama inventory endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const prompter = createLocalPrompter({ confirm: vi.fn().mockResolvedValue(false) });

    await expect(promptAndConfigureOllama({ cfg: {}, prompter })).rejects.toThrow("cancelled");
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("/api/tags (HTTP 404)"),
      "Ollama",
    );
    expect(prompter.confirm).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:11434/api/tags"]);
  });

  it("selects the installed model after retrying an unavailable inventory", async () => {
    const fetchMock = createOllamaFetchMock({ tags: ["qwen3:4b"], show: { "qwen3:4b": 32768 } });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const prompter = createLocalPrompter({
      confirm: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    });

    const result = await promptAndConfigureOllama({ cfg: {}, prompter });
    expect(result.defaultModel).toBe("ollama/qwen3:4b");
    expect(prompter.confirm).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.map(([url]) => new URL(requestUrl(url)).pathname)).toEqual([
      "/api/tags",
      "/api/tags",
      "/api/show",
    ]);
  });

  it("reports the configured host when the retry is still unreachable", async () => {
    const prompter = createLocalPrompter();
    prompter.confirm = vi.fn().mockResolvedValueOnce(true);
    const fetchMock = createOllamaFetchMock({ tagsError: new Error("down") });
    vi.stubGlobal("fetch", fetchMock);

    await expect(promptAndConfigureOllama({ cfg: {}, prompter })).rejects.toThrow(
      "Could not list installed Ollama models on http://127.0.0.1:11434",
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { alias: "team-alias", ids: ["llama3:8b"] },
    { alias: "gemma4:latest", ids: ["llama3:8b"] },
  ])("excludes $alias when the host is signed out", async ({ alias, ids }) => {
    const { result, prompter } = await configureInteractive(
      {
        tagModels: [
          { name: "llama3:8b", size: 4_000_000_000 },
          { name: "gpt-oss:120b-cloud", size: 307 },
          { name: alias, remote_model: "gpt-oss:120b", size: 307 },
        ],
        showResponse: () =>
          Response.json({
            capabilities: ["tools"],
            model_info: { "llama.context_length": 32_768 },
          }),
        meResponse: new Response(JSON.stringify({ signin_url: "https://ollama.com/signin" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      },
      { select: vi.fn().mockResolvedValueOnce("cloud-local") },
    );

    expect(result.config.models?.providers?.ollama?.models?.map((m) => m.id)).toEqual(ids);
    expect(result.defaultModel).toBe("ollama/llama3:8b");
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("https://ollama.com/signin"),
      "Ollama Cloud + Local",
    );
  });

  it.each(["HTTP 503", "connection error"])(
    "keeps listed models without adding cloud suggestions after a %s account check",
    async (failure) => {
      const { result, prompter } = await configureInteractive(
        {
          tagModels: [
            { name: "gpt-oss:120b-cloud", size: 307 },
            { name: "qwen3:0.6b", size: 522_653_767 },
          ],
          show: { "gpt-oss:120b-cloud": 131_072, "qwen3:0.6b": 40_960 },
          fallbackResponse: () => {
            if (failure === "connection error") {
              throw new Error("connection reset");
            }
            return Response.json({ error: "account unavailable" }, { status: 503 });
          },
        },
        { select: vi.fn().mockResolvedValueOnce("cloud-local") },
      );

      expect(result.config.models?.providers?.ollama?.models?.map(({ id }) => id)).toEqual([
        "gpt-oss:120b-cloud",
        "qwen3:0.6b",
      ]);
      expect(result.defaultModel).toBe("ollama/gpt-oss:120b-cloud");
      expect(prompter.note).not.toHaveBeenCalledWith(
        expect.stringContaining("ollama signin"),
        expect.anything(),
      );
    },
  );

  it("offers and streams a recommended pull when no installed model supports tools", async () => {
    const progress = { update: vi.fn(), stop: vi.fn() };
    const { result, prompter, fetchMock } = await configureInteractive(
      {
        tags: ["llama3:8b"],
        show: { "gemma4:e4b": 131072 },
        capabilities: {
          "llama3:8b": ["generate"],
          "gemma4:e4b": ["tools"],
        },
        pullResponse: new Response(
          [
            '{"status":"pulling sha256:12345678","total":100,"completed":50}',
            '{"status":"pulling sha256:12345678","total":100,"completed":100}',
            '{"status":"success"}',
            "",
          ].join("\n"),
          { status: 200 },
        ),
      },
      {
        confirm: vi.fn().mockResolvedValueOnce(true),
        progress: vi.fn(() => progress),
      },
    );

    expect(prompter.confirm).toHaveBeenCalledOnce();
    expect(prompter.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
    const pullCall = fetchMock.mock.calls.find((call) => requestUrl(call[0]).endsWith("/api/pull"));
    expect(pullCall).toBeDefined();
    expect(JSON.parse(requestBodyText(pullCall?.[1]?.body))).toEqual({ model: "gemma4:e4b" });
    expect(progress.update).toHaveBeenCalledWith("Downloading gemma4:e4b - pulling part - 50%");
    expect(progress.stop).toHaveBeenCalledWith("Downloaded gemma4:e4b");
    expect(
      result.config.models?.providers?.ollama?.models?.find((model) => model.id === "gemma4:e4b"),
    ).toMatchObject({
      contextWindow: 131072,
      compat: { supportsTools: true },
    });
    expect(result.config.models?.providers?.ollama?.models?.map(({ id }) => id)).toEqual([
      "llama3:8b",
      "gemma4:e4b",
    ]);
    expect(result.defaultModel).toBe("ollama/gemma4:e4b");
  });

  it("keeps the local suggestion for a signed-in Cloud + Local host", async () => {
    const { result } = await configureInteractive(
      { tags: ["gemma4:e4b"], capabilities: { "gemma4:e4b": ["tools"] } },
      { select: vi.fn().mockResolvedValueOnce("cloud-local") },
    );

    expect(result.config.models?.providers?.ollama?.models?.map(({ id }) => id)).toContain(
      "gemma4",
    );
  });

  it.each([
    { saved: "gemma4:latest", inputs: ["vision"], vision: true, expected: ["text", "image"] },
    { saved: "gemma4", inputs: ["vision"], vision: true, expected: ["text", "image"] },
    { saved: "gemma4", inputs: ["vision"], vision: false, expected: ["text"] },
    { saved: "gemma4", inputs: [], vision: true, expected: ["text"] },
  ])("checks a download after $saved ($inputs) with vision=$vision", async (test) => {
    const oldModel = buildOllamaModelDefinition(test.saved, undefined, test.inputs);
    const previous = { baseUrl: "http://old-host:11434", maxTokens: 4096, models: [oldModel] };
    const cfg = { models: { providers: { ollama: previous } } };
    const fetchMock = createOllamaFetchMock({
      capabilities: { gemma4: test.vision ? ["completion", "vision"] : ["completion"] },
    });
    vi.stubGlobal("fetch", fetchMock);
    const prompter = createLocalPrompter({
      confirm: vi.fn().mockResolvedValueOnce(false),
      progress: () => ({ update: vi.fn(), stop: vi.fn() }),
    });
    const result = await promptAndConfigureOllama({ cfg, prompter });

    expect(prompter.confirm).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.map((call) => requestUrl(call[0]))).not.toContain(
      "http://127.0.0.1:11434/api/pull",
    );
    const config = applyProviderAuthConfigPatch(cfg, result.config);
    expect(config.models?.providers?.ollama).not.toHaveProperty("maxTokens");
    await ensureOllamaModelPulled({
      config,
      modelIdsBeforeSetup: previous.models.map((row) => row.id),
      model: "ollama/gemma4",
      prompter,
    });
    const rows = config.models?.providers?.ollama?.models;
    if (test.saved === "gemma4:latest") {
      expect(rows?.find((row) => row.id === test.saved)).toEqual(oldModel);
    }
    expect(rows?.find((row) => row.id === "gemma4")?.input).toEqual(test.expected);
  });

  it("skips a broken model and continues setup when one inspection fails", async () => {
    const prompter = createLocalPrompter({ confirm: vi.fn() });
    const baseFetch = createOllamaFetchMock({
      tags: ["broken:20b", "gemma4:e4b"],
      capabilities: { "gemma4:e4b": ["tools"] },
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (requestUrl(input).endsWith("/api/show")) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (body.model === "broken:20b") {
          return new Response("boom", { status: 500 });
        }
      }
      return await baseFetch(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await promptAndConfigureOllama({ cfg: {}, prompter });

    expect(prompter.confirm).not.toHaveBeenCalled();
    expect(prompter.note).toHaveBeenCalledWith(expect.stringContaining("broken:20b"), "Ollama");
    expect(
      result.config.models?.providers?.ollama?.models?.find((model) => model.id === "gemma4:e4b"),
    ).toMatchObject({ compat: { supportsTools: true } });
    expect(
      result.config.models?.providers?.ollama?.models?.find((model) => model.id === "broken:20b"),
    ).toMatchObject({ compat: { supportsTools: false } });
  });

  it("checks all installed Ollama models before offering a recommended pull", async () => {
    const tags = Array.from({ length: 201 }, (_, index) => `model-${index}`);
    const capabilities = Object.fromEntries(
      tags.map((name, index) => [name, index === 200 ? ["tools"] : ["generate"]]),
    );
    const { result, prompter } = await configureInteractive(
      { tags, capabilities },
      { confirm: vi.fn() },
    );

    expect(prompter.confirm).not.toHaveBeenCalled();
    expect(
      result.config.models?.providers?.ollama?.models?.find((model) => model.id === "model-200"),
    ).toMatchObject({ compat: { supportsTools: true } });
  });

  it("aborts the exhaustive tools-capability scan with the setup session", async () => {
    const controller = new AbortController();
    const prompter = createLocalPrompter({ confirm: vi.fn() });
    const tags = Array.from({ length: 201 }, (_, index) => `model-${index}`);
    const capabilities = Object.fromEntries(tags.map((name) => [name, ["generate"]]));
    const baseFetch = createOllamaFetchMock({ tags, capabilities });
    const scanStarted = createDeferred<void>();
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(requestBodyText(init.body)) as { model?: string }) : {};
      if (!requestUrl(input).endsWith("/api/show") || body.model !== "model-200") {
        return await baseFetch(input, init);
      }
      scanStarted.resolve();
      return await pendingResponse(init?.signal, "expected tools scan abort signal");
    });
    vi.stubGlobal("fetch", fetchMock);

    const setup = promptAndConfigureOllama({ cfg: {}, prompter, signal: controller.signal });
    await scanStarted.promise;
    controller.abort();

    await expect(setup).rejects.toMatchObject({ name: "AbortError" });
    expect(prompter.confirm).not.toHaveBeenCalled();
  });

  it("aborts a recommended Ollama pull when the setup session is cancelled", async () => {
    const controller = new AbortController();
    const progress = { update: vi.fn(), stop: vi.fn() };
    const prompter = createLocalPrompter({
      confirm: vi.fn().mockResolvedValueOnce(true),
      progress: vi.fn(() => progress),
    });
    const baseFetch = createOllamaFetchMock({
      tags: ["llama3:8b"],
      capabilities: { "llama3:8b": ["generate"] },
    });
    const pullStarted = createDeferred<void>();
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (!requestUrl(input).endsWith("/api/pull")) {
        return await baseFetch(input, init);
      }
      pullStarted.resolve();
      return await pendingResponse(init?.signal, "expected pull abort signal");
    });
    vi.stubGlobal("fetch", fetchMock);

    const setup = promptAndConfigureOllama({ cfg: {}, prompter, signal: controller.signal });
    await pullStarted.promise;
    controller.abort();

    await expect(setup).rejects.toThrow("Failed to download recommended Ollama model");
    expect(progress.stop).toHaveBeenCalledWith(expect.stringContaining("Failed to download"));
  });

  describe("ensureOllamaModelPulled", () => {
    describe("pull timers", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      function startPull(fetchMock: ReturnType<typeof createOllamaFetchMock>) {
        const progress = { update: vi.fn(), stop: vi.fn() };
        const prompter = { progress: vi.fn(() => progress) } as unknown as WizardPrompter;
        vi.stubGlobal("fetch", fetchMock);
        return { progress, fetchMock, run: () => ensurePulled("ollama/gemma4", prompter) };
      }

      it("pulls model when not available locally", async () => {
        const { fetchMock, run } = startPull(
          createOllamaFetchMock({
            tags: ["llama3:8b"],
            pullResponse: new Response('{"status":"success"}\n', { status: 200 }),
          }),
        );
        await run();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(mockCallArg(fetchMock, 1)).toContain("/api/pull");
        const pullInit = mockCallArg(fetchMock, 1, 1) as RequestInit | undefined;
        expect(pullInit?.signal).toBeInstanceOf(AbortSignal);
        expect(pullInit?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(pullInit?.signal?.aborted).toBe(false);
      });

      it("fails stalled model pull streams after an idle timeout", async () => {
        const { progress, fetchMock, run } = startPull(
          vi.fn(async (input: string | URL | Request) => {
            const url = requestUrl(input);
            if (url.endsWith("/api/tags")) {
              return jsonResponse({ models: [] });
            }
            if (url.endsWith("/api/pull")) {
              return new Response(new ReadableStream<Uint8Array>(), { status: 200 });
            }
            throw new Error(`Unexpected fetch: ${url}`);
          }),
        );
        const pullPromise = run().catch((err: unknown) => err);
        await vi.waitFor(() => expect(mockCallArg(fetchMock, 1)).toContain("/api/pull"));
        await vi.advanceTimersByTimeAsync(300_000);
        const pullError = await pullPromise;
        expect(pullError).toBeInstanceOf(Error);
        expect((pullError as Error).name).toBe("WizardCancelledError");
        expect((pullError as Error).message).toBe("Failed to download selected Ollama model");
        expect(progress.stop).toHaveBeenCalledWith(
          "Failed to download gemma4: Ollama pull stalled: no data received for 300s",
        );
      });
    });

    it.each([
      {
        override: true,
        installedOnA: false,
        installedOnB: true,
        expectedA: [],
        expectedB: ["gemma4"],
      },
      {
        override: true,
        installedOnA: true,
        installedOnB: false,
        expectedA: ["gemma4"],
        expectedB: ["gemma4"],
      },
      {
        override: false,
        installedOnA: false,
        installedOnB: true,
        expectedA: ["gemma4"],
        expectedB: ["gemma4"],
      },
    ])(
      "installs only on the selected server (override=$override, A=$installedOnA, B=$installedOnB)",
      async ({ override, installedOnA, installedOnB, expectedA, expectedB }) => {
        const inventories = new Map([
          ["server-a", installedOnA ? ["gemma4"] : []],
          ["server-b", installedOnB ? ["gemma4"] : []],
        ]);
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(requestUrl(input));
            const models = inventories.get(url.hostname);
            if (!models) {
              throw new Error(`Unexpected server: ${url.hostname}`);
            }
            if (url.pathname === "/api/tags") {
              return jsonResponse({ models: models.map((name) => ({ name })) });
            }
            if (url.pathname === "/api/pull") {
              const { model } = JSON.parse(requestBodyText(init?.body)) as { model: string };
              models.push(model);
              return new Response('{"status":"success"}\n');
            }
            throw new Error(`Unexpected request: ${url.href}`);
          }),
        );
        const config = {
          models: {
            providers: {
              ollama: {
                baseUrl: "http://server-a:11434",
                models: [
                  {
                    ...buildOllamaModelDefinition("gemma4"),
                    ...(override ? { baseUrl: "http://server-b:11434" } : {}),
                  },
                ],
              },
            },
          },
        };
        await ensureOllamaModelPulled({
          config,
          model: "ollama/gemma4",
          prompter: createLocalPrompter({
            progress: () => ({ update: vi.fn(), stop: vi.fn() }),
          }),
        });
        expect(inventories.get("server-a")).toEqual(expectedA);
        expect(inventories.get("server-b")).toEqual(expectedB);
      },
    );

    it("skips pull when an untagged model is available as latest", async () => {
      const prompter = {} as unknown as WizardPrompter;

      const fetchMock = createOllamaFetchMock({ tags: ["gemma4:latest"] });
      vi.stubGlobal("fetch", fetchMock);

      await ensureOllamaModelPulled({
        config: createDefaultOllamaConfig("ollama/gemma4"),
        model: "ollama/Gemma4",
        prompter,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("skips pull for cloud models", async () => {
      const prompter = {} as unknown as WizardPrompter;
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await ensurePulled("ollama/kimi-k2.5:cloud", prompter);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips when model is not an ollama model", async () => {
      const prompter = {} as unknown as WizardPrompter;
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await ensureOllamaModelPulled({
        config: {
          agents: { defaults: { model: { primary: "openai/gpt-4o" } } },
        },
        model: "openai/gpt-4o",
        prompter,
      });

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["127.0.0.1:11434", "http://127.0.0.1:11434"],
    ["  127.0.0.1:11434/v1///  ", "http://127.0.0.1:11434"],
    ["http://127.0.0.1:11434", "http://127.0.0.1:11434"],
    ["https://ollama.example:11434", "https://ollama.example:11434"],
    ["  ", "http://127.0.0.1:11434"],
  ])(
    "normalizes non-interactive base URL %j before requests and config",
    async (input, baseUrl) => {
      vi.stubEnv("OPENCLAW_DOCKER_SETUP", "");
      const { fetchMock, configure, runtime } = startNonInteractive({ tags: ["llama3:8b"] });
      const opts = { customBaseUrl: input, customModelId: "llama3:8b" };

      await expect(
        validateOllamaNonInteractive({
          authChoice: "ollama",
          config: {},
          baseConfig: {},
          opts,
          runtime,
          resolveApiKey: async () => null,
        }),
      ).resolves.toBe(true);
      expect(fetchMock.mock.calls.map(([url]) => requestUrl(url))).toEqual([
        `${baseUrl}/api/tags`,
        `${baseUrl}/api/show`,
      ]);

      fetchMock.mockClear();
      const config = await configure(opts);
      expect(fetchMock.mock.calls.map(([url]) => requestUrl(url))).toEqual([
        `${baseUrl}/api/tags`,
        `${baseUrl}/api/show`,
      ]);
      expect(config.models?.providers?.ollama?.baseUrl).toBe(baseUrl);
    },
  );

  it.each(["https://ollama.com", "ollama.com"])(
    "keeps %s out of the local provider in non-interactive setup",
    async (customBaseUrl) => {
      const { fetchMock, configure, runtime } = startNonInteractive({ tags: ["kimi-k3"] });
      const opts = { customBaseUrl, customModelId: "kimi-k3" };

      await expect(
        validateOllamaNonInteractive({
          authChoice: "ollama",
          config: {},
          baseConfig: {},
          opts,
          runtime,
          resolveApiKey: async () => null,
        }),
      ).rejects.toThrow("--auth-choice ollama-cloud");
      await expect(configure(opts)).rejects.toThrow("--auth-choice ollama-cloud");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("normalizes ollama/ prefix in non-interactive custom model download", async () => {
    const { fetchMock, configure } = startNonInteractive({
      tags: [],
      show: { "llama3.2:latest": 16_384 },
      capabilities: { "llama3.2:latest": ["completion", "tools", "vision", "thinking"] },
      pullResponse: new Response('{"status":"success"}\n', { status: 200 }),
    });
    const result = await configure({
      customBaseUrl: "127.0.0.1:11434",
      customModelId: "  OLLAMA/llama3.2:latest  ",
    });

    expect(fetchMock.mock.calls.map(([url]) => requestUrl(url))).toEqual([
      "http://127.0.0.1:11434/api/tags",
      "http://127.0.0.1:11434/api/pull",
      "http://127.0.0.1:11434/api/show",
    ]);
    expect(result.models?.providers?.ollama?.baseUrl).toBe("http://127.0.0.1:11434");

    const pullRequest = mockCallArg(fetchMock, 1, 1) as RequestInit | undefined;
    expect(JSON.parse(requestBodyText(pullRequest?.body))).toEqual({ model: "llama3.2:latest" });
    expect(result.agents?.defaults?.model).toEqual({ primary: "ollama/llama3.2:latest" });
    expect(result.models?.providers?.ollama?.models).toEqual([
      expect.objectContaining({
        id: "llama3.2:latest",
        input: ["text", "image"],
        reasoning: true,
        contextWindow: 16_384,
        contextTokens: 16_384,
        compat: expect.objectContaining({ supportsTools: true }),
      }),
    ]);
  });

  it.each([
    { modelId: "gemma4:cloud", capabilities: ["vision", "tools"], input: ["text", "image"] },
    { modelId: "kimi-k3:cloud", capabilities: ["tools"], input: ["text"] },
    { modelId: "kimi-k3:cloud", capabilities: undefined, input: ["text", "image"] },
    { modelId: "uncatalogued:cloud", capabilities: undefined, input: ["text"] },
  ])(
    "uses advertised or fallback input for unlisted $modelId ($capabilities)",
    async ({ modelId, capabilities, input }) => {
      const { fetchMock, configure } = startNonInteractive({
        tags: [],
        meResponse: capabilities ? jsonResponse({}) : new Response(null, { status: 503 }),
        showResponse: (name) =>
          name === modelId && capabilities
            ? jsonResponse({ capabilities })
            : new Response(null, { status: 404 }),
      });
      const result = await configure({ customModelId: modelId });

      expect(result.models?.providers?.ollama?.models).toContainEqual(
        expect.objectContaining({
          id: modelId,
          input,
          compat: expect.objectContaining({ supportsTools: true }),
        }),
      );
      expect(result.agents?.defaults?.model).toEqual({ primary: `ollama/${modelId}` });
      expect(fetchMock.mock.calls.map(([url]) => new URL(requestUrl(url)).pathname)).toEqual([
        "/api/tags",
        "/api/me",
        "/api/show",
      ]);
    },
  );

  it.each([
    [404, "GET /api/tags (HTTP 404)"],
    [503, "GET /api/tags (HTTP 503)"],
    [200, "GET /api/tags"],
  ] as const)(
    "does not pull after an invalid inventory response (HTTP %i)",
    async (status, detail) => {
      const { configure, fetchMock, nextConfig } = startNonInteractive({});
      fetchMock.mockResolvedValueOnce(new Response("{}", { status }));

      await expect(configure({ customModelId: "qwen3:4b" })).rejects.toThrow(detail);
      expect(fetchMock.mock.calls.map(([url]) => requestUrl(url))).toEqual([
        "http://127.0.0.1:11434/api/tags",
      ]);
      expect(nextConfig).toEqual({});
    },
  );

  it("propagates unreachable guidance to the caller without exiting", async () => {
    const { configure, runtime, nextConfig } = startNonInteractive({
      tagsError: new Error("connect ECONNREFUSED"),
    });

    await expect(
      configure({ customBaseUrl: "http://127.0.0.1:11435", customModelId: "llama3.2:latest" }),
    ).rejects.toThrow(
      [
        "Ollama could not be reached at http://127.0.0.1:11435.",
        "Start or restart the Ollama server for this address.",
        "If Ollama is not installed on that machine, download it at https://ollama.com/download",
      ].join("\n"),
    );
    expect(runtime.error).not.toHaveBeenCalled();
    expect(runtime.exit).not.toHaveBeenCalled();
    expect(nextConfig).toEqual({});
  });
});

describe("checkOllamaCloudAuth", () => {
  afterEach(() => {
    fetchWithSsrFGuardMock.mockClear();
  });

  it("bounds oversized 401 body and cancels the stream", async () => {
    const oversized = oversizedJsonResponse({ chunkCount: 64, chunkSize: 1024 * 1024 });

    fetchWithSsrFGuardMock.mockResolvedValueOnce({
      response: new Response(oversized.response.body, {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
      finalUrl: "https://ollama.com/api/me",
      release: async () => {},
    });

    await expect(checkOllamaCloudAuth("https://ollama.com")).resolves.toEqual({
      status: "signed-out",
      signinUrl: undefined,
    });

    expect(oversized.getReadCount()).toBeLessThan(64);
    expect(oversized.wasCanceled()).toBe(true);
  });
});

describe("Ollama non-interactive onboarding", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { customModelId: undefined, status: 401, expected: "qwen3:0.6b" },
    { customModelId: undefined, status: 503, expected: "gpt-oss:120b-cloud" },
    { customModelId: "qwen3:nope", status: 401, expected: "qwen3:0.6b" },
    { customModelId: "qwen3:nope", status: 200, expected: "gpt-oss:120b-cloud" },
    { customModelId: "qwen3:nope", status: 503, expected: "gpt-oss:120b-cloud" },
  ])(
    "selects $expected for request $customModelId when the account check returns $status",
    async ({ customModelId, status, expected }) => {
      const cloud = "gpt-oss:120b-cloud";
      const local = "qwen3:0.6b";
      const { configure } = startNonInteractive({
        tagModels: [
          { name: cloud, size: 307 },
          { name: local, size: 522_653_767 },
        ],
        show: { [cloud]: 131_072, [local]: 40_960 },
        meResponse: new Response(null, { status }),
        pullResponse: jsonResponse({ error: "model not found" }, 404),
      });
      const config = await configure({ customModelId });
      expect(config.agents?.defaults?.model).toEqual({ primary: `ollama/${expected}` });
    },
  );

  it.each([
    { customModelId: undefined, tagCapabilities: undefined },
    { customModelId: "qwen3:nope", tagCapabilities: ["embedding"] },
  ])(
    "keeps inspected chat capabilities when skipping a Cloud alias for $customModelId",
    async ({ customModelId, tagCapabilities }) => {
      const { configure, fetchMock } = startNonInteractive({
        tagModels: [
          { name: "gemma4:latest", remote_host: "https://ollama.com" },
          {
            name: "team-model",
            remote_host: "http://ollama.internal:11434",
            capabilities: tagCapabilities,
          },
        ],
        capabilities: { "team-model": ["embedding", "completion", "tools"] },
        meResponse: new Response(null, { status: 401 }),
        pullResponse: jsonResponse({ error: "model not found" }, 404),
      });
      const config = await configure({ customModelId });
      expect(config.agents?.defaults?.model).toEqual({ primary: "ollama/team-model" });
      expect(
        fetchMock.mock.calls
          .filter(([input]) => requestUrl(input).endsWith("/api/pull"))
          .map(([, init]) => JSON.parse(requestBodyText(init?.body))),
      ).toEqual(customModelId ? [expect.objectContaining({ model: customModelId })] : []);
    },
  );

  it("rejects a signed-out Cloud-only inventory before automatic setup or destructive reset", async () => {
    const { configure, runtime, fetchMock } = startNonInteractive({
      tags: ["gpt-oss:120b-cloud"],
      show: { "gpt-oss:120b-cloud": 131_072 },
      meResponse: new Response(null, { status: 401 }),
    });
    await expect(configure()).rejects.toThrow("ollama signin");
    await expect(
      validateOllamaNonInteractive({
        authChoice: "ollama",
        config: {},
        baseConfig: {},
        opts: {},
        runtime,
        resolveApiKey: async () => null,
      }),
    ).rejects.toThrow("ollama signin");
    expect(fetchMock.mock.calls.map(([input]) => requestUrl(input))).not.toContain(
      "http://127.0.0.1:11434/api/pull",
    );
  });

  it("checks unadvertised embedding capabilities before automatic setup or reset", async () => {
    const { configure, runtime, fetchMock } = startNonInteractive({
      tags: ["gpt-oss:120b-cloud", "local-embed"],
      capabilities: { "local-embed": ["embedding"] },
      meResponse: new Response(null, { status: 401 }),
    });
    await expect(configure()).rejects.toThrow("No Ollama chat models");
    await expect(
      validateOllamaNonInteractive({
        authChoice: "ollama",
        config: {},
        baseConfig: {},
        opts: {},
        runtime,
        resolveApiKey: async () => null,
      }),
    ).rejects.toThrow("No Ollama chat models");
    expect(fetchMock.mock.calls.map(([input]) => requestUrl(input))).not.toContain(
      "http://127.0.0.1:11434/api/pull",
    );
  });

  it.each(["gpt-oss:120b-cloud", "team-model"])(
    "rejects the requested Ollama Cloud model %s on a signed-out daemon",
    async (customModelId) => {
      const { configure } = startNonInteractive({
        tagModels: [
          { name: "qwen3:0.6b" },
          {
            name: "team-model:latest",
            remote_host: "https://ollama.com",
            remote_model: "gpt-oss:120b",
          },
        ],
        meResponse: new Response(null, { status: 401 }),
      });
      await expect(configure({ customModelId })).rejects.toThrow("ollama signin");
    },
  );

  it("allows a self-hosted remote alias during reset preflight and onboarding while signed out", async () => {
    const opts = { customModelId: "team-model" };
    const { configure, runtime } = startNonInteractive({
      tagModels: [
        {
          name: "team-model:latest",
          remote_host: "http://ollama.internal:11434",
          remote_model: "qwen3:0.6b",
        },
      ],
      meResponse: new Response(null, { status: 401 }),
    });
    await expect(
      validateOllamaNonInteractive({
        authChoice: "ollama",
        config: {},
        baseConfig: {},
        opts,
        runtime,
        resolveApiKey: async () => null,
      }),
    ).resolves.toBe(true);
    const config = await configure(opts);
    expect(config.agents?.defaults?.model).toEqual({ primary: "ollama/team-model:latest" });
  });

  it("requires verified cloud access before reset without telling an unverified host to sign in", async () => {
    const { runtime } = startNonInteractive({
      tags: ["kimi-k2.5:cloud"],
      meResponse: new Response(null, { status: 503 }),
    });
    await expect(
      validateOllamaNonInteractive({
        authChoice: "ollama",
        config: {},
        baseConfig: {},
        opts: { customModelId: "kimi-k2.5:cloud" },
        runtime,
        resolveApiKey: async () => null,
      }),
    ).rejects.toThrow("Ollama could not verify cloud sign-in. Try again later.");
  });

  it("rejects a decision model in both non-interactive validation and setup", async () => {
    const { configure, runtime, nextConfig } = startNonInteractive({
      tags: ["classifier"],
      capabilities: { classifier: ["decision", "tools"] },
    });
    const opts = { customModelId: "classifier" };
    await expect(
      validateOllamaNonInteractive({
        authChoice: "ollama",
        config: {},
        baseConfig: {},
        opts,
        runtime,
        resolveApiKey: async () => null,
      }),
    ).rejects.toThrow("Choose a chat model");
    await expect(configure(opts)).rejects.toThrow("Choose a chat model");
    expect(nextConfig).toEqual({});
  });

  it("rejects an explicitly selected embedding-only model despite advertised tools", async () => {
    const { configure, runtime, nextConfig } = startNonInteractive(
      {
        tags: ["embedding-model"],
        capabilities: { "embedding-model": ["embedding", "tools"] },
        fallbackCapabilities: true,
      },
      { agents: { defaults: { model: { primary: "ollama/qwen3:1.7b" } } } },
    );
    await expect(configure({ customModelId: "embedding-model" })).rejects.toThrow(
      "Ollama model embedding-model only supports embeddings. Choose a chat model instead.",
    );
    expect(nextConfig).toEqual({
      agents: { defaults: { model: { primary: "ollama/qwen3:1.7b" } } },
    });
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it.each([
    { name: "empty inventory", tags: [] },
    { name: "undersized inventory", tags: ["small-chat"] },
    {
      name: "agent-capped inventory",
      tags: ["small-chat"],
      contextWindow: 32_768,
      agentNumCtx: 2_048,
    },
  ])(
    "rejects $name without changing config before or after an incomplete pull",
    async ({ tags, contextWindow = 2_048, agentNumCtx }) => {
      const { body, error } = {
        body: '{"status":"pulling manifest"}\n',
        error: "Failed to download missing-model: pull stream ended before success",
      };

      const { configure, runtime, nextConfig, fetchMock } = startNonInteractive(
        {
          tags,
          show: { "small-chat": contextWindow },
          pullResponse: new Response(body, { status: 200 }),
          fallbackCapabilities: true,
        },
        agentNumCtx === undefined
          ? {}
          : {
              agents: {
                defaults: {
                  models: { "ollama/small-chat": { params: { num_ctx: agentNumCtx } } },
                },
              },
            },
      );
      const originalConfig = structuredClone(nextConfig);
      const refusal =
        tags.length > 0 ? /small-chat.*2048 available; 4000 required/ : /No .*Ollama.*models/;

      await expect(
        validateOllamaNonInteractive({
          authChoice: "ollama",
          config: nextConfig,
          baseConfig: nextConfig,
          opts: {},
          runtime,
          resolveApiKey: async () => null,
        }),
      ).rejects.toThrow(refusal);
      expect(fetchMock.mock.calls.map(([input]) => requestUrl(input))).not.toContain(
        "http://127.0.0.1:11434/api/pull",
      );
      await expect(configure({ customModelId: "missing-model" })).rejects.toThrow(refusal);
      expect(runtime.error).toHaveBeenCalledWith(error);
      expect(runtime.log).not.toHaveBeenCalledWith("Downloaded missing-model");
      expect(runtime.exit).not.toHaveBeenCalled();
      expect(nextConfig).toEqual(originalConfig);
    },
  );

  it.each([
    {
      name: "undersized model beyond the scan limit",
      contextWindow: 2_048,
      contextTokens: undefined,
      embeddings: 201,
      primary: "ollama/qwen2.5-coder:7b",
    },
    {
      name: "plain chat at the minimum",
      contextWindow: 4_000,
      contextTokens: undefined,
      embeddings: 0,
      primary: "ollama/small-chat",
    },
    {
      name: "configured allocation",
      contextWindow: 32_768,
      contextTokens: 2_048,
      embeddings: 0,
      primary: "ollama/qwen2.5-coder:7b",
      rejectionNotice: /small-chat.*2048 available; 4000 required.*qwen2.5-coder:7b/,
    },
    {
      name: "native context override",
      contextWindow: 32_768,
      contextTokens: undefined,
      embeddings: 0,
      primary: "ollama/qwen2.5-coder:7b",
      numCtx: 2_048,
      rejectionNotice: /small-chat.*2048 available; 4000 required.*qwen2.5-coder:7b/,
    },
    {
      name: "non-native context override",
      contextWindow: 32_768,
      contextTokens: undefined,
      embeddings: 0,
      primary: "ollama/small-chat",
      numCtx: 2_048,
      api: "openai-completions" as const,
    },
    {
      name: "undersized installed preferred alias",
      contextWindow: 2_048,
      contextTokens: undefined,
      embeddings: 0,
      primary: "ollama/qwen2.5-coder:7b",
      automatic: true,
    },
    {
      name: "embedding-only installed preferred alias",
      contextWindow: 32_768,
      contextTokens: undefined,
      embeddings: 0,
      primary: "ollama/qwen2.5-coder:7b",
      automatic: true,
      capabilities: ["embedding"],
    },
  ])(
    "uses an eligible model for $name",
    async ({
      contextWindow,
      contextTokens,
      embeddings,
      primary,
      automatic = false,
      capabilities = ["completion"],
      numCtx,
      api,
      rejectionNotice,
    }) => {
      const modelId = automatic ? "gemma4:latest" : "small-chat";
      const embeddingNames = Array.from({ length: embeddings }, (_, index) => `embedding-${index}`);
      const { configure, runtime, nextConfig, fetchMock } = startNonInteractive(
        {
          fallbackCapabilities: true,
          tags: [...embeddingNames, modelId, "qwen2.5-coder:7b"],
          show: { [modelId]: contextWindow, "qwen2.5-coder:7b": 8_192 },
          capabilities: {
            ...Object.fromEntries(embeddingNames.map((name) => [name, ["embedding", "tools"]])),
            [modelId]: capabilities,
            "qwen2.5-coder:7b": ["completion"],
          },
          pullResponse: new Response('{"error":"disk full"}\n', { status: 200 }),
        },
        {
          models: {
            providers: {
              ollama: {
                baseUrl: "http://127.0.0.1:11434",
                models: [
                  {
                    ...buildOllamaModelDefinition(modelId, 32_768),
                    contextTokens,
                    api,
                    params: numCtx === undefined ? undefined : { num_ctx: numCtx },
                  },
                ],
              },
            },
          },
          agents: {
            defaults: {
              model: {
                primary: "openai/gpt-5.6-luna",
                fallbacks: ["anthropic/claude-sonnet-4-6"],
              },
            },
          },
        },
      );
      await expect(
        validateOllamaNonInteractive({
          authChoice: "ollama",
          config: nextConfig,
          baseConfig: nextConfig,
          opts: {},
          runtime,
          resolveApiKey: async () => null,
        }),
      ).resolves.toBe(true);
      expect(fetchMock.mock.calls.map(([input]) => requestUrl(input))).not.toContain(
        "http://127.0.0.1:11434/api/pull",
      );
      const result = await configure({ customModelId: automatic ? undefined : "missing-model" });
      if (automatic) {
        expect(fetchMock.mock.calls.map(([input]) => requestUrl(input))).not.toContain(
          "http://127.0.0.1:11434/api/pull",
        );
        expect(runtime.error).not.toHaveBeenCalled();
      } else {
        expect(runtime.error).toHaveBeenCalledWith("Download failed: disk full");
      }
      expect(result.agents?.defaults?.model).toEqual({
        primary,
        fallbacks: ["anthropic/claude-sonnet-4-6"],
      });
      expect(result.models?.providers?.ollama?.apiKey).toBe("ollama-local");
      if (rejectionNotice) {
        expect(runtime.log).toHaveBeenCalledWith(expect.stringMatching(rejectionNotice));
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Learn more:"));
      }
    },
  );

  it.each([
    {
      name: "uncapped",
      cappedModels: [],
      nonChatModels: 197,
      expectedShows: 200,
      primary: "ollama/small-tools",
    },
    {
      name: "preferred model capped",
      cappedModels: ["small-tools"],
      primary: "ollama/large-tools",
    },
    {
      name: "eligible tools beyond the initial scan",
      cappedModels: ["small-tools", "thinking-tools"],
      nonChatModels: 197,
      primary: "ollama/large-tools",
    },
    {
      name: "non-thinking tools beyond an eligible thinking model in the initial scan",
      cappedModels: ["small-tools"],
      nonChatModels: 197,
      primary: "ollama/large-tools",
    },
    {
      name: "failed automatic pull preserves the first eligible chat",
      cappedModels: [],
      initialTools: false,
      nonChatModels: 197,
      expectedShows: 200,
      primary: "ollama/plain-chat",
    },
    {
      name: "failed automatic pull skips a capped chat in fallback order",
      cappedModels: ["plain-chat"],
      initialTools: false,
      nonChatModels: 197,
      expectedShows: 200,
      primary: "ollama/small-tools",
      rejectionNotice: /plain-chat.*2048 available; 4000 required.*small-tools/,
    },
    {
      name: "all tools models capped",
      cappedModels: ["small-tools", "large-tools", "thinking-tools"],
      primary: "ollama/plain-chat",
    },
    {
      name: "agent model capped",
      cappedModels: [],
      agentCappedModels: ["OLLAMA/SMALL-TOOLS"],
      primary: "ollama/large-tools",
      rejectionNotice: /small-tools.*2048 available; 4000 required.*large-tools/,
    },
    {
      name: "provider row overrides the agent model cap",
      cappedModels: ["small-tools"],
      modelNumCtx: 32_768,
      agentCappedModels: ["ollama/small-tools"],
      primary: "ollama/small-tools",
    },
  ])(
    "ranks eligible automatic models ($name)",
    async ({
      cappedModels,
      agentCappedModels = [],
      modelNumCtx = 2_048,
      initialTools = true,
      nonChatModels = 0,
      expectedShows = 4 + nonChatModels,
      primary,
      rejectionNotice,
    }) => {
      const nonChatNames = Array.from(
        { length: nonChatModels },
        (_, index) => `embedding-${index}`,
      );
      const { fetchMock, configure, runtime } = startNonInteractive(
        {
          fallbackCapabilities: true,
          tags: [],
          tagModels: [
            { name: "plain-chat", size: 100 },
            { name: "small-tools", size: 200 },
            { name: "thinking-tools", size: 100 },
            ...nonChatNames.map((name) => ({ name, size: 100 })),
            { name: "large-tools", size: 400 },
          ],
          show: {
            ...Object.fromEntries(nonChatNames.map((name) => [name, 32_768])),
            "plain-chat": 8_192,
            "small-tools": 32_768,
            "large-tools": 32_768,
            "thinking-tools": 32_768,
          },
          capabilities: {
            ...Object.fromEntries(nonChatNames.map((name) => [name, ["embedding"]])),
            "plain-chat": ["completion"],
            "small-tools": initialTools ? ["completion", "tools"] : ["completion"],
            "large-tools": ["completion", "tools"],
            "thinking-tools": initialTools ? ["completion", "tools", "thinking"] : ["completion"],
          },
          pullResponse: new Response('{"error":"disk full"}\n', { status: 200 }),
        },
        {
          models: {
            providers: {
              ollama: {
                baseUrl: "http://127.0.0.1:11434",
                models: cappedModels.map((id) => ({
                  ...buildOllamaModelDefinition(id, 32_768),
                  params: { num_ctx: modelNumCtx },
                })),
              },
            },
          },
          agents: {
            defaults: {
              models: Object.fromEntries(
                agentCappedModels.map((modelRef) => [modelRef, { params: { num_ctx: 2_048 } }]),
              ),
            },
          },
        },
      );
      const result = await configure();

      expect(
        fetchMock.mock.calls
          .map((call) => requestUrl(call[0]))
          .filter((url) => url.endsWith("/api/pull")),
      ).toEqual(initialTools ? [] : ["http://127.0.0.1:11434/api/pull"]);
      expect(result.agents?.defaults?.model).toEqual({ primary });
      expect(
        fetchMock.mock.calls.filter(([input]) => requestUrl(input).endsWith("/api/show")),
      ).toHaveLength(expectedShows);
      if (rejectionNotice) {
        expect(runtime.log).toHaveBeenCalledWith(expect.stringMatching(rejectionNotice));
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Learn more:"));
      }
    },
  );

  it("preserves the capabilities of an explicitly selected model beyond the discovery limit", async () => {
    const modelId = "gemma4:e2b";
    const { configure } = startNonInteractive({
      fallbackCapabilities: true,
      tags: [...Array.from({ length: 200 }, (_, index) => `other-${index}`), modelId],
      show: { [modelId]: 131_072 },
      capabilities: { [modelId]: ["completion", "tools", "vision", "thinking"] },
    });
    const result = await configure({ customModelId: modelId });

    expect(result.agents?.defaults?.model).toEqual({ primary: `ollama/${modelId}` });
    expect(
      result.models?.providers?.ollama?.models?.find((model) => model.id === modelId),
    ).toMatchObject({
      id: modelId,
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 131_072,
      contextTokens: 32_768,
      compat: { supportsTools: true },
    });
  });
});
