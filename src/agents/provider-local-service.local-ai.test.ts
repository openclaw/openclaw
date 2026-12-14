import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { setTimeout as waitRealMs } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { createDeferredCore } from "../shared/deferred.js";
import { holdEmbeddedAttemptLocalModel } from "./embedded-agent-runner/run/attempt-local-model-hold.js";
import {
  prepareLocalAiRouterCall,
  resolveLocalAiModel,
  resolvePublishedLocalAiRoute,
  unloadLocalAiModelsAtStop,
} from "./llama-cpp-router.js";
import {
  ensureModelProviderLocalService,
  prepareModelProviderLocalServiceHold,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import {
  hasManagedProviderLocalServices,
  stopActiveManagedProviderLocalServices,
} from "./provider-runtime-lifecycle.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";

const power = vi.hoisted(() => ({ source: "ac" as "ac" | "battery", watchers: 0 }));
const logs = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
/** Every health check and router call the local services send, to any address. */
const sent = vi.hoisted(() => [] as string[]);
/** While `held` is set, each router call waits for it before the transport prepares it. */
const guard = vi.hoisted(() => ({
  held: undefined as Promise<unknown> | undefined,
  reached: vi.fn(),
}));

const routerChecks = vi.hoisted(() => [] as Promise<boolean>[]);

vi.mock("./llama-cpp-router.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llama-cpp-router.js")>();
  return {
    ...actual,
    isLocalAiRouter: (...args: Parameters<typeof actual.isLocalAiRouter>) => {
      const checked = actual.isLocalAiRouter(...args);
      routerChecks.push(checked);
      return checked;
    },
  };
});
vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: () => power.source,
  readCurrentHostPowerSource: async () => power.source,
  onHostPowerSourceChange: () => {
    power.watchers += 1;
    return () => {
      power.watchers -= 1;
    };
  },
}));
vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/net/fetch-guard.js")>();
  return {
    ...actual,
    fetchConfiguredLocalOriginWithSsrFGuard: async (
      params: Parameters<typeof actual.fetchConfiguredLocalOriginWithSsrFGuard>[0],
    ) => {
      sent.push(params.url);
      if (guard.held) {
        guard.reached();
        await guard.held;
      }
      return await actual.fetchConfiguredLocalOriginWithSsrFGuard(params);
    },
  };
});
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) =>
      subsystem === "local-ai-router"
        ? { ...actual.createSubsystemLogger(subsystem), ...logs }
        : actual.createSubsystemLogger(subsystem),
  };
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The headers of a turn's request to the app's router: the provider's key. */
const TURN = { authorization: "Bearer router-key" };
const UNLOAD = 'POST /models/unload {"model":"qwen"} Bearer router-key';
const KEYLESS = 'POST /models/unload {"model":"qwen"} no key';
const ENDS = ["idle unload", "stop"] as const;
type UnloadAfterMs = NonNullable<
  NonNullable<NonNullable<OpenClawConfig["models"]>["localModels"]>["unloadAfterMs"]
>;

function modelRow(id: string, fields: Partial<ModelDefinitionConfig> = {}): ModelDefinitionConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
    ...fields,
  };
}

function appProvider(baseUrl: string, fields: Partial<ModelProviderConfig> = {}) {
  return {
    baseUrl,
    api: "openai-completions",
    apiKey: "router-key",
    models: [modelRow("qwen"), modelRow("big")],
    ...fields,
  } satisfies ModelProviderConfig;
}

function appConfig(baseUrl: string, fields?: Partial<ModelProviderConfig>): OpenClawConfig {
  return { models: { providers: { llamacpp: appProvider(baseUrl, fields) } } };
}

function routerModel(baseUrl: string, id = "qwen", provider = "llamacpp"): Model {
  return {
    id,
    name: id,
    provider,
    api: "openai-completions",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 2_048,
  };
}

describe("resolveLocalAiModel", () => {
  const baseUrl = "http://127.0.0.1:8080/v1";

  it.each([
    { name: "", cfg: appConfig(baseUrl) },
    {
      name: " whose row carries the provider's prefix",
      cfg: appConfig(baseUrl, { models: [modelRow("llamacpp/qwen")] }),
    },
    { name: " whose provider sends no key (auth none)", cfg: appConfig(baseUrl, { auth: "none" }) },
  ])("recognizes a model the app's llama.cpp router serves$name", ({ cfg }) => {
    expect(resolveLocalAiModel(cfg, "llamacpp", "qwen")).toEqual({
      provider: "llamacpp",
      id: "qwen",
      baseUrl,
    });
  });

  it.each<{ name: string; cfg: OpenClawConfig; provider?: string; model?: string }>([
    {
      name: "another provider",
      cfg: { models: { providers: { ollama: appProvider(baseUrl) } } },
      provider: "ollama",
    },
    {
      name: "a provider whose server OpenClaw starts",
      cfg: appConfig(baseUrl, { localService: { command: "/usr/bin/llama-server" } }),
    },
    { name: "a provider marked remote", cfg: appConfig(baseUrl, { remote: true }) },
    { name: "another adapter", cfg: appConfig(baseUrl, { api: "openai-responses" }) },
    { name: "a host name", cfg: appConfig("http://localhost:8080/v1") },
    { name: "an https address", cfg: appConfig("https://127.0.0.1:8080/v1") },
    { name: "another computer", cfg: appConfig("http://192.168.1.50:8080/v1") },
    { name: "a model the provider does not list", cfg: appConfig(baseUrl), model: "other" },
    { name: "a provider with an auth mode", cfg: appConfig(baseUrl, { auth: "token" }) },
    {
      name: "a provider that sends headers",
      cfg: appConfig(baseUrl, { headers: { "X-Route": "fixture" } }),
    },
    {
      name: "a provider that trusts no private network",
      cfg: appConfig(baseUrl, { request: { allowPrivateNetwork: false } }),
    },
  ])("does not recognize $name", ({ cfg, provider = "llamacpp", model = "qwen" }) => {
    expect(resolveLocalAiModel(cfg, provider, model)).toBeUndefined();
  });

  it.each([
    { name: "not while an environment proxy would carry it", noProxy: "", recognized: false },
    {
      name: "while NO_PROXY keeps loopback addresses off the environment proxy",
      noProxy: "127.0.0.1",
      recognized: true,
    },
  ])(
    "recognizes the model only when a turn's request reaches the router directly: $name",
    ({ noProxy, recognized }) => {
      vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:3128");
      vi.stubEnv("http_proxy", "http://127.0.0.1:3128");
      vi.stubEnv("NO_PROXY", noProxy);
      vi.stubEnv("no_proxy", noProxy);
      try {
        expect(resolveLocalAiModel(appConfig(baseUrl), "llamacpp", "qwen") !== undefined).toBe(
          recognized,
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe("Local AI router unload", () => {
  const servers: (http.Server | net.Server)[] = [];
  beforeAll(async () => {
    const baseUrl = "http://127.0.0.1:9/v1";
    await prepareLocalAiRouterCall(appConfig(baseUrl), routerModel(baseUrl), undefined);
  });
  afterEach(async () => {
    guard.held = undefined;
    await stopManagedProviderLocalServices();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    clearRuntimeConfigSnapshot();
    power.source = "ac";
    sent.length = 0;
    routerChecks.length = 0;
    vi.clearAllMocks();
    for (const server of servers.splice(0)) {
      if (server instanceof http.Server) {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  /** A stand-in for the app's router; `answer.held` delays its answers until it settles. */
  async function startRouter({ models = routerModels }: { models?: () => unknown } = {}) {
    const answer: { status: number; silent: boolean; held?: Promise<unknown> } = {
      status: 200,
      silent: false,
    };
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        const list = req.method === "GET" && req.url === "/models" ? models() : undefined;
        if (list !== undefined) {
          res.statusCode = typeof list === "number" ? list : 200;
          res.end(JSON.stringify(list));
          return;
        }
        requests.push(`${req.method} ${req.url} ${body} ${req.headers.authorization ?? "no key"}`);
        const { status, silent, held } = answer;
        if (!silent) {
          void Promise.resolve(held).then(() => {
            res.statusCode = status;
            res.end("{}");
          });
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    return { answer, requests, server, baseUrl, model: routerModel(baseUrl) };
  }

  function routerModels() {
    return {
      object: "list",
      data: ["qwen", "big"].map((id) => ({ id, object: "model", status: { value: "loaded" } })),
    };
  }

  function publish(
    baseUrl: string,
    unloadAfterMs: UnloadAfterMs,
    fields?: Partial<ModelProviderConfig>,
  ): OpenClawConfig {
    const app = appConfig(baseUrl, fields);
    const cfg = { ...app, models: { ...app.models, localModels: { unloadAfterMs } } };
    setRuntimeConfigSnapshot(cfg);
    return cfg;
  }

  /**
   * A turn's request to the router, as its transport leases the model with the request's headers
   * and then sends it directly.
   */
  async function request(model: Model, headers: HeadersInit | undefined = TURN) {
    const lease = await ensureModelProviderLocalService(model, headers);
    if (!lease) {
      throw new Error("Expected a lease for the app's router model");
    }
    lease.dispatched?.();
    await Promise.all(routerChecks.splice(0));
    return lease;
  }

  // The idle clock also follows real time, so the unload request is answered.
  function useIdleClock() {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  }

  async function usedThenIdle(
    router: { baseUrl: string; model: Model },
    unloadAfterMs: UnloadAfterMs = { pluggedIn: MINUTE },
  ) {
    publish(router.baseUrl, unloadAfterMs);
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
  }

  /** As a Gateway stops: its close clears the published config before the provider cleanup. */
  async function stopGateway() {
    clearRuntimeConfigSnapshot();
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
  }

  /** Ends the use: the unload time passes, or the Gateway stops. */
  async function unloadAt(end: (typeof ENDS)[number]) {
    if (end === "stop") {
      await stopGateway();
    } else {
      vi.advanceTimersByTime(MINUTE);
    }
  }

  /** An HTTP proxy in the environment that counts the connections it gets and answers none. */
  async function startProxy({ noProxy = "" } = {}) {
    let connections = 0;
    const proxy = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    servers.push(proxy);
    await new Promise<void>((resolve) => {
      proxy.listen(0, "127.0.0.1", resolve);
    });
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    for (const name of ["http_proxy", "HTTP_PROXY"]) {
      vi.stubEnv(name, url);
    }
    for (const name of ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
      vi.stubEnv(name, "");
    }
    for (const name of ["no_proxy", "NO_PROXY"]) {
      vi.stubEnv(name, noProxy);
    }
    return { connections: () => connections };
  }

  const SENT = { timeout: 5_000 };

  async function expectNoRequestAfter(router: { requests: string[] }, ms: number) {
    const before = [...router.requests];
    vi.advanceTimersByTime(ms);
    await waitRealMs(75);
    expect(router.requests).toEqual(before);
  }

  async function expectUnloadAfter(router: { requests: string[] }, ms: number) {
    const before = [...router.requests];
    vi.advanceTimersByTime(ms);
    await expect.poll(() => router.requests, SENT).toEqual([...before, UNLOAD]);
  }

  it("unloads a model the unload time after its last request ends, with that request's key", async () => {
    const router = await startRouter();
    await usedThenIdle(router);

    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
    expect(logs.info).toHaveBeenCalledWith(
      expect.stringMatching(/^Unloading idle local model llamacpp\/qwen after 60\d{3} ms$/u),
    );

    // Unloaded: nothing counts down any more.
    publish(router.baseUrl, { pluggedIn: MINUTE });
    await expectNoRequestAfter(router, 10 * MINUTE);
  });

  it("stops the countdown while a later request runs", async () => {
    const router = await startRouter();
    await usedThenIdle(router);
    await expectNoRequestAfter(router, 30 * SECOND);

    const second = await request(router.model);
    await expectNoRequestAfter(router, 10 * MINUTE);
    second.release();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("counts a request released twice once", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const done = await request(router.model);
    done.release();
    done.release();
    const running = await request(router.model);
    const other = await request(router.model);
    useIdleClock();
    other.release();

    await expectNoRequestAfter(router, 10 * MINUTE);
    running.release();
    await expectUnloadAfter(router, MINUTE);
  });

  it.each(
    [
      { name: "has none", fields: { apiKey: undefined } },
      { name: "has the no-auth marker", fields: { apiKey: "custom-local" } },
      { name: "sends none (auth none) despite its key", fields: { auth: "none", apiKey: "k" } },
    ].flatMap((form) => ENDS.map((end) => ({ ...form, end }))),
  )("sends no key at the $end when the provider $name", async ({ fields, end }) => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE }, fields as Partial<ModelProviderConfig>);
    useIdleClock();
    (await request(router.model, {})).release();

    await unloadAt(end);

    await expect.poll(() => router.requests, SENT).toEqual([KEYLESS]);
  });

  it.each([
    {
      name: "a single-model llama-server",
      models: () => ({
        object: "list",
        data: [{ id: "qwen", object: "model", owned_by: "llamacpp", meta: {} }],
      }),
    },
    { name: "a server whose model list does not answer", models: () => 404 },
  ])("leaves $name alone after a reply: no unload at idle or at stop", async ({ models }) => {
    const server = await startRouter({ models });
    server.answer.status = 404;
    publish(server.baseUrl, { pluggedIn: MINUTE });
    const first = await request(server.model);
    useIdleClock();
    first.release();

    await expectNoRequestAfter(server, 10 * MINUTE);
    server.answer.silent = true;
    let leased = false;
    const next = request(server.model).then((lease) => {
      leased = true;
      return lease;
    });
    await waitRealMs(75);
    expect(leased).toBe(true);
    (await next).release();
    await unloadAt("stop");
    await waitRealMs(75);
    expect(server.requests).toEqual([]);
  });

  it("applies a saved unload time from the same release", async () => {
    const router = await startRouter();
    await usedThenIdle(router, { pluggedIn: 10 * MINUTE });
    await expectNoRequestAfter(router, 10 * SECOND);

    publish(router.baseUrl, { pluggedIn: 30 * SECOND });
    await expectNoRequestAfter(router, 20 * SECOND - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("keeps the model loaded while a reply holds it", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const endReply = prepareModelProviderLocalServiceHold(router.model)?.();
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
    await expectNoRequestAfter(router, 10 * MINUTE);

    endReply?.();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("times each model of the router on its own", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const qwen = await request(router.model);
    const big = await request(routerModel(router.baseUrl, "big"));
    useIdleClock();
    qwen.release();

    await expectUnloadAfter(router, MINUTE);
    big.release();
  });

  it("asks nothing when the app no longer publishes the model", async () => {
    const router = await startRouter();
    await usedThenIdle(router);
    publish(router.baseUrl, { pluggedIn: MINUTE }, { models: [modelRow("big")] });

    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(logs.info).not.toHaveBeenCalled();
  });

  it("does not follow the power source for a model the app stopped publishing while a request held it", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: 0, onBattery: 5 * MINUTE });
    const lease = await request(router.model);
    publish(router.baseUrl, { pluggedIn: 0, onBattery: 5 * MINUTE }, { models: [modelRow("big")] });
    await waitRealMs(75);

    lease.release();

    expect(power.watchers).toBe(0);
    useIdleClock();
    await expectNoRequestAfter(router, 10 * MINUTE);
  });

  it("takes no lease or hold for a request still on the router the app left", async () => {
    const first = await startRouter();
    const moved = await startRouter();
    publish(moved.baseUrl, { pluggedIn: MINUTE });

    await expect(ensureModelProviderLocalService(first.model)).resolves.toBeUndefined();
    expect(prepareModelProviderLocalServiceHold(first.model)).toBeUndefined();
  });

  it.each([
    { status: 400, level: "debug", line: "Idle local model llamacpp/qwen was not loaded" },
    {
      status: 500,
      level: "warn",
      line: "Unloading idle local model llamacpp/qwen failed: HTTP 500",
    },
  ] as const)(
    "records an unload the router answers with $status",
    async ({ status, level, line }) => {
      const router = await startRouter();
      router.answer.status = status;
      await usedThenIdle(router);

      await expectUnloadAfter(router, MINUTE);
      await expect.poll(() => logs[level].mock.calls).toEqual([[line]]);
      expect(logs[level === "warn" ? "debug" : "warn"]).not.toHaveBeenCalled();
    },
  );

  it("stops waiting for an unload the router never answers after 30 seconds", async () => {
    const router = await startRouter();
    router.answer.silent = true;
    await usedThenIdle(router);
    vi.advanceTimersByTime(MINUTE);
    await expect.poll(() => router.requests, SENT).toHaveLength(1);

    vi.advanceTimersByTime(30 * SECOND - SECOND);
    await waitRealMs(75);
    expect(logs.warn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SECOND);
    await expect
      .poll(() => logs.warn.mock.calls.flat())
      .toEqual([expect.stringMatching(/^Unloading idle local model llamacpp\/qwen failed: /u)]);
  });

  it("tries a failed unload again at each check until the router unloads the model", async () => {
    const router = await startRouter();
    router.answer.status = 503;
    await usedThenIdle(router);
    await expectUnloadAfter(router, MINUTE);
    const failed = "Unloading idle local model llamacpp/qwen failed: HTTP 503";
    await expect.poll(() => logs.warn.mock.calls).toEqual([[failed]]);

    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
    await expect.poll(() => logs.debug.mock.calls.flat()).toContain(failed);
    router.answer.status = 200;
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);

    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(router.requests).toHaveLength(3);
    expect(logs.warn).toHaveBeenCalledTimes(1);
  });

  it("stops trying a failed unload once the model is used again", async () => {
    const router = await startRouter();
    router.answer.status = 503;
    await usedThenIdle(router);
    await expectUnloadAfter(router, MINUTE);
    await expect.poll(() => logs.warn.mock.calls).toHaveLength(1);

    const second = await request(router.model);
    await expectNoRequestAfter(router, 10 * MINUTE);
    second.release();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
    await expect.poll(() => logs.warn.mock.calls).toHaveLength(2);
  });

  it("lets a request load the model again only after an unload in progress ends", async () => {
    const router = await startRouter();
    const unloaded = createDeferredCore();
    router.answer.held = unloaded.promise;
    await usedThenIdle(router);
    await expectUnloadAfter(router, MINUTE);

    let leased = false;
    const next = ensureModelProviderLocalService(router.model, TURN).then((lease) => {
      leased = true;
      return lease;
    });
    await waitRealMs(75);
    expect(leased).toBe(false);
    router.answer.held = undefined;
    unloaded.resolve(undefined);
    const second = await next;

    expect(second).toBeDefined();
    second?.dispatched?.();
    second?.release();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("sends one unload when the unload time changes while it runs", async () => {
    const router = await startRouter();
    const unloaded = createDeferredCore();
    router.answer.held = unloaded.promise;
    await usedThenIdle(router);
    await expectUnloadAfter(router, MINUTE);

    publish(router.baseUrl, { pluggedIn: 30 * SECOND });
    await expectNoRequestAfter(router, 20 * SECOND);
    router.answer.held = undefined;
    unloaded.resolve(undefined);
    await expect.poll(() => hasManagedProviderLocalServices()).toBe(false);
    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(router.requests).toEqual([UNLOAD]);
  });

  it.each(ENDS)(
    "sends the key behind the sealed credential of the model's last request at the %s",
    async (end) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      useIdleClock();
      (await request(router.model, { authorization: "Bearer old-key" })).release();
      const sealed = mintSecretSentinel("sealed-key", { label: "local-ai-unload-test" });
      (await request(router.model, { authorization: `Bearer ${sealed}` })).release();

      await unloadAt(end);

      await expect
        .poll(() => router.requests, SENT)
        .toEqual(['POST /models/unload {"model":"qwen"} Bearer sealed-key']);
    },
  );

  it.each(ENDS)("sends nothing at the %s for a model only a run's hold took", async (end) => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    useIdleClock();
    holdEmbeddedAttemptLocalModel({ model: router.model, runId: "run" })();

    await unloadAt(end);

    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(router.requests).toEqual([]);
  });

  it.each([
    { name: "an environment proxy carries it", noProxy: "", direct: false },
    {
      name: "NO_PROXY keeps loopback addresses off the environment proxy",
      noProxy: "127.0.0.1",
      direct: true,
    },
  ])(
    "counts down and unloads only a model whose Send reached the router directly: $name",
    async ({ noProxy, direct }) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const proxy = await startProxy({ noProxy });
      useIdleClock();
      const send = buildGuardedModelFetch(router.model, 2_000, { sanitizeSse: false });

      const reply = send(`${router.baseUrl}/chat/completions`, {
        method: "POST",
        headers: TURN,
        body: "{}",
      });
      if (direct) {
        await (await reply).text();
      } else {
        await expect(reply).rejects.toThrow();
      }
      await Promise.all(routerChecks.splice(0));
      vi.advanceTimersByTime(MINUTE);
      await waitRealMs(75);
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

      await expect
        .poll(() => router.requests, SENT)
        .toEqual(direct ? ["POST /v1/chat/completions {} Bearer router-key", UNLOAD] : []);
      expect(proxy.connections() > 0).toBe(!direct);
    },
  );

  it.each([
    { name: "the app moves the model to another router", change: "move" },
    { name: "the provider trusts no private network any more", change: "policy" },
    { name: "an environment proxy would carry it", change: "proxy" },
  ] as const)(
    "drops an idle unload at dispatch once $name while it is prepared",
    async ({ change }) => {
      const router = await startRouter();
      const moved = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      const dispatch = createDeferredCore();
      guard.held = dispatch.promise;
      lease.release();
      vi.advanceTimersByTime(MINUTE);
      await vi.waitFor(() => expect(guard.reached).toHaveBeenCalled(), SENT);

      if (change === "move") {
        publish(moved.baseUrl, { pluggedIn: MINUTE });
      } else if (change === "policy") {
        publish(router.baseUrl, { pluggedIn: MINUTE }, { request: { allowPrivateNetwork: false } });
      } else {
        await startProxy();
      }
      guard.held = undefined;
      dispatch.resolve(undefined);

      await expectNoRequestAfter(router, 10 * MINUTE);
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
      expect([router.requests, moved.requests]).toEqual([[], []]);
    },
  );

  describe("when the Gateway stops", () => {
    it("unloads a model it used, once, with its last request's key, and counts down no more", async () => {
      const router = await startRouter();
      await usedThenIdle(router);

      await stopGateway();

      expect(router.requests).toEqual([UNLOAD]);
      expect(logs.info).toHaveBeenCalledWith(
        "Unloading local model llamacpp/qwen: the Gateway is stopping",
      );
      await expectNoRequestAfter(router, 10 * MINUTE);
    });

    it.each([
      { outcome: "succeeded", status: 200, unloads: [UNLOAD] },
      { outcome: "failed", status: 503, unloads: [UNLOAD, UNLOAD] },
    ])(
      "waits for an idle unload in progress that $outcome before it sends its own",
      async ({ status, unloads }) => {
        const router = await startRouter();
        const answered = createDeferredCore();
        router.answer.status = status;
        router.answer.held = answered.promise;
        await usedThenIdle(router);
        await expectUnloadAfter(router, MINUTE);

        const stopped = stopGateway();
        await waitRealMs(200);
        expect(router.requests).toEqual([UNLOAD]);
        router.answer.status = 200;
        router.answer.held = undefined;
        answered.resolve(undefined);
        await stopped;

        expect(router.requests).toEqual(unloads);
      },
    );

    it("sends no unload of its own when the unload in progress fails as its time ends", async () => {
      const router = await startRouter();
      const cfg = publish(router.baseUrl, { pluggedIn: MINUTE });
      const model = { provider: "llamacpp", id: "qwen", baseUrl: router.baseUrl };
      const route = expectDefined(resolvePublishedLocalAiRoute(cfg, model), "the model's route");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const failed = createDeferredCore<boolean>();
      const stopped = unloadLocalAiModelsAtStop([
        {
          model,
          route,
          authorization: TURN.authorization,
          unloading: failed.promise,
          router: Promise.resolve(true),
        },
      ]);

      failed.resolve(false);
      vi.advanceTimersByTime(3 * SECOND);
      await stopped;

      expect(router.requests).toEqual([]);
      expect(logs.debug).toHaveBeenCalledWith(
        "Unloading local model llamacpp/qwen at stop skipped: no time was left",
      );
    });

    it("does not hold up the stop when the router never answers", async () => {
      const router = await startRouter();
      router.answer.silent = true;
      publish(router.baseUrl, { pluggedIn: MINUTE });
      (await request(router.model)).release();
      (await request(routerModel(router.baseUrl, "big"))).release();

      const started = performance.now();
      await stopGateway();

      expect(performance.now() - started).toBeLessThan(4.5 * SECOND);
      expect(router.requests).toHaveLength(2);
      expect(logs.debug.mock.calls.flat()).toEqual(
        expect.arrayContaining([
          "Unloading local model llamacpp/big at stop failed: request timed out",
          "Unloading local model llamacpp/qwen at stop failed: request timed out",
        ]),
      );
    });

    it.each(
      [
        { name: "changes only the unload time", fields: () => ({}), unloads: [UNLOAD] },
        {
          name: "sends no key (auth none)",
          fields: () => ({ auth: "none" as const }),
          unloads: [KEYLESS],
        },
        {
          name: "moves the model to another router",
          fields: (other: string) => ({ baseUrl: other }),
          unloads: [],
        },
      ].flatMap((form) => [
        { ...form, drained: false },
        { ...form, drained: true },
      ]),
    )(
      "follows the last config published before the Gateway's cleanup when it $name (refresh drained: $drained)",
      async ({ fields, unloads, drained }) => {
        const router = await startRouter();
        const other = await startRouter();
        publish(router.baseUrl, { pluggedIn: MINUTE });
        (await request(router.model)).release();

        publish(router.baseUrl, { pluggedIn: 2 * MINUTE }, fields(other.baseUrl));
        clearRuntimeConfigSnapshot();
        if (drained) {
          await waitRealMs(0);
        }
        await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

        expect([router.requests, other.requests]).toEqual([unloads, []]);
      },
    );

    it("leaves the models loaded when a one-shot command ends", async () => {
      const router = await startRouter();
      await usedThenIdle(router);

      await stopActiveManagedProviderLocalServices();

      await expectNoRequestAfter(router, 10 * MINUTE);
      expect(router.requests).toEqual([]);
    });
  });

  it("gets no request, lease, hold or countdown for a llama.cpp server at a host name", async () => {
    const baseUrl = "http://localhost:8080/v1";
    publish(baseUrl, { pluggedIn: MINUTE });
    useIdleClock();
    const model = routerModel(baseUrl);

    await expect(ensureModelProviderLocalService(model)).resolves.toBeUndefined();
    expect(prepareModelProviderLocalServiceHold(model)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10 * MINUTE);
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

    expect(sent).toEqual([]);
  });
});
