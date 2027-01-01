import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import manifest from "../../openclaw.plugin.json" with { type: "json" };
import { withCodexAppServerAcquireDeadline } from "./client-startup-retry.js";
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
      name: "unset",
      saved: undefined,
      mapped: undefined,
      startup: 8_000,
      listing: 4_000,
      ready: true,
    },
    {
      name: "saved default",
      saved: 10_000,
      mapped: 750,
      startup: 8_000,
      listing: 4_000,
      ready: true,
    },
    { name: "short map", saved: undefined, mapped: 750, startup: 0, listing: 800, ready: false },
    {
      name: "long map",
      saved: undefined,
      mapped: 15_000,
      startup: 0,
      listing: 12_000,
      ready: true,
    },
    { name: "short saved", saved: 750, mapped: 15_000, startup: 0, listing: 800, ready: false },
  ])(
    "applies $name to catalog RPCs after shared startup",
    async ({ saved, mapped, startup, listing, ready }) => {
      const owner = createCodexAppServerModelCatalog("codex");
      const config =
        mapped === undefined ? {} : { timeouts: { "plugin.codex.model-discovery": mapped } };
      const validated = validateJsonSchemaValue({
        schema: manifest.configSchema,
        applyDefaults: true,
        value: {
          ...pluginConfig,
          discovery: { enabled: true, ...(saved && { timeoutMs: saved }) },
        },
      });
      if (!validated.ok) {
        throw new Error("Invalid catalog fixture");
      }
      const acquiring = Promise.withResolvers<void>();
      transport.acquire.mockImplementationOnce(async () => {
        acquiring.resolve();
        await delay(startup);
        return { request: transport.request };
      });
      waitForListing = () => delay(listing);
      const result = owner
        .load({ ...params, config }, validated.value)
        .catch((error: unknown) => error);
      await acquiring.promise;
      await vi.advanceTimersByTimeAsync(startup);
      await advance(listing);
      const readiness = owner.read({ ...readParams, config }, validated.value);
      if (ready) {
        expect(await result).toMatchObject({
          entries: [{ id: model.id }],
          outcomes: [{ status: "ready" }],
        });
        expect(readiness).toEqual({ accountType: "chatgpt" });
        expectReleasedAfter("account/read", "config/read", "model/list", "account/read");
      } else {
        expect(await result).toBeInstanceOf(Error);
        expect(readiness).toBeUndefined();
        expectReleasedAfter("account/read", "config/read", "model/list");
      }
    },
  );

  it.each([
    {
      name: "default",
      configuredMs: undefined,
      overrideMs: undefined,
      total: 10_000,
      probe: 3_000,
    },
    { name: "shorter", configuredMs: 750, overrideMs: undefined, total: 750, probe: 3_000 },
    { name: "longer override", configuredMs: 750, overrideMs: 12_000, total: 12_000, probe: 350 },
  ])("starts the $name catalog budget after login and shared startup", async (testCase) => {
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
    await vi.advanceTimersByTimeAsync(testCase.total - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await result).toBeInstanceOf(Error);
    listed.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expectReleasedAfter("account/read", "config/read", "model/list");
    expect(owner.read({ ...readParams, config }, configured)).toBeUndefined();
  });

  it("does not acquire a client or publish readiness when the independent login probe times out", async () => {
    const owner = createCodexAppServerModelCatalog("codex");
    const config = { timeouts: { "plugin.codex.native-auth.probe": 350 } };
    transport.login.mockResolvedValueOnce({ ...loggedIn, termination: "timeout" });
    await expect(owner.load({ ...params, config }, nativeConfig)).resolves.toEqual({ entries: [] });
    expect(transport.login).toHaveBeenCalledExactlyOnceWith(
      expect.any(Array),
      expect.objectContaining({ timeoutMs: 350, killProcessTree: true }),
    );
    expect(transport.acquire).not.toHaveBeenCalled();
    expect(transport.request).not.toHaveBeenCalled();
    expect(owner.read({ ...readParams, config }, nativeConfig)).toBeUndefined();
  });

  it.each(["startup", "late lease"] as const)(
    "cancels a stalled %s without starting late work",
    async (phase) => {
      const owner = createCodexAppServerModelCatalog("codex");
      const configured = { ...nativeConfig, discovery: { timeoutMs: 750 } };
      const started = Promise.withResolvers<AbortSignal | undefined>();
      const finish = Promise.withResolvers<void>();
      transport.acquire.mockImplementationOnce(async (options) => {
        started.resolve(options.abandonSignal);
        if (phase === "startup") {
          await withCodexAppServerAcquireDeadline(
            options.timeoutMs,
            finish.promise,
            options.abandonSignal,
          );
        } else {
          await finish.promise;
        }
        return { request: transport.request };
      });
      const input = { ...params, config: { timeouts: { "plugin.codex.app-server.startup": 750 } } };
      const result = owner.load(input, configured).catch((error: unknown) => error);
      const signal = await started.promise;
      expect(transport.acquire.mock.calls[0]?.[0].timeoutMs).toBe(750);
      await vi.advanceTimersByTimeAsync(749);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      if (phase === "late lease") {
        finish.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(signal?.aborted).toBe(true);
      expect(await result).toBeInstanceOf(Error);
      finish.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.acquire).toHaveBeenCalledOnce();
      expect(transport.release).toHaveBeenCalledTimes(phase === "late lease" ? 1 : 0);
      expect(transport.request).not.toHaveBeenCalled();
      expect(owner.read({ ...readParams, config: input.config }, configured)).toBeUndefined();
    },
  );

  it.each([
    { cached: false, releasedAt: 749 },
    { cached: false, releasedAt: 750 },
    { cached: false, releasedAt: 751 },
    { cached: true, releasedAt: 749 },
    { cached: true, releasedAt: 750 },
    { cached: true, releasedAt: 751 },
  ])(
    "checks the catalog deadline after release at $releasedAt ms (cached=$cached)",
    async ({ cached, releasedAt }) => {
      const owner = createCodexAppServerModelCatalog("codex");
      const configured = { ...pluginConfig, discovery: { timeoutMs: 750 } };
      using clock = vi.spyOn(performance, "now").mockReturnValue(0);
      waitForListing = async () => {};
      if (cached) {
        await owner.load(params, configured);
        expect(owner.read(readParams, configured)).toEqual({ accountType: "chatgpt" });
        transport.request.mockClear();
        transport.release.mockClear();
      }
      transport.release.mockImplementationOnce(() => clock.mockReturnValue(releasedAt));
      const result = owner.load(params, configured);
      if (releasedAt < 750) {
        await expect(result).resolves.toMatchObject({ entries: [{ id: model.id }] });
        expect(owner.read(readParams, configured)).toEqual({ accountType: "chatgpt" });
      } else {
        await expect(result).rejects.toThrow(/timed out/);
        expect(owner.read(readParams, configured)).toBeUndefined();
      }
      expectReleasedAfter(
        "account/read",
        ...(cached ? [] : ["config/read", "model/list", "account/read"]),
      );
    },
  );

  it.each([
    { catalog: 100, page: 20000, ready: false },
    { catalog: 1000, page: 30, ready: true },
  ])(
    "keeps one catalog deadline of $catalog ms independent of the model-switch page limit",
    async ({ catalog, page, ready }) => {
      const owner = createCodexAppServerModelCatalog("codex");
      const config = {
        timeouts: {
          "plugin.codex.model-discovery": catalog,
          "plugin.codex.thread.model-switch-page": page,
        },
      };
      const request = transport.request.getMockImplementation();
      if (!request) {
        throw new Error("Missing catalog transport fixture");
      }
      let pages = 0;
      transport.request.mockImplementation(async (method: string) => {
        if (method !== "model/list") {
          return request(method);
        }
        modelRequestStarted.resolve();
        await delay(70);
        pages += 1;
        return {
          data: [createModelFixture("entry-" + pages)],
          nextCursor: pages === 1 ? "second" : null,
        };
      });
      const load = owner.load({ ...params, config }, pluginConfig);
      const result = ready
        ? expect(load).resolves.toMatchObject({ entries: [{ id: "entry-1" }, { id: "entry-2" }] })
        : expect(load).rejects.toThrow(/timed out/);
      await advance(140);
      await result;
      expectReleasedAfter(
        "account/read",
        "config/read",
        "model/list",
        "model/list",
        ...(ready ? ["account/read"] : []),
      );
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
