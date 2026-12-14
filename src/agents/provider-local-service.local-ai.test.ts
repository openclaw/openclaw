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
import { withModelTransportContext } from "../llm/model-transport-context.js";
import { createProviderRateLimitRequest } from "../llm/provider-rate-limit.js";
import type { Model } from "../llm/types.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { createDeferredCore } from "../shared/deferred.js";
import { applyConfiguredProviderOverrides } from "./embedded-agent-runner/model.configured-overrides.js";
import { holdEmbeddedAttemptLocalModel } from "./embedded-agent-runner/run/attempt-local-model-hold.js";
import {
  prepareLocalAiRouterCall,
  resolveLocalAiModel,
  resolvePublishedLocalAiRoute,
  unloadLocalAiModelsAtStop,
} from "./llama-cpp-router.js";
import {
  ensureModelProviderLocalService,
  leaseHealthyLocalAiModel,
  prepareModelProviderLocalServiceHold,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import { attachModelProviderRequestTransport } from "./provider-request-config.js";
import {
  hasManagedProviderLocalServices,
  stopActiveManagedProviderLocalServices,
} from "./provider-runtime-lifecycle.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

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
      name: " when the provider only allows private networks",
      cfg: appConfig(baseUrl, { request: { allowPrivateNetwork: true } }),
    },
    // Turns name the model by the selected id, whatever way its row is written.
    {
      name: " whose row carries the provider's prefix",
      cfg: appConfig(baseUrl, { models: [modelRow("llamacpp/qwen")] }),
    },
    { name: " whose row has spaces", cfg: appConfig(baseUrl, { models: [modelRow(" qwen ")] }) },
    // A turn treats auth "none" as the no-auth marker: so do the router calls.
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
    {
      name: "a model row with another adapter",
      cfg: appConfig(baseUrl, { models: [modelRow("qwen", { api: "openai-responses" })] }),
    },
    {
      name: "a provider with another adapter whose model row has this one",
      cfg: appConfig(baseUrl, {
        api: "openai-responses",
        models: [modelRow("qwen", { api: "openai-completions" })],
      }),
    },
    { name: "a host name", cfg: appConfig("http://localhost:8080/v1") },
    { name: "an https address", cfg: appConfig("https://127.0.0.1:8080/v1") },
    { name: "another computer", cfg: appConfig("http://192.168.1.50:8080/v1") },
    {
      name: "a model row on another computer",
      cfg: appConfig(baseUrl, {
        models: [modelRow("qwen", { baseUrl: "http://192.168.1.50:8080/v1" })],
      }),
    },
    {
      name: "a provider on another computer whose model row is on this one",
      cfg: appConfig("https://models.example.com/v1", {
        models: [modelRow("qwen", { baseUrl })],
      }),
    },
    { name: "a model the provider does not list", cfg: appConfig(baseUrl), model: "other" },
    // The router calls send the provider's key and nothing else.
    { name: "a provider with an auth mode", cfg: appConfig(baseUrl, { auth: "token" }) },
    {
      name: "a provider that sends headers",
      cfg: appConfig(baseUrl, { headers: { "X-Route": "fixture" } }),
    },
    {
      name: "a model row that sends headers",
      cfg: appConfig(baseUrl, {
        models: [modelRow("qwen", { headers: { "X-Route": "fixture" } })],
      }),
    },
    {
      name: "a provider whose requests go through a proxy",
      cfg: appConfig(baseUrl, {
        request: { proxy: { mode: "explicit-proxy", url: "http://proxy.example.test:8800" } },
      }),
    },
    {
      name: "a provider whose requests carry a header credential",
      cfg: appConfig(baseUrl, {
        request: { auth: { mode: "header", headerName: "X-Route", value: "fixture" } },
      }),
    },
    {
      name: "a provider that trusts no private network",
      cfg: appConfig(baseUrl, { request: { allowPrivateNetwork: false } }),
    },
  ])("does not recognize $name", ({ cfg, provider = "llamacpp", model = "qwen" }) => {
    expect(resolveLocalAiModel(cfg, provider, model)).toBeUndefined();
  });

  // A turn's transport sends its request through an environment proxy unless NO_PROXY names the
  // address: the router calls follow the same route decision.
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
  // A router call's first credential lookup imports the turns' code and opens the auth store: on
  // a busy machine that alone can outlast the waits for a request below. Nothing is sent here.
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
    const checks: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        const list = req.method === "GET" && req.url === "/models" ? models() : undefined;
        if (list !== undefined) {
          res.on("finish", () => checks.push(req.headers.authorization ?? "no key"));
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
    return { answer, requests, checks, server, baseUrl, model: routerModel(baseUrl) };
  }

  function routerModels() {
    return {
      object: "list",
      data: ["qwen", "big"].map((id) => ({ id, object: "model", status: { value: "loaded" } })),
    };
  }

  function withUnloadTime(cfg: OpenClawConfig, unloadAfterMs: UnloadAfterMs): OpenClawConfig {
    return { ...cfg, models: { ...cfg.models, localModels: { unloadAfterMs } } };
  }

  function publish(
    baseUrl: string,
    unloadAfterMs: UnloadAfterMs,
    fields?: Partial<ModelProviderConfig>,
  ): OpenClawConfig {
    const cfg = withUnloadTime(appConfig(baseUrl, fields), unloadAfterMs);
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

  /** Ends the use: the unload time passes, or the Gateway stops (its close clears the config first). */
  async function unloadAt(end: (typeof ENDS)[number]) {
    if (end === "stop") {
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    } else {
      vi.advanceTimersByTime(MINUTE);
    }
  }

  /**
   * An HTTP proxy in the environment that counts the connections it gets and answers none; with
   * `managed`, as an active managed proxy with proxy.loopbackMode "proxy" sets it.
   */
  async function startProxy({ managed = false, noProxy = "" } = {}) {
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
    if (managed) {
      vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
      vi.stubEnv("OPENCLAW_PROXY_LOOPBACK_MODE", "proxy");
    }
    for (const name of ["http_proxy", "HTTP_PROXY"]) {
      vi.stubEnv(name, url);
    }
    for (const name of ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
      vi.stubEnv(name, "");
    }
    for (const name of ["no_proxy", "NO_PROXY"]) {
      vi.stubEnv(name, noProxy);
    }
    return { url, connections: () => connections };
  }

  const SENT = { timeout: 5_000 };

  async function expectNoRequestAfter(router: { requests: string[] }, ms: number) {
    const before = [...router.requests];
    vi.advanceTimersByTime(ms);
    await waitRealMs(75);
    expect(router.requests).toEqual(before);
  }

  async function expectUnloadAfter(router: { requests: string[] }, ms: number, model = "qwen") {
    const before = [...router.requests];
    vi.advanceTimersByTime(ms);
    await expect
      .poll(() => router.requests, SENT)
      .toEqual([...before, `POST /models/unload {"model":"${model}"} Bearer router-key`]);
  }

  it("unloads a model the unload time after its last request ends, with that request's key", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();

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
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const first = await request(router.model);
    useIdleClock();
    first.release();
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

  // As its turns: a provider with no key, or with the no-auth marker, sends no Authorization.
  // The forms a turn treats as no credential: its requests send no Authorization, and the model
  // gets the same countdown and unloads as with a key.
  it.each(
    [
      { name: "has none", fields: { apiKey: undefined } },
      { name: "has the no-auth marker", fields: { apiKey: "custom-local" } },
      { name: "sends none (auth none)", fields: { auth: "none" } },
      { name: "sends none (auth none) despite its key", fields: { auth: "none", apiKey: "k" } },
    ].flatMap((form) => ENDS.map((end) => ({ ...form, end }))),
  )("sends no key at the $end when the provider $name", async ({ fields, end }) => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE }, fields as Partial<ModelProviderConfig>);
    useIdleClock();
    (await request(router.model, {})).release();

    await unloadAt(end);

    await expect
      .poll(() => router.requests, SENT)
      .toEqual(['POST /models/unload {"model":"qwen"} no key']);
  });

  it.each(
    ["custom-local", "ollama-local"].flatMap((apiKey) =>
      (["live stop", "stop after cleanup", "idle unload"] as const).map((exit) => ({
        apiKey,
        exit,
      })),
    ),
  )(
    "sends no key a request carried at the $exit when the provider's key is the $apiKey marker",
    async ({ apiKey, exit }) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE }, { apiKey });
      useIdleClock();
      (await request(router.model)).release();

      if (exit === "idle unload") {
        vi.advanceTimersByTime(MINUTE);
      } else {
        if (exit === "stop after cleanup") {
          clearRuntimeConfigSnapshot();
        }
        await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
      }

      await expect
        .poll(() => router.requests, SENT)
        .toEqual(['POST /models/unload {"model":"qwen"} no key']);
    },
  );

  it.each(["custom-local", "ollama-local"])(
    "sends no key when it tries a failed unload again after the provider's key became the %s marker",
    async (apiKey) => {
      const router = await startRouter();
      router.answer.status = 503;
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      lease.release();
      await expectUnloadAfter(router, MINUTE);
      await expect.poll(() => logs.warn.mock.calls, SENT).toHaveLength(1);

      router.answer.status = 200;
      publish(router.baseUrl, { pluggedIn: MINUTE }, { apiKey });
      vi.advanceTimersByTime(MINUTE);

      await expect
        .poll(() => router.requests, SENT)
        .toEqual([UNLOAD, 'POST /models/unload {"model":"qwen"} no key']);
    },
  );

  it.each([
    { name: "carries the provider's prefix", id: "llamacpp/qwen" },
    { name: "has spaces", id: " qwen " },
  ])("unloads the model by the id its turns send when its row $name", async ({ id }) => {
    const router = await startRouter();
    const cfg = publish(router.baseUrl, { pluggedIn: MINUTE }, { models: [modelRow(id)] });
    const turnModel = applyConfiguredProviderOverrides({
      cfg,
      provider: "llamacpp",
      modelId: "qwen",
      manifestAlias: { provider: "llamacpp" },
    }) as Model;
    expect(turnModel.id).toBe("qwen");
    const lease = await request(turnModel);
    useIdleClock();
    lease.release();

    await expectUnloadAfter(router, MINUTE);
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

  it("never unloads when the unload time is Never", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: 0 });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();

    await expectNoRequestAfter(router, 24 * 60 * MINUTE);
  });

  it.each([
    ["ac", 5 * MINUTE],
    ["battery", MINUTE],
  ] as const)("unloads after the unload time for %s", async (source, unloadAfterMs) => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: 5 * MINUTE, onBattery: MINUTE });
    power.source = source;
    const lease = await request(router.model);
    useIdleClock();
    lease.release();

    await expectNoRequestAfter(router, unloadAfterMs - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("applies a saved unload time from the same release", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: 10 * MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
    await expectNoRequestAfter(router, 10 * SECOND);

    // Due before the idle timer's next check, a minute after the release.
    publish(router.baseUrl, { pluggedIn: 30 * SECOND });
    await expectNoRequestAfter(router, 20 * SECOND - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("counts time asleep toward the unload time", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: 5 * MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
    vi.setSystemTime(Date.now() + 60 * MINUTE);

    await expectUnloadAfter(router, MINUTE);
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

  // A Local AI model has no time of its own: whichever use's owner the last reply's end takes,
  // the unload time is the setting saved by then.
  it.each([1, 2])(
    "unloads one minute after the last of %i replies that began with Never ends, a minute saved during them",
    async (replies) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: 0 });
      const endReplies = Array.from({ length: replies }, () =>
        prepareModelProviderLocalServiceHold(router.model)?.(),
      );
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      lease.release();

      for (const endReply of endReplies) {
        await expectNoRequestAfter(router, 10 * MINUTE);
        endReply?.();
      }
      await expectNoRequestAfter(router, MINUTE - SECOND);
      await expectUnloadAfter(router, SECOND);
    },
  );

  it("stays loaded after a reply that began with one minute ends, Never saved during it", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const endReply = prepareModelProviderLocalServiceHold(router.model)?.();
    publish(router.baseUrl, { pluggedIn: 0 });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();

    endReply?.();
    await expectNoRequestAfter(router, 24 * 60 * MINUTE);
  });

  it("restarts the unload time when a chat shows the model again", async () => {
    const router = await startRouter();
    const cfg = publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
    await expectNoRequestAfter(router, 40 * SECOND);

    const model = { provider: "llamacpp", id: "qwen", baseUrl: router.baseUrl };
    const shown = await leaseHealthyLocalAiModel(model, () =>
      prepareLocalAiRouterCall(cfg, model, undefined),
    );
    expect(router.requests).toEqual(["GET /health  no key"]);
    expectDefined("lease" in shown ? shown.lease : undefined, "the chat's lease").release();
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
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
    publish(router.baseUrl, { pluggedIn: MINUTE }, { models: [modelRow("big")] });

    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(logs.info).not.toHaveBeenCalled();
  });

  it("unloads nothing when the app moves the model to another router", async () => {
    const first = await startRouter();
    const moved = await startRouter();
    publish(first.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(first.model);
    useIdleClock();
    lease.release();
    publish(moved.baseUrl, { pluggedIn: MINUTE });

    vi.advanceTimersByTime(10 * MINUTE);
    await waitRealMs(75);
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    expect([first.requests, moved.requests]).toEqual([[], []]);
  });

  it("counts down the model on the router the app moved it to while a request on the old one runs", async () => {
    const first = await startRouter();
    const moved = await startRouter();
    publish(first.baseUrl, { pluggedIn: MINUTE });
    const old = await request(first.model);
    publish(moved.baseUrl, { pluggedIn: MINUTE });
    await waitRealMs(75);
    const current = await request(moved.model);
    useIdleClock();
    current.release();

    // The old router's request does not hold the new router's model.
    await expectNoRequestAfter(moved, MINUTE - SECOND);
    await expectUnloadAfter(moved, SECOND);
    old.release();
    await expectNoRequestAfter(moved, 10 * MINUTE);
    expect(first.requests).toEqual([]);
  });

  it("takes no lease or hold for a request still on the router the app left", async () => {
    const first = await startRouter();
    const moved = await startRouter();
    publish(moved.baseUrl, { pluggedIn: MINUTE });

    await expect(ensureModelProviderLocalService(first.model)).resolves.toBeUndefined();
    expect(prepareModelProviderLocalServiceHold(first.model)).toBeUndefined();
  });

  it("stops following the power source once the app's last idle model is gone", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: 0, onBattery: 5 * MINUTE });
    const lease = await request(router.model);
    lease.release();
    expect(power.watchers).toBe(1);

    setRuntimeConfigSnapshot({
      models: { localModels: { unloadAfterMs: { pluggedIn: 0, onBattery: 5 * MINUTE } } },
    });

    await expect.poll(() => power.watchers).toBe(0);
    expect(router.requests).toEqual([]);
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

  it("takes no lease for a request cancelled before it starts", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    useIdleClock();
    const send = buildGuardedModelFetch(router.model, 2_000, { sanitizeSse: false });

    await expect(
      send(`${router.baseUrl}/chat/completions`, {
        method: "POST",
        body: "{}",
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();

    await expectNoRequestAfter(router, 10 * MINUTE);
    await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    expect(router.requests).toEqual([]);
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
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      lease.release();

      await expectUnloadAfter(router, MINUTE);
      await expect.poll(() => logs[level].mock.calls).toEqual([[line]]);
      expect(logs[level === "warn" ? "debug" : "warn"]).not.toHaveBeenCalled();
    },
  );

  it("records an unload that cannot reach the router", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    router.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      router.server.close(() => resolve());
    });
    useIdleClock();
    lease.release();

    vi.advanceTimersByTime(MINUTE);
    await expect
      .poll(() => logs.warn.mock.calls.flat(), SENT)
      .toEqual([expect.stringMatching(/^Unloading idle local model llamacpp\/qwen failed: /u)]);
  });

  it("stops waiting for an unload the router never answers after 30 seconds", async () => {
    const router = await startRouter();
    router.answer.silent = true;
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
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
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    lease.release();
    await expectUnloadAfter(router, MINUTE);
    const failed = "Unloading idle local model llamacpp/qwen failed: HTTP 503";
    await expect.poll(() => logs.warn.mock.calls).toEqual([[failed]]);

    // The next check, a minute later; later tries log only at debug level.
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
    await expect.poll(() => logs.debug.mock.calls.flat()).toContain(failed);
    router.answer.status = 200;
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);

    // Unloaded: nothing more.
    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(router.requests).toHaveLength(3);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.info).toHaveBeenCalledTimes(1);
    expect(logs.debug.mock.calls.flat()).toEqual([
      expect.stringMatching(/^Unloading idle local model llamacpp\/qwen again after 12\d{4} ms$/u),
      failed,
      expect.stringMatching(/^Unloading idle local model llamacpp\/qwen again after 18\d{4} ms$/u),
    ]);
  });

  it("stops trying a failed unload once the model is used again", async () => {
    const router = await startRouter();
    router.answer.status = 503;
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const first = await request(router.model);
    useIdleClock();
    first.release();
    await expectUnloadAfter(router, MINUTE);
    await expect.poll(() => logs.warn.mock.calls).toHaveLength(1);

    const second = await request(router.model);
    await expectNoRequestAfter(router, 10 * MINUTE);
    second.release();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
    // A new idle time: its first failure is a warning again.
    await expect.poll(() => logs.warn.mock.calls).toHaveLength(2);
  });

  it("lets a request load the model again only after an unload in progress ends", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const first = await request(router.model);
    useIdleClock();
    const unloaded = createDeferredCore();
    router.answer.held = unloaded.promise;
    first.release();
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

    // Its own unload time starts when it ends.
    expect(second).toBeDefined();
    second?.dispatched?.();
    second?.release();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  it("sends one unload when the unload time changes while it runs", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const lease = await request(router.model);
    useIdleClock();
    const unloaded = createDeferredCore();
    router.answer.held = unloaded.promise;
    lease.release();
    await expectUnloadAfter(router, MINUTE);

    // A shorter unload time before the router answers, within the unload's own 30 s limit: the
    // unload in progress stays the only one.
    publish(router.baseUrl, { pluggedIn: 30 * SECOND });
    await expectNoRequestAfter(router, 20 * SECOND);
    router.answer.held = undefined;
    unloaded.resolve(undefined);
    // The router has unloaded it: the Gateway holds no model, and nothing counts down any more.
    await expect.poll(() => hasManagedProviderLocalServices()).toBe(false);
    await expectNoRequestAfter(router, 10 * MINUTE);
    expect(router.requests).toEqual([UNLOAD]);
  });

  it("lets a request load the model again only after an unload in progress ends, also after the app published the model anew", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const first = await request(router.model);
    useIdleClock();
    const answered = createDeferredCore();
    router.answer.held = answered.promise;
    router.answer.status = 400;
    first.release();
    await expectUnloadAfter(router, MINUTE);

    // Before the router answers, the app drops the model and publishes it again: that retires the
    // countdown, not the unload the router is running.
    publish(router.baseUrl, { pluggedIn: MINUTE }, { models: [modelRow("big")] });
    await waitRealMs(75);
    publish(router.baseUrl, { pluggedIn: MINUTE });
    let leased = false;
    const next = ensureModelProviderLocalService(router.model, TURN).then((lease) => {
      leased = true;
      return lease;
    });
    await waitRealMs(75);
    expect(leased).toBe(false);
    router.answer.held = undefined;
    router.answer.status = 200;
    answered.resolve(undefined);
    const second = await next;

    // That use counts down on its own, whatever the old unload's answer.
    expect(second).toBeDefined();
    second?.dispatched?.();
    second?.release();
    await expectNoRequestAfter(router, MINUTE - SECOND);
    await expectUnloadAfter(router, SECOND);
  });

  // The unloads send the credential the model's last request sent: a run's hold sends nothing and
  // records nothing, whichever agent's run took it.
  it.each(
    ENDS.flatMap((end) => [
      { end, name: "another agent's run ends meanwhile", holdAgain: false },
      { end, name: "another run takes its hold again after an approval wait", holdAgain: true },
    ]),
  )(
    "sends the key of the model's last request at the $end, not of a run that took its hold since: $name",
    async ({ end, holdAgain }) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      useIdleClock();
      const endA = holdEmbeddedAttemptLocalModel({ model: router.model, runId: "a" });
      (await request(router.model, { authorization: "Bearer a-key" })).release();
      const endB = holdEmbeddedAttemptLocalModel({ model: router.model, runId: "b" });
      (await request(router.model, { authorization: "Bearer b-key" })).release();
      endB();
      (await request(router.model, { authorization: "Bearer a-key" })).release();
      if (holdAgain) {
        holdEmbeddedAttemptLocalModel({ model: router.model, runId: "b" })();
      }
      endA();

      await unloadAt(end);

      await expect
        .poll(() => router.requests, SENT)
        .toEqual(['POST /models/unload {"model":"qwen"} Bearer a-key']);
    },
  );

  // The profile the provider's key names now holds another key: the later request sent it.
  it.each(ENDS)(
    "sends the newest key a request sent at the %s after the profile behind the provider's key changed",
    async (end) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE }, { apiKey: "router-profile" });
      useIdleClock();
      (await request(router.model, { authorization: "Bearer old-key" })).release();
      (await request(router.model, { authorization: "Bearer new-key" })).release();

      await unloadAt(end);

      await expect
        .poll(() => router.requests, SENT)
        .toEqual(['POST /models/unload {"model":"qwen"} Bearer new-key']);
    },
  );

  // A publication is no request: the router has not seen the new key from this Gateway.
  it.each(ENDS)(
    "sends the key of the model's last request at the %s, not one the app published after it",
    async (end) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      useIdleClock();
      (await request(router.model)).release();
      publish(router.baseUrl, { pluggedIn: MINUTE }, { apiKey: "new-router-key" });
      await waitRealMs(75);

      await unloadAt(end);

      await expect.poll(() => router.requests, SENT).toEqual([UNLOAD]);
    },
  );

  // A turn under auth "none" sends no key, whatever key the provider still names: no unload after
  // such a publication sends one either, also the retry of an unload that failed before it.
  it.each<{
    end: "idle unload" | "retry" | "stop";
    name: string;
    fields: Partial<ModelProviderConfig>;
  }>(
    (["idle unload", "retry", "stop"] as const).flatMap((end) => [
      { end, name: "auth none", fields: { auth: "none", apiKey: undefined } },
      { end, name: "auth none despite its key", fields: { auth: "none" } },
    ]),
  )(
    "sends no key at the $end once the provider is published with $name after the last request",
    async ({ end, fields }) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      useIdleClock();
      router.answer.status = end === "retry" ? 503 : 200;
      (await request(router.model)).release();
      if (end === "retry") {
        await expectUnloadAfter(router, MINUTE);
        router.answer.status = 200;
      }
      publish(router.baseUrl, { pluggedIn: MINUTE }, fields);
      await waitRealMs(75);

      await unloadAt(end === "retry" ? "idle unload" : end);

      const keyless = 'POST /models/unload {"model":"qwen"} no key';
      await expect
        .poll(() => router.requests, SENT)
        .toEqual(end === "retry" ? [UNLOAD, keyless] : [keyless]);
    },
  );

  // A turn's request carries a secret as a sealed placeholder, opened only as it leaves.
  it.each(ENDS)(
    "sends the key behind the sealed credential of the model's last request at the %s",
    async (end) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      useIdleClock();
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

  // The turn's transport decides the route of its request: through an environment proxy unless
  // NO_PROXY names the address. Only a model its request reached directly is the app's.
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

  // A Send is a use of the model only once its transport sends it: one cancelled or refused
  // before it leaves leaves the model to the app. Its own transport's settings can differ from the
  // published ones the lease read; an explicit proxy refuses a plain-HTTP address outright.
  it.each(
    ENDS.flatMap((end) => [
      { end, name: "cancelled at the send gate", way: "gate" },
      { end, name: "refused by its credential owner as it leaves", way: "credential" },
      { end, name: "refused by its own transport's network policy", way: "policy" },
      { end, name: "refused by its own transport's explicit proxy", way: "proxy" },
    ]),
  )(
    "gives the Gateway no use of the model at the $end for a Send that never reaches the router directly: $name",
    async ({ end, way }) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const proxy = await startProxy({ noProxy: "127.0.0.1" });
      useIdleClock();
      const key = `gate-${way}-${end === "stop" ? "stop" : "idle"}`;
      const model =
        way === "credential"
          ? attachProviderAuthAuthority(router.model, () => {
              if (hasManagedProviderLocalServices()) {
                throw new Error("the credential changed");
              }
            })
          : way === "policy"
            ? attachModelProviderRequestTransport(router.model, { allowPrivateNetwork: false })
            : way === "proxy"
              ? attachModelProviderRequestTransport(router.model, {
                  proxy: { mode: "explicit-proxy", url: proxy.url },
                })
              : router.model;
      const controller = new AbortController();
      const send = () =>
        buildGuardedModelFetch(model, undefined, { sanitizeSse: false })(
          `${router.baseUrl}/chat/completions`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${key}` },
            body: "{}",
            signal: controller.signal,
          },
        );
      if (way === "gate") {
        createProviderRateLimitRequest(router.model, { apiKey: key }).observe?.(
          makeAgentAssistantMessage({
            content: [],
            stopReason: "error",
            errorMessage: "Rate limit reached in organization on tokens per minute (TPM).",
            retryAfterMs: 90_000,
          }),
        );
      }
      const cancelAtGate = () => {
        controller.abort(new Error("the Send was cancelled"));
        return () => {};
      };

      await expect(
        withModelTransportContext(
          { requestId: key, maxRetryDelayMs: 120_000, onRateLimitWait: cancelAtGate },
          send,
        ),
      ).rejects.toThrow();
      await unloadAt(end);

      await expectNoRequestAfter(router, 10 * MINUTE);
      expect(router.requests).toEqual([]);
      expect(proxy.connections()).toBe(0);
    },
  );

  // Each router call is checked as it leaves: a publication or a proxy since it was prepared
  // drops it, and the old router gets nothing.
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

  it("takes no lease or hold for a model of another provider", async () => {
    const router = await startRouter();
    publish(router.baseUrl, { pluggedIn: MINUTE });
    const hosted = routerModel(router.baseUrl, "qwen", "openai");

    await expect(ensureModelProviderLocalService(hosted)).resolves.toBeUndefined();
    expect(prepareModelProviderLocalServiceHold(hosted)).toBeUndefined();
  });

  describe("when the Gateway stops", () => {
    /** As a Gateway stops: its close clears the published config before the provider cleanup. */
    async function stopGateway() {
      clearRuntimeConfigSnapshot();
      await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
    }

    it("unloads a model it used, once, with its last request's key, and counts down no more", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      lease.release();

      await stopGateway();

      expect(router.requests).toEqual([UNLOAD]);
      expect(logs.info).toHaveBeenCalledWith(
        "Unloading local model llamacpp/qwen: the Gateway is stopping",
      );
      await expectNoRequestAfter(router, 10 * MINUTE);
    });

    it("unloads a model a request or load still holds", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);

      await stopGateway();

      expect(router.requests).toEqual([UNLOAD]);
      useIdleClock();
      lease.release();
      await expectNoRequestAfter(router, 10 * MINUTE);
    });

    // Started after the model's last request: the stop checks the route when it sends.
    it.each([
      { name: "a managed proxy that carries loopback requests off this computer", managed: true },
      { name: "an environment proxy", managed: false },
    ])("sends nothing at a stop through $name", async ({ managed }) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      (await request(router.model)).release();
      const proxy = await startProxy({ managed });

      await stopGateway();

      expect(proxy.connections()).toBe(0);
      expect(router.requests).toEqual([]);
    });

    // At most one unload of a model is outstanding: the stop waits for the unload in progress.
    it("sends no second unload while an idle unload is in progress", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      const unloaded = createDeferredCore();
      router.answer.held = unloaded.promise;
      lease.release();
      await expectUnloadAfter(router, MINUTE);

      const stopped = stopGateway();
      await waitRealMs(200);
      expect(router.requests).toEqual([UNLOAD]);
      unloaded.resolve(undefined);
      await stopped;

      expect(router.requests).toEqual([UNLOAD]);
    });

    it("sends its own unload once the unload in progress failed, while time remains", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      const failed = createDeferredCore();
      router.answer.status = 503;
      router.answer.held = failed.promise;
      lease.release();
      await expectUnloadAfter(router, MINUTE);

      const stopped = stopGateway();
      await waitRealMs(200);
      expect(router.requests).toEqual([UNLOAD]);
      router.answer.status = 200;
      router.answer.held = undefined;
      failed.resolve(undefined);
      await stopped;

      expect(router.requests).toEqual([UNLOAD, UNLOAD]);
    });

    it("does not hold up the stop for an idle unload the router never answers", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      router.answer.silent = true;
      lease.release();
      await expectUnloadAfter(router, MINUTE);

      const started = performance.now();
      await stopGateway();

      // Within the stop's 3 s limit, and still the model's only unload.
      expect(performance.now() - started).toBeLessThan(4.5 * SECOND);
      expect(router.requests).toEqual([UNLOAD]);
    });

    // An unload in progress that fails as the stop's 3 s end leaves no time for another one: the
    // stop never sends an unload without a time limit.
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

    it("sends nothing for a model it never used", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });

      await stopGateway();

      expect(router.requests).toEqual([]);
      expect(sent).toEqual([]);
    });

    it("sends nothing for a model its unload time already unloaded", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      lease.release();
      await expectUnloadAfter(router, MINUTE);
      // The Gateway holds no model any more once the router has answered.
      await expect.poll(() => hasManagedProviderLocalServices()).toBe(false);

      await stopGateway();

      expect(router.requests).toEqual([UNLOAD]);
    });

    it("sends nothing for a model the app moved to another router while a request held it", async () => {
      const first = await startRouter();
      const moved = await startRouter();
      publish(first.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(first.model);
      publish(moved.baseUrl, { pluggedIn: MINUTE });
      await waitRealMs(75);

      await stopGateway();

      expect([first.requests, moved.requests]).toEqual([[], []]);
      expect(logs.debug).toHaveBeenCalledWith(
        "Unloading local model llamacpp/qwen at stop skipped: the provider's settings changed",
      );
      lease.release();
    });

    it.each<{
      name: string;
      fields: (other: string) => Partial<ModelProviderConfig>;
      unloads: string[];
    }>([
      {
        name: "moves the model to another router",
        fields: (other) => ({ baseUrl: other }),
        unloads: [],
      },
      {
        name: "stops trusting private networks",
        fields: () => ({ request: { allowPrivateNetwork: false } }),
        unloads: [],
      },
      {
        name: "sends no key (auth none)",
        fields: () => ({ auth: "none" }),
        unloads: ['POST /models/unload {"model":"qwen"} no key'],
      },
    ])(
      "follows a config published right before the stop that $name",
      async ({ fields, unloads }) => {
        const router = await startRouter();
        const other = await startRouter();
        publish(router.baseUrl, { pluggedIn: MINUTE });
        (await request(router.model)).release();

        publish(router.baseUrl, { pluggedIn: MINUTE }, fields(other.baseUrl));
        await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

        expect([router.requests, other.requests]).toEqual([unloads, []]);
      },
    );

    it("sends no unload of its own after the unload in progress failed once the app withdrew the model", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      const failed = createDeferredCore();
      router.answer.status = 503;
      router.answer.held = failed.promise;
      lease.release();
      await expectUnloadAfter(router, MINUTE);

      const stopped = stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
      publish(router.baseUrl, { pluggedIn: MINUTE }, { remote: true });
      router.answer.status = 200;
      router.answer.held = undefined;
      failed.resolve(undefined);
      await stopped;

      expect(router.requests).toEqual([UNLOAD]);
    });

    it("sends its own unload after the unload in progress failed once the app changed only the unload time", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      const failed = createDeferredCore();
      router.answer.status = 503;
      router.answer.held = failed.promise;
      lease.release();
      await expectUnloadAfter(router, MINUTE);

      const stopped = stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });
      publish(router.baseUrl, { pluggedIn: 2 * MINUTE });
      router.answer.status = 200;
      router.answer.held = undefined;
      failed.resolve(undefined);
      await stopped;

      expect(router.requests).toEqual([UNLOAD, UNLOAD]);
    });

    it.each(
      [
        { name: "changes only the unload time", fields: () => ({}), unloads: [UNLOAD] },
        {
          name: "sends no key (auth none)",
          fields: () => ({ auth: "none" as const }),
          unloads: ['POST /models/unload {"model":"qwen"} no key'],
        },
        {
          name: "moves the model to another router",
          fields: (other: string) => ({ baseUrl: other }),
          unloads: [],
        },
        { name: "removes the model", fields: () => ({ models: [modelRow("big")] }), unloads: [] },
        { name: "marks the provider remote", fields: () => ({ remote: true }), unloads: [] },
        {
          name: "stops trusting private networks",
          fields: () => ({ request: { allowPrivateNetwork: false } }),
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

    it.each([
      { status: 500, lines: ["Unloading local model llamacpp/qwen at stop failed: HTTP 500"] },
      { status: 400, lines: [] },
    ])("records an unload the router answers with $status in one debug line", async (case_) => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      (await request(router.model)).release();
      router.answer.status = case_.status;

      await stopGateway();

      expect(logs.debug.mock.calls.flat()).toEqual(case_.lines);
      expect(logs.warn).not.toHaveBeenCalled();
    });

    it("does not hold up the stop when the router never answers", async () => {
      const router = await startRouter();
      router.answer.silent = true;
      publish(router.baseUrl, { pluggedIn: MINUTE });
      (await request(router.model)).release();
      (await request(routerModel(router.baseUrl, "big"))).release();

      const started = performance.now();
      await stopGateway();

      // Both unloads ran at once, each within the stop's 3 s limit.
      expect(performance.now() - started).toBeLessThan(4.5 * SECOND);
      expect(router.requests).toHaveLength(2);
      const lines = logs.debug.mock.calls.flat();
      expect(lines).toHaveLength(2);
      expect(lines).toEqual(
        expect.arrayContaining([
          "Unloading local model llamacpp/big at stop failed: request timed out",
          "Unloading local model llamacpp/qwen at stop failed: request timed out",
        ]),
      );
    });

    it("leaves the models loaded when a one-shot command ends", async () => {
      const router = await startRouter();
      publish(router.baseUrl, { pluggedIn: MINUTE });
      const lease = await request(router.model);
      useIdleClock();
      lease.release();

      await stopActiveManagedProviderLocalServices();

      await expectNoRequestAfter(router, 10 * MINUTE);
      expect(router.requests).toEqual([]);
    });
  });

  describe("a model that is not the app's", () => {
    it.each([
      {
        name: "Anthropic's",
        provider: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      },
      {
        name: "an OpenAI-compatible service's",
        provider: "cloud",
        api: "openai-completions",
        baseUrl: "https://models.example.com/v1",
      },
      {
        name: "a llama.cpp server's at a host name",
        provider: "llamacpp",
        api: "openai-completions",
        baseUrl: "http://localhost:8080/v1",
      },
      {
        name: "a llama.cpp server's on another computer",
        provider: "llamacpp",
        api: "openai-completions",
        baseUrl: "http://192.0.2.1:8080/v1",
      },
    ] as const)(
      "gets no request, lease, hold or countdown when $name model answers a Send or the Gateway stops",
      async ({ provider, api, baseUrl }) => {
        setRuntimeConfigSnapshot({
          models: {
            localModels: { unloadAfterMs: { pluggedIn: MINUTE } },
            providers: {
              [provider]: { baseUrl, api, apiKey: "billed-key", models: [modelRow("qwen")] },
            },
          },
        });
        useIdleClock();
        const model = { ...routerModel(baseUrl, "qwen", provider), api };

        // Send: the request's lease and the reply's hold.
        await expect(ensureModelProviderLocalService(model)).resolves.toBeUndefined();
        expect(prepareModelProviderLocalServiceHold(model)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(10 * MINUTE);
        await stopActiveManagedProviderLocalServices({ unloadLocalAiModels: true });

        expect(sent).toEqual([]);
      },
    );
  });
});
