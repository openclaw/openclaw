import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexAppServerModelCatalog } from "./model-catalog.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import { listAllCodexAppServerModels } from "./models.js";

const transport = vi.hoisted(() => ({
  login: vi.fn(),
  acquire: vi.fn(),
  request: vi.fn(),
  release: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runUtf8CommandWithTimeout: transport.login,
}));
vi.mock("./shared-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-client.js")>()),
  getLeasedSharedCodexAppServerClient: transport.acquire,
  createIsolatedCodexAppServerClient: vi.fn(),
  captureSharedCodexAppServerCatalogLifetime: () => () => true,
  releaseLeasedSharedCodexAppServerClient: transport.release,
  retireSharedCodexAppServerClientIfCurrent: vi.fn(),
}));

const params = {
  config: {},
  agentId: "main",
  agentDir: "/synthetic/agent",
  workspaceDir: "/synthetic/workspace",
};
const pluginConfig = { appServer: { transport: "websocket", url: "ws://localhost:12345" } };
const nativeConfig = { appServer: { command: "synthetic-codex", homeScope: "user" } };
const loggedIn = { code: 0, termination: "exit", stderr: "Logged in using ChatGPT", stdout: "" };
const model = createModelFixture("synthetic-model", ["text"]);
function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe("Codex catalog refresh deadline", () => {
  let modelRequestStarted: ReturnType<typeof Promise.withResolvers<void>>;
  let waitForListing: () => Promise<void>;
  const readParams = { ...params, provider: "openai", modelId: model.id };
  async function advance(ms = 5_100) {
    await modelRequestStarted.promise;
    await vi.advanceTimersByTimeAsync(ms);
  }
  function expectReleasedAfter(...methods: string[]) {
    expect(transport.request.mock.calls.map(([method]) => method)).toEqual(methods);
    expect(transport.release).toHaveBeenCalledOnce();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    modelRequestStarted = Promise.withResolvers<void>();
    waitForListing = () => delay(5_100);
    transport.login.mockReset().mockResolvedValue(loggedIn);
    transport.acquire.mockReset().mockResolvedValue({ request: transport.request });
    transport.release.mockClear();
    transport.request.mockReset().mockImplementation(async (method: string) => {
      if (method === "config/read") {
        return { config: {}, origins: {}, layers: [] };
      }
      if (method === "model/list") {
        modelRequestStarted.resolve();
        await waitForListing();
        return { data: [model], nextCursor: null };
      }
      if (method === "account/read") {
        return { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
      }
      throw new Error(`Unexpected method: ${method}`);
    });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("allows native refresh fallback before publishing account-scoped readiness", async () => {
    const owner = createCodexAppServerModelCatalog("codex");
    const result = expect(owner.load(params, pluginConfig)).resolves.toEqual({
      entries: [expect.objectContaining({ id: model.id, nativeRuntime: "codex" })],
      outcomes: [{ provider: "openai", status: "ready", modelAccessPrograms: [] }],
    });
    await advance();
    await result;
    expect(owner.read(readParams, pluginConfig)).toEqual({ accountType: "chatgpt" });
    expectReleasedAfter("account/read", "config/read", "model/list", "account/read");
  });

  it.each([
    {
      name: "default",
      configuredMs: undefined,
      overrideMs: undefined,
      total: 10_000,
      probe: 3_000,
    },
    { name: "shorter", configuredMs: 750, overrideMs: undefined, total: 750, probe: 750 },
    { name: "longer override", configuredMs: 750, overrideMs: 12_000, total: 12_000, probe: 350 },
  ])("shares the $name budget across login, startup and RPCs", async (testCase) => {
    const owner = createCodexAppServerModelCatalog("codex");
    const config = {
      timeouts: {
        ...(testCase.configuredMs && { "plugin.codex.model-discovery": testCase.configuredMs }),
        ...(testCase.overrideMs && { "plugin.codex.native-auth.probe": 350 }),
      },
    };
    const configured = {
      ...nativeConfig,
      ...(testCase.overrideMs && { discovery: { timeoutMs: testCase.overrideMs } }),
    };
    const login = Promise.withResolvers<void>();
    const acquire = Promise.withResolvers<void>();
    const listed = Promise.withResolvers<void>();
    transport.login.mockImplementationOnce(async () => {
      login.resolve();
      await delay(100);
      return loggedIn;
    });
    transport.acquire.mockImplementationOnce(async () => {
      acquire.resolve();
      await delay(200);
      return { request: transport.request };
    });
    waitForListing = () => listed.promise;
    const result = owner.load({ ...params, config }, configured).catch((error: unknown) => error);
    await login.promise;
    expect(transport.login).toHaveBeenCalledOnce();
    expect(transport.login.mock.calls[0]?.[1].timeoutMs).toBe(testCase.probe);
    await vi.advanceTimersByTimeAsync(100);
    await acquire.promise;
    await vi.advanceTimersByTimeAsync(200);
    await modelRequestStarted.promise;
    const signal = transport.request.mock.calls.at(-1)?.[2].signal as AbortSignal;
    await vi.advanceTimersByTimeAsync(testCase.total - 301);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await result).toBeInstanceOf(Error);
    listed.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expectReleasedAfter("account/read", "config/read", "model/list");
    expect(owner.read({ ...readParams, config }, configured)).toBeUndefined();
  });

  it.each(["login", "startup"] as const)(
    "cancels a stalled %s without starting late work",
    async (phase) => {
      const owner = createCodexAppServerModelCatalog("codex");
      const configured = { ...nativeConfig, discovery: { timeoutMs: 750 } };
      const started = Promise.withResolvers<AbortSignal | undefined>();
      const finish = Promise.withResolvers<void>();
      transport.login.mockImplementationOnce(async (_argv, options) => {
        if (phase === "login") {
          started.resolve(options.signal);
          await finish.promise;
        }
        return loggedIn;
      });
      transport.acquire.mockImplementationOnce(async (options) => {
        started.resolve(options.abandonSignal);
        await finish.promise;
        return { request: transport.request };
      });
      const result = owner.load(params, configured).catch((error: unknown) => error);
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(750);
      expect(signal?.aborted).toBe(true);
      expect(await result).toBeInstanceOf(Error);
      finish.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.acquire).toHaveBeenCalledTimes(phase === "startup" ? 1 : 0);
      expect(transport.release).toHaveBeenCalledTimes(phase === "startup" ? 1 : 0);
      expect(transport.request).not.toHaveBeenCalled();
      expect(owner.read(readParams, configured)).toBeUndefined();
    },
  );

  it("allows the same native fallback for standalone listing", async () => {
    const result = expect(listAllCodexAppServerModels()).resolves.toMatchObject({
      models: [{ id: model.id }],
    });
    await advance();
    await result;
    expect(transport.release).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "top-level deadline", configuredMs: 750, discovery: undefined },
    { name: "discovery override", configuredMs: 20_000, discovery: { timeoutMs: 750 } },
  ])("honors the $name without publishing a late result", async ({ configuredMs, discovery }) => {
    const owner = createCodexAppServerModelCatalog("codex");
    const configured = { ...pluginConfig, discovery };
    const config = { timeouts: { "plugin.codex.model-discovery": configuredMs } };
    const rejected = expect(owner.load({ ...params, config }, configured)).rejects.toThrow(
      /timed out/,
    );
    await advance(750);
    await rejected;
    await vi.advanceTimersByTimeAsync(5_100);
    expect(owner.read({ ...readParams, config }, configured)).toBeUndefined();
    expectReleasedAfter("account/read", "config/read", "model/list");
  });
});
