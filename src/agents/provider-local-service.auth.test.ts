import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import * as runtimeFetch from "../infra/net/runtime-fetch.js";
import { openAICompatibleEmbeddingProviderAdapter } from "../plugins/openai-compatible-embedding-provider.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { getFreePort } from "../test-utils/ports.js";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
} from "./embedded-agent-runner/model.inline-provider.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import * as localServiceProcess from "./provider-local-service-process.js";
import {
  LOCAL_SERVICE_RECONCILE_FETCH,
  type LocalServiceReconcileFetch,
  type ProviderLocalServiceReconcileContext,
} from "./provider-local-service-reconcile.js";
import { configuredLocalService } from "./provider-local-service-target.js";
import {
  attachModelProviderLocalService,
  createConfiguredProviderLocalServiceAcquirer,
  ensureModelProviderLocalService,
  getManagedProviderLocalServiceDiagnosticsForTest,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import { hasManagedProviderLocalServices } from "./provider-runtime-lifecycle.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";
import {
  makeConfiguredModel,
  makeProviderModelFixture,
} from "./test-helpers/provider-model-fixture.js";

const retired = "fixture credential owner retired";
const currentPid = () => getManagedProviderLocalServiceDiagnosticsForTest()[0]?.pid;
const headers = (key: string) => ({ Authorization: `Bearer ${key}` });

async function createFixture() {
  const state = {
    current: true,
    started: false,
    unhealthy: false,
    revokeOn: "" as "" | "retry",
    probes: [] as string[],
    revokedProbes: 0,
    modelRequests: 0,
    onProbe: undefined as
      | ((request: IncomingMessage, response: ServerResponse) => boolean)
      | undefined,
  };
  const server = createServer((request, response) => {
    if (request.url === "/started") {
      state.started = true;
    } else if (request.url === "/v1/models" || request.url === "/healthy") {
      if (state.started && state.revokeOn === "retry") {
        state.current = false;
      }
      if (state.onProbe?.(request, response)) {
        return;
      }
      response.statusCode = state.started && !state.unhealthy ? 200 : 503;
    } else {
      state.modelRequests += 1;
    }
    response.end("ok");
  });
  const origin = await listenLoopback(server);
  const dispatch = runtimeFetch.fetchWithRuntimeDispatcher;
  vi.spyOn(runtimeFetch, "fetchWithRuntimeDispatcher").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${origin}/v1/models` || url === `${origin}/healthy`) {
      state.probes.push(new Headers(init?.headers).get("authorization") ?? "");
      if (!state.current) {
        state.revokedProbes += 1;
      }
    }
    return dispatch(input, init);
  });
  const serviceModel = attachModelProviderLocalService(
    makeProviderModelFixture({
      id: "fixture-model",
      provider: "local-auth-fixture",
      api: "openai-completions",
      baseUrl: `${origin}/v1`,
    }),
    {
      command: process.execPath,
      args: [
        "-e",
        `require("node:http").get(${JSON.stringify(`${origin}/started`)},r=>r.resume());setInterval(()=>{},1000);`,
      ],
      readyTimeoutMs: 5_000,
    },
  );
  const model = attachProviderAuthAuthority(serviceModel, () => {
    if (!state.current) {
      throw new Error(retired);
    }
  });
  return {
    state,
    model,
    acquire: (key?: string, target = model) =>
      ensureModelProviderLocalService(target, key ? headers(key) : undefined),
    close: () => closeHttpServer(server),
  };
}

describe("local service credential authority", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>;
  beforeEach(async () => {
    fixture = await createFixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await stopManagedProviderLocalServices();
    await fixture.close();
  });

  it.each(["initial", "start", "stop", "retry"] as const)(
    "makes no credential-bearing health requests after revocation during %s",
    async (phase) => {
      const { state, acquire } = fixture;
      let previousPid: number | undefined;
      if (phase === "stop") {
        const lease = await acquire();
        previousPid = currentPid();
        expect(previousPid).toBeDefined();
        lease?.release();
      }
      state.unhealthy = true;
      if (phase === "initial") {
        state.current = false;
      } else if (phase === "stop") {
        const stop = localServiceProcess.stopLocalServiceProcess;
        vi.spyOn(localServiceProcess, "stopLocalServiceProcess").mockImplementation(
          async (owned) => {
            await stop(owned);
            state.current = false;
          },
        );
      } else if (phase === "start") {
        const track = localServiceProcess.trackLocalServiceProcess;
        vi.spyOn(localServiceProcess, "trackLocalServiceProcess").mockImplementation((child) => {
          const owned = track(child);
          state.current = false;
          return owned;
        });
      } else {
        state.revokeOn = phase;
      }
      await expect(acquire("fixture-key")).rejects.toThrow(retired);
      expect(state).toMatchObject({ current: false, revokedProbes: 0 });
      if (phase === "initial") {
        expect(state.probes).toEqual([]);
      } else {
        expect(state.probes).toContain("Bearer fixture-key");
      }
      expect(hasManagedProviderLocalServices()).toBe(false);
      expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]);
      if (previousPid !== undefined) {
        expect(isPidAlive(previousPid)).toBe(false);
      }
    },
  );

  it("keeps another caller's healthy process and lease when a credential is revoked", async () => {
    const { state, model, acquire } = fixture;
    const firstLease = await acquire();
    const pid = currentPid();
    expect(pid).toBeDefined();
    const probes = state.probes.length;
    const revokedModel = attachProviderAuthAuthority(model, () => {
      throw new Error(retired);
    });
    await expect(acquire("retired-key", revokedModel)).rejects.toThrow(retired);
    expect(state.probes).toHaveLength(probes);
    expect(currentPid()).toBe(pid);
    expect(isPidAlive(pid!)).toBe(true);
    const secondLease = await acquire();
    expect(secondLease).toBeDefined();
    firstLease?.release();
    expect(isPidAlive(pid!)).toBe(true);
    secondLease?.release();
  });

  it("settles shared startup before admitting an independently healthy caller", async () => {
    const { state, model, acquire } = fixture;
    const readinessEntered = createDeferredCore();
    const readinessReleased = createDeferredCore();
    const secondProbe = createDeferredCore();
    let heldReadiness = false;
    state.onProbe = (request, response) => {
      if (request.headers.authorization === "Bearer independent-key") {
        response.end("ok");
        secondProbe.resolve();
        return true;
      }
      if (state.started && !heldReadiness) {
        heldReadiness = true;
        readinessEntered.resolve();
        void readinessReleased.promise.then(() => {
          response.statusCode = 503;
          response.end("still starting");
        });
        return true;
      }
      return false;
    };
    const first = acquire("startup-key");
    const firstRejected = expect(first).rejects.toThrow(retired);
    await readinessEntered.promise;
    const independent = attachProviderAuthAuthority(model, () => {});
    const second = acquire("independent-key", independent);
    const settled = Promise.allSettled([first, second]);
    await secondProbe.promise;
    state.current = false;
    readinessReleased.resolve();
    await firstRejected;
    const results = await settled;
    expect(results[1]?.status).toBe("rejected");
    expect(hasManagedProviderLocalServices()).toBe(false);
  });

  it.each([false, true])(
    "revalidates every health redirect while preserving a live credential (revoke=%s)",
    async (revoke) => {
      const { state, acquire } = fixture;
      const received: (string | undefined)[] = [];
      state.onProbe = (request, response) => {
        received.push(request.headers.authorization);
        if (request.url === "/v1/models") {
          state.current = !revoke;
          response.writeHead(302, { location: "/healthy" });
        }
        response.end("ok");
        return true;
      };
      const acquisition = acquire("redirect-key");
      if (revoke) {
        await expect(acquisition).rejects.toThrow(retired);
        expect(state.probes).toEqual(["Bearer redirect-key"]);
      } else {
        const lease = await acquisition;
        expect(lease).toBeDefined();
        expect(state.probes).toEqual(["Bearer redirect-key", "Bearer redirect-key"]);
        lease?.release();
      }
      expect(received).toEqual(state.probes);
      expect(state.revokedProbes).toBe(0);
    },
  );

  it("uses nested request headers for chat readiness without forwarding caller overrides", async () => {
    const { state, model } = fixture;
    const probes: IncomingMessage["headers"][] = [];
    const health = createServer((req, res) => {
      probes.push(req.headers);
      res.writeHead(req.headers["x-ready"] === "nested" ? 200 : 401).end();
    });
    const healthUrl = await listenLoopback(health);
    try {
      const provider = {
        api: "openai-completions" as const,
        baseUrl: model.baseUrl,
        headers: { "X-Ready": "old", "X-Tenant": "configured" },
        request: { headers: { "x-ready": " nested ", "X-Route": "original" } },
        models: [{ ...makeConfiguredModel(), headers: { "X-Model": "model-only" } }],
        localService: { command: process.execPath, args: ["--version"], healthUrl },
      };
      const [inline] = buildInlineProviderModels({ [model.provider]: provider });
      const target = completeInlineProviderModel(
        expectDefined(inline, "configured model"),
        provider,
      );
      const response = await buildGuardedModelFetch(target)(model.baseUrl + "/chat/completions", {
        method: "POST",
        headers: { ...headers("chat-key"), "x-route": "caller" },
        body: "{}",
      });
      expect(await response.text()).toBe("ok");
      expect(state.modelRequests).toBe(1);
      expect(probes).toHaveLength(1);
      expect(probes[0]).toMatchObject({ "x-ready": "nested", "x-tenant": "configured" });
      expect(probes[0]?.authorization).toBeUndefined();
      expect(probes[0]?.["x-route"]).toBeUndefined();
      expect(probes[0]?.["x-model"]).toBeUndefined();
    } finally {
      await closeHttpServer(health);
    }
  });

  it.each([
    { mode: "header", headerName: "X-Ready", value: " token ", prefix: "scope-" },
    { mode: "authorization-bearer", token: " token " },
  ] as const)("uses explicit request.auth ($mode) for separate chat readiness", async (auth) => {
    const { state, model } = fixture;
    const probes: IncomingMessage["headers"][] = [];
    const health = createServer((req, res) => {
      probes.push(req.headers);
      res.end();
    });
    const healthUrl = await listenLoopback(health);
    try {
      const provider = {
        api: "openai-completions" as const,
        baseUrl: model.baseUrl,
        headers: { Authorization: "old" },
        request: {
          auth,
          headers: { [auth.mode === "header" ? "x-ready" : "authorization"]: "stale" },
        },
        models: [makeConfiguredModel()],
        localService: { command: process.execPath, args: ["--version"], healthUrl },
      };
      const [inline] = buildInlineProviderModels({ [model.provider]: provider });
      const target = completeInlineProviderModel(
        expectDefined(inline, "configured model"),
        provider,
      );
      const chat = buildGuardedModelFetch(target);
      const send = async (extra: Record<string, string>) => {
        const response = await chat(model.baseUrl + "/chat/completions", {
          method: "POST",
          headers: extra,
          body: "{}",
        });
        expect(await response.text()).toBe("ok");
      };
      await send({});
      await send({ "X-Ready": "caller", Authorization: "Bearer caller" });
      expect(state.modelRequests).toBe(2);
      expect(probes).toHaveLength(2);
      expect(probes[0]?.["x-ready"]).toBe(auth.mode === "header" ? "scope-token" : undefined);
      expect(probes[0]?.authorization).toBe(
        auth.mode === "authorization-bearer" ? "Bearer token" : undefined,
      );
      expect(probes[1]?.["x-ready"]).toBeUndefined();
      expect(probes[1]?.authorization).toBeUndefined();
    } finally {
      await closeHttpServer(health);
    }
  });

  it.each(["secret in config", "secret in request", "both protected"])(
    "compares configured readiness credentials only at egress (%s)",
    async (direction) => {
      const { model } = fixture;
      const probes: IncomingMessage["headers"][] = [];
      const health = createServer((req, res) => {
        probes.push(req.headers);
        res.end();
      });
      const healthUrl = await listenLoopback(health);
      try {
        const protect = (value: string) =>
          mintSecretSentinel(value, { label: "readiness-fixture" });
        const configured =
          direction === "secret in request" ? "configured-value" : protect("configured-value");
        const sent =
          direction === "secret in config" ? "configured-value" : protect("configured-value");
        const provider = {
          api: "openai-completions" as const,
          baseUrl: model.baseUrl,
          headers: { "X-Ready": configured },
          request: { auth: { mode: "authorization-bearer" as const, token: configured } },
          models: [makeConfiguredModel()],
          localService: { command: process.execPath, args: ["--version"], healthUrl },
        };
        const [inline] = buildInlineProviderModels({ [model.provider]: provider });
        const target = completeInlineProviderModel(
          expectDefined(inline, "protected model"),
          provider,
        );
        for (const value of [sent, protect("different-value")]) {
          const request = {
            "X-Ready": value,
            ...headers(value),
            "X-Other": protect("never-forward"),
          };
          const lease = await ensureModelProviderLocalService(target, request);
          lease?.release();
          expect(request["X-Ready"]).toBe(value);
        }
        expect(probes).toHaveLength(2);
        expect(probes[0]).toMatchObject({
          "x-ready": "configured-value",
          authorization: "Bearer configured-value",
        });
        expect(probes[0]?.["x-other"]).toBeUndefined();
        expect(probes[1]?.["x-ready"]).toBeUndefined();
        expect(probes[1]?.authorization).toBeUndefined();
        expect(probes[1]?.["x-other"]).toBeUndefined();
      } finally {
        await closeHttpServer(health);
      }
    },
  );

  it.each(["legacy", "redirect", "revoked", "unhealthy", "explicit"])(
    "checks the API origin only for a denied implicit-key split readiness probe (%s)",
    async (mode) => {
      const { state, model } = fixture;
      const probes: IncomingMessage["headers"][] = [];
      const health = createServer((req, res) => {
        probes.push(req.headers);
        if (mode === "revoked") {
          state.current = false;
        }
        res.writeHead(mode === "unhealthy" ? 503 : 401).end();
      });
      const healthUrl = await listenLoopback(health);
      try {
        const provider = {
          headers: mode === "explicit" ? headers("legacy-key") : undefined,
          localService: {
            command: process.execPath,
            args: ["--version"],
            healthUrl,
            readyTimeoutMs: 1000,
          },
        };
        const target = attachModelProviderLocalService(model, configuredLocalService(provider));
        state.onProbe = (req, res) => {
          if (mode === "redirect") {
            res.writeHead(302, { location: healthUrl }).end();
          } else {
            res.writeHead(req.headers.authorization === "Bearer legacy-key" ? 200 : 401).end();
          }
          return true;
        };
        const pending = ensureModelProviderLocalService(
          target,
          headers(mintSecretSentinel("legacy-key", { label: "upgrade-fixture" })),
        );
        if (mode === "legacy") {
          const lease = await pending;
          expect(lease).toBeDefined();
          lease?.release();
        } else {
          await expect(pending).rejects.toThrow();
        }
        expect(probes.length).toBeGreaterThan(0);
        for (const probe of probes) {
          expect(probe.authorization).toBe(mode === "explicit" ? "Bearer legacy-key" : undefined);
        }
        if (mode === "redirect") {
          expect(probes).toHaveLength(1);
        }
        expect(state.probes).toEqual(
          mode === "legacy" || mode === "redirect" ? ["Bearer legacy-key"] : [],
        );
      } finally {
        await closeHttpServer(health);
      }
    },
  );

  it.each([
    { kind: "chat", denial: 401, result: 200 },
    { kind: "chat", denial: 403, result: 401 },
    { kind: "embeddings", denial: 403, result: 200 },
    { kind: "revoked", denial: 401, result: 200 },
  ])(
    "lets the pending $kind request decide access after a split $denial without a models endpoint ($result)",
    async ({ kind, denial, result }) => {
      const { state, model } = fixture;
      const checks: IncomingMessage["headers"][] = [];
      const requests: [string | undefined, string | undefined][] = [];
      const health = createServer((req, res) => {
        checks.push(req.headers);
        if (kind === "revoked") {
          state.current = false;
        }
        res.writeHead(req.headers.authorization === "Bearer legacy-key" ? 200 : denial).end();
      });
      const api = createServer((req, res) => {
        requests.push([req.method + " " + req.url, req.headers.authorization]);
        if (req.url === "/v1/models") {
          res.writeHead(404).end();
          return;
        }
        if (req.headers.authorization !== "Bearer legacy-key") {
          res.writeHead(403).end();
          return;
        }
        res
          .writeHead(result, { "Content-Type": "application/json" })
          .end(
            JSON.stringify(
              kind === "embeddings"
                ? { data: [{ index: 0, embedding: [0.6, 0.8] }] }
                : { status: result },
            ),
          );
      });
      const healthUrl = await listenLoopback(health);
      const baseUrl = (await listenLoopback(api)) + "/v1";
      const localService = { command: process.execPath, args: ["--version"], healthUrl };
      try {
        if (kind === "embeddings") {
          const config = {
            models: {
              providers: {
                [model.provider]: {
                  api: "openai-completions" as const,
                  apiKey: "legacy-key",
                  baseUrl,
                  localService,
                  models: [],
                },
              },
            },
          };
          const { provider } = await openAICompatibleEmbeddingProviderAdapter.create({
            config,
            provider: model.provider,
            model: "fixture-model",
            acquireLocalService: createConfiguredProviderLocalServiceAcquirer(() => config),
          });
          expect(await provider?.embed("note")).toEqual([0.6, 0.8]);
        } else {
          const target = attachProviderAuthAuthority(
            attachModelProviderLocalService({ ...model, baseUrl }, localService),
            () => {
              if (!state.current) {
                throw new Error(retired);
              }
            },
          );
          const pending = buildGuardedModelFetch(target)(baseUrl + "/chat/completions", {
            method: "POST",
            headers: headers("legacy-key"),
            body: "{}",
          });
          if (kind === "revoked") {
            await expect(pending).rejects.toThrow(retired);
          } else {
            const response = await pending;
            expect(response.status).toBe(result);
            expect(await response.json()).toEqual({ status: result });
          }
        }
        expect(checks).toHaveLength(1);
        expect(checks[0]?.authorization).toBeUndefined();
        expect(requests).toEqual(
          kind === "revoked"
            ? []
            : [
                ["GET /v1/models", "Bearer legacy-key"],
                [
                  kind === "embeddings" ? "POST /v1/embeddings" : "POST /v1/chat/completions",
                  "Bearer legacy-key",
                ],
              ],
        );
        expect(currentPid()).toBeUndefined();
      } finally {
        await Promise.all([closeHttpServer(api), closeHttpServer(health)]);
      }
    },
  );

  it.each(["chat", "embeddings"])(
    "starts a stopped API once and waits through loading after a separate denial for %s",
    async (kind) => {
      const { model } = fixture;
      const port = await getFreePort();
      const baseUrl = "http://127.0.0.1:" + port + "/v1";
      const probes: IncomingMessage["headers"][] = [];
      const health = createServer((req, res) => {
        probes.push(req.headers);
        res.writeHead(req.headers.authorization ? 503 : 401).end();
      });
      const healthUrl = await listenLoopback(health);
      const localService = {
        command: process.execPath,
        readyTimeoutMs: 6000,
        idleStopMs: 30000,
        healthUrl,
        args: [
          "-e",
          `
          const http=require("node:http");
          let checks=0, pending=0;
          http.createServer((req,res)=>{
            if(req.headers.authorization!=="Bearer cold-key"){res.writeHead(401).end();return;}
            if(req.url==="/v1/models"){res.writeHead(++checks===1?503:404).end();return;}
            if(checks<2){res.writeHead(503).end();return;}
            res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({
              pid:process.pid,count:++pending,data:[{index:0,embedding:[0.6,0.8]}]
            }));
          }).listen(${port},"127.0.0.1");
        `,
        ],
      };
      try {
        const target = attachModelProviderLocalService({ ...model, baseUrl }, localService);
        const chat = buildGuardedModelFetch(target);
        const config = {
          models: {
            providers: {
              [model.provider]: {
                baseUrl,
                localService,
                api: "openai-completions" as const,
                apiKey: "cold-key",
                models: [],
              },
            },
          },
        };
        const { provider } = await openAICompatibleEmbeddingProviderAdapter.create({
          config,
          provider: model.provider,
          model: "fixture-model",
          acquireLocalService: createConfiguredProviderLocalServiceAcquirer(() => config),
        });
        let owner: number | undefined;
        for (const count of [1, 2]) {
          if (kind === "embeddings" && count === 1) {
            expect(await provider?.embed("note")).toEqual([0.6, 0.8]);
          } else {
            const response = await chat(baseUrl + "/chat/completions", {
              method: "POST",
              headers: headers("cold-key"),
              body: "{}",
            });
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ pid: currentPid(), count });
          }
          if (count === 1) {
            owner = currentPid();
            expect(owner).toBeDefined();
          }
          expect(currentPid()).toBe(owner);
        }
        expect(probes.length).toBeGreaterThan(1);
        for (const probe of probes) {
          expect(probe.authorization).toBeUndefined();
        }
      } finally {
        await closeHttpServer(health);
      }
    },
  );

  it.each([
    { kind: "chat", status: 502 },
    { kind: "embeddings", status: 503 },
    { kind: "chat", status: 504 },
  ])("starts a backend behind a listening $status proxy for $kind", async ({ kind, status }) => {
    const { model } = fixture;
    let starts = 0;
    let loading = true;
    const checks: number[] = [];
    const requests: string[] = [];
    const healthHeaders: IncomingMessage["headers"][] = [];
    const health = createServer((req, res) => {
      if (req.url === "/started") {
        starts++;
        res.end();
        return;
      }
      healthHeaders.push(req.headers);
      res.writeHead(req.headers.authorization ? (starts ? 200 : 503) : 401).end();
    });
    const proxy = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer proxy-key") {
        res.writeHead(401).end();
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        const code = !starts ? status : loading ? 503 : 200;
        checks.push(code);
        if (starts) {
          loading = false;
        }
        res.writeHead(code).end();
        return;
      }
      requests.push(req.method + " " + req.url);
      if (!starts || loading) {
        res.writeHead(status).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.6, 0.8] }],
        }),
      );
    });
    const healthUrl = await listenLoopback(health);
    const baseUrl = (await listenLoopback(proxy)) + "/v1";
    const localService = {
      command: process.execPath,
      readyTimeoutMs: 5000,
      idleStopMs: 30000,
      healthUrl,
      args: [
        "-e",
        `require("node:http").get(${JSON.stringify(healthUrl + "/started")},r=>r.resume());setInterval(()=>{},1000);`,
      ],
    };
    try {
      const target = attachModelProviderLocalService({ ...model, baseUrl }, localService);
      const chat = buildGuardedModelFetch(target);
      const config = {
        models: {
          providers: {
            [model.provider]: {
              baseUrl,
              localService,
              api: "openai-completions" as const,
              apiKey: "proxy-key",
              models: [],
            },
          },
        },
      };
      const send = async () => {
        const response = await chat(baseUrl + "/chat/completions", {
          method: "POST",
          headers: { ...headers("proxy-key"), "content-length": "2" },
          body: "{}",
        });
        await response.text();
        expect(response.status).toBe(200);
      };
      if (kind === "embeddings") {
        const { provider } = await openAICompatibleEmbeddingProviderAdapter.create({
          config,
          provider: model.provider,
          model: "fixture-model",
          acquireLocalService: createConfiguredProviderLocalServiceAcquirer(() => config),
        });
        expect(await provider?.embed("note")).toEqual([0.6, 0.8]);
      } else {
        await send();
      }
      const pid = currentPid();
      expect(pid).toBeDefined();
      await send();
      expect(currentPid()).toBe(pid);
      expect(starts).toBe(1);
      expect(checks[0]).toBe(status);
      expect(checks.slice(-3)).toEqual([503, 200, 200]);
      expect(requests).toEqual([
        kind === "chat" ? "POST /v1/chat/completions" : "POST /v1/embeddings",
        "POST /v1/chat/completions",
      ]);
      expect(healthHeaders.length).toBeGreaterThan(1);
      for (const probe of healthHeaders) {
        expect(probe.authorization).toBeUndefined();
      }
    } finally {
      await Promise.all([closeHttpServer(proxy), closeHttpServer(health)]);
    }
  });

  it.each(["same", "separate"])(
    "preserves configured representation headers without POST framing on a %s health origin",
    async (location) => {
      const { model } = fixture;
      const seen: IncomingMessage["headers"][] = [];
      const health = createServer((req, res) => {
        seen.push(req.headers);
        res
          .writeHead(
            req.headers["content-type"] === "application/json" &&
              req.headers["content-language"] === "en"
              ? 200
              : 415,
          )
          .end();
      });
      const healthUrl = (await listenLoopback(health)) + "/ready";
      const baseUrl = location === "same" ? new URL(healthUrl).origin + "/v1" : model.baseUrl;
      const representation = { "Content-Type": "application/json", "Content-Language": "en" };
      const service = configuredLocalService({
        headers: representation,
        localService: {
          command: process.execPath,
          args: ["--version"],
          healthUrl,
          readyTimeoutMs: 1000,
        },
      });
      try {
        const target = attachModelProviderLocalService(
          { ...model, baseUrl, headers: representation },
          service,
        );
        const lease = await ensureModelProviderLocalService(target, {
          ...headers("api-only"),
          "content-length": "123",
          "transfer-encoding": "chunked",
        });
        lease?.release();
        expect(currentPid()).toBeUndefined();
        expect(seen).toHaveLength(1);
        expect(seen[0]?.authorization).toBe(location === "same" ? "Bearer api-only" : undefined);
        expect(seen[0]?.["content-length"]).toBeUndefined();
        expect(seen[0]?.["transfer-encoding"]).toBeUndefined();
      } finally {
        await closeHttpServer(health);
      }
    },
  );

  it.each([
    { kind: "chat", warm: false },
    { kind: "embeddings", warm: false },
    { kind: "chat", warm: true },
    { kind: "embeddings", warm: true },
  ])("checks the $kind backend behind static discovery (warm: $warm)", async ({ kind, warm }) => {
    const { model } = fixture;
    let starts = 0;
    let loading = !warm;
    const healthHeaders: IncomingMessage["headers"][] = [];
    const health = createServer((req, res) => {
      if (req.url === "/started") {
        starts++;
        res.end();
        return;
      }
      healthHeaders.push(req.headers);
      res.writeHead(req.headers.authorization ? (loading ? 503 : 200) : 401).end();
    });
    const path = kind === "chat" ? "/v1/chat/completions" : "/v1/embeddings";
    const posts: string[] = [];
    const checks: number[] = [];
    const proxy = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer proxy-key") {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200).end('{"data":[]}');
        return;
      }
      if (req.url !== path) {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "HEAD") {
        const status = !warm && !starts ? 502 : loading ? 503 : 405;
        checks.push(status);
        if (starts) {
          loading = false;
        }
        res.writeHead(status).end();
        return;
      }
      posts.push(req.method + " " + req.url);
      if (loading) {
        res.writeHead(502).end();
        return;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ index: 0, embedding: [0.6, 0.8] }] }));
    });
    const healthUrl = await listenLoopback(health);
    const baseUrl = (await listenLoopback(proxy)) + "/v1";
    const localService = {
      command: process.execPath,
      readyTimeoutMs: 5000,
      idleStopMs: 30000,
      healthUrl,
      args: [
        "-e",
        `require("node:http").get(${JSON.stringify(healthUrl + "/started")},r=>r.resume());setInterval(()=>{},1000);`,
      ],
    };
    try {
      const config = {
        models: {
          providers: {
            [model.provider]: {
              baseUrl,
              localService,
              api: "openai-completions" as const,
              apiKey: "proxy-key",
              models: [],
            },
          },
        },
      };
      const { provider } = await openAICompatibleEmbeddingProviderAdapter.create({
        config,
        provider: model.provider,
        model: "fixture-model",
        acquireLocalService: createConfiguredProviderLocalServiceAcquirer(() => config),
      });
      const chat = buildGuardedModelFetch(
        attachModelProviderLocalService({ ...model, baseUrl }, localService),
      );
      for (let i = 0; i < 2; i++) {
        if (kind === "embeddings") {
          expect(await provider?.embed("note")).toEqual([0.6, 0.8]);
        } else {
          const response = await chat(baseUrl + "/chat/completions", {
            method: "POST",
            headers: { ...headers("proxy-key"), "content-length": "2" },
            body: "{}",
          });
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ data: [{ embedding: [0.6, 0.8] }] });
        }
      }
      expect(starts).toBe(warm ? 0 : 1);
      expect(posts).toEqual(["POST " + path, "POST " + path]);
      if (!warm) {
        expect(checks[0]).toBe(502);
        expect(checks.slice(-2)).toEqual([405, 405]);
        expect(checks).toContain(503);
      }
      expect(healthHeaders.length).toBeGreaterThan(0);
      for (const probe of healthHeaders) {
        expect(probe.authorization).toBeUndefined();
      }
    } finally {
      await Promise.all([closeHttpServer(proxy), closeHttpServer(health)]);
    }
  });

  it.each(["retired", "aborted", "redirect"])(
    "guards the pending route behind static discovery (%s)",
    async (mode) => {
      const { state, model } = fixture;
      const controller = new AbortController();
      const received: (string | undefined)[] = [];
      const health = createServer((req, res) => {
        received.push(req.headers.authorization);
        res.writeHead(403).end();
      });
      const healthUrl = await listenLoopback(health);
      const routes: string[] = [];
      const api = createServer((req, res) => {
        routes.push(req.method + " " + req.url);
        if (req.url === "/v1/models") {
          if (mode === "retired") {
            state.current = false;
          }
          res.writeHead(200).end();
        } else if (req.method === "HEAD") {
          if (mode === "aborted") {
            controller.abort();
          }
          res.writeHead(307, { location: healthUrl }).end();
        } else {
          res.writeHead(200).end("ok");
        }
      });
      try {
        const baseUrl = (await listenLoopback(api)) + "/v1";
        const target = attachProviderAuthAuthority(
          attachModelProviderLocalService(
            { ...model, baseUrl },
            {
              command: process.execPath,
              args: ["--version"],
              healthUrl,
            },
          ),
          () => {
            if (!state.current) {
              throw new Error(retired);
            }
          },
        );
        const send = buildGuardedModelFetch(target)(baseUrl + "/chat/completions?version=1", {
          method: "POST",
          headers: headers("route-key"),
          body: "{}",
          signal: controller.signal,
        });
        if (mode === "retired") {
          await expect(send).rejects.toThrow(retired);
          expect(routes).toEqual(["GET /v1/models"]);
        } else if (mode === "aborted") {
          await expect(send).rejects.toThrow();
          expect(routes).toEqual(["GET /v1/models", "HEAD /v1/chat/completions"]);
        } else {
          expect(await (await send).text()).toBe("ok");
          expect(routes).toEqual([
            "GET /v1/models",
            "HEAD /v1/chat/completions",
            "POST /v1/chat/completions?version=1",
          ]);
        }
        expect(received).toEqual([undefined]);
        expect(currentPid()).toBeUndefined();
      } finally {
        await Promise.all([closeHttpServer(api), closeHttpServer(health)]);
      }
    },
  );

  it.each([401, 403])(
    "explains withheld readiness auth on HTTP %i before spawning another service",
    async (status) => {
      const { model } = fixture;
      const probes: IncomingMessage["headers"][] = [];
      const health = createServer((req, res) => {
        probes.push(req.headers);
        res.writeHead(status).end();
      });
      const healthUrl = await listenLoopback(health);
      try {
        const target = attachModelProviderLocalService(
          { ...model },
          {
            command: process.execPath,
            args: ["--version"],
            healthUrl,
            readyTimeoutMs: 1000,
          },
        );
        const pending = ensureModelProviderLocalService(target, headers("implicit-key"));
        await expect(pending).rejects.toThrow(
          new RegExp("HTTP " + status + ".*healthUrl.*baseUrl"),
        );
        expect(probes).toHaveLength(1);
        expect(probes[0]?.authorization).toBeUndefined();
        expect(hasManagedProviderLocalServices()).toBe(false);
      } finally {
        await closeHttpServer(health);
      }
    },
  );

  it("uses configured probe headers and binds authenticated reconciliation to the current chat", async () => {
    const { state, model } = fixture;
    const calls: string[] = [];
    const health = createServer((req, res) => {
      const ready = req.headers["x-tenant"] === "configured" && !req.headers.authorization;
      calls.push(ready ? "ready" : "denied");
      res.writeHead(ready ? 200 : 401).end();
    });
    const healthUrl = await listenLoopback(health);
    const origin = new URL(model.baseUrl).origin;
    const request = { url: origin + "/healthy", timeoutMs: 2000, auditContext: "test-reload" };
    let retained: LocalServiceReconcileFetch | undefined;
    state.onProbe = (req, res) => {
      const authorized = req.headers.authorization === "Bearer chat-key";
      calls.push(authorized ? "reload" : "unauthorized");
      if (req.url === "/v1/models") {
        res.writeHead(302, { location: healthUrl }).end();
      } else {
        res.writeHead(authorized ? 200 : 401).end();
      }
      return true;
    };
    const reconcileLocalService = async (
      ctx: ProviderLocalServiceReconcileContext & {
        [LOCAL_SERVICE_RECONCILE_FETCH]?: LocalServiceReconcileFetch;
      },
    ) => {
      const send = ctx[LOCAL_SERVICE_RECONCILE_FETCH];
      if (!send) {
        throw new Error("Missing guarded local request");
      }
      retained = send;
      expect(JSON.stringify(ctx)).not.toContain("chat-key");
      await expect(send({ ...request, url: healthUrl })).rejects.toThrow("configured origin");
      await expect(send({ ...request, url: origin + "/v1/models" })).rejects.toThrow(/redirect/i);
      const { response, release } = await send(request);
      try {
        expect(response.status).toBe(200);
      } finally {
        await release();
      }
      expect(state.modelRequests).toBe(0);
    };
    const configured = { "X-Tenant": "configured", Authorization: "Bearer configured-key" };
    const service = configuredLocalService({
      headers: configured,
      localService: { command: process.execPath, args: ["--version"], healthUrl },
    });
    const target = attachModelProviderRuntimePluginHandle(
      attachModelProviderLocalService({ ...model, headers: configured }, service),
      { plugin: { reconcileLocalService } } as never,
    );
    try {
      const response = await buildGuardedModelFetch(target)(model.baseUrl + "/chat/completions", {
        method: "POST",
        headers: headers("chat-key"),
        body: "{}",
      });
      expect(await response.text()).toBe("ok");
      expect(state.modelRequests).toBe(1);
      expect(calls).toEqual(["ready", "reload", "reload"]);
      await expect(retained?.(request)).rejects.toThrow("already finished");
    } finally {
      await closeHttpServer(health);
    }
  });

  it("keeps request-only API key reconciliation on the API origin", async () => {
    const { state, model } = fixture;
    const calls: IncomingMessage["headers"][] = [];
    const health = createServer((req, res) => {
      calls.push(req.headers);
      res.end();
    });
    const healthUrl = await listenLoopback(health);
    state.onProbe = (req, res) => {
      calls.push(req.headers);
      res.end();
      return true;
    };
    try {
      const target = attachModelProviderRuntimePluginHandle(
        attachModelProviderLocalService(model, {
          command: process.execPath,
          args: ["--version"],
          healthUrl,
        }),
        {
          plugin: {
            reconcileLocalService: async (ctx: {
              [LOCAL_SERVICE_RECONCILE_FETCH]: LocalServiceReconcileFetch;
            }) => {
              expect(JSON.stringify(ctx)).not.toContain("chat-key");
              const result = await ctx[LOCAL_SERVICE_RECONCILE_FETCH]({
                url: new URL("/healthy", model.baseUrl).href,
                timeoutMs: 2000,
                auditContext: "api-key-test",
              });
              await result.release();
            },
          },
        } as never,
      );
      const lease = await ensureModelProviderLocalService(target, {
        "X-Api-Key": "chat-key",
        "X-Request": "private",
      });
      lease?.release();
      expect(calls.map((h) => h["x-api-key"])).toEqual([undefined, "chat-key"]);
      expect(calls[1]?.["x-request"]).toBeUndefined();
    } finally {
      await closeHttpServer(health);
    }
  });

  it("does not send a reload if the request credential was revoked after readiness", async () => {
    const { state, model } = fixture;
    state.started = true;
    const target = attachModelProviderRuntimePluginHandle(model, {
      plugin: {
        reconcileLocalService: async (ctx: {
          [LOCAL_SERVICE_RECONCILE_FETCH]: LocalServiceReconcileFetch;
        }) => {
          state.current = false;
          await ctx[LOCAL_SERVICE_RECONCILE_FETCH]({
            url: model.baseUrl + "/reload",
            timeoutMs: 2000,
            auditContext: "test-revocation",
          });
        },
      },
    } as never);
    await expect(ensureModelProviderLocalService(target, headers("current"))).rejects.toThrow(
      retired,
    );
    expect(state.modelRequests).toBe(0);
  });

  it("rejects after deferred reconciliation without sending a model request or losing another lease", async () => {
    const { state, model, acquire } = fixture;
    const firstLease = await acquire();
    const pid = currentPid();
    const gate = createEnteredGate();
    const target = attachModelProviderRuntimePluginHandle(model, {
      plugin: {
        reconcileLocalService: gate.wait,
      },
    } as never);
    const pending = buildGuardedModelFetch(target)(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: headers("fixture-key"),
      body: "{}",
    });
    const rejected = expect(pending).rejects.toThrow(retired);
    await gate.entered;
    state.current = false;
    gate.release();
    await rejected;
    expect(state).toMatchObject({ modelRequests: 0, revokedProbes: 0 });
    expect(currentPid()).toBe(pid);
    expect(isPidAlive(pid!)).toBe(true);
    firstLease?.release();
  });
});
