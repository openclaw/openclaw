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
import { createDeferredCore } from "../shared/deferred.js";
import { isPidAlive } from "../shared/pid-alive.js";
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

  it.each(["chat", "embeddings"])(
    "uses the configured health response to start %s behind an inference-only proxy",
    async (kind) => {
      const { model } = fixture;
      const posts: string[] = [];
      let starts = 0;
      const health = createServer((req, res) => {
        if (req.url === "/started") {
          starts++;
          res.end();
          return;
        }
        res
          .writeHead(req.headers.authorization !== "Bearer legacy-key" ? 401 : starts ? 200 : 503)
          .end();
      });
      const proxy = createServer((req, res) => {
        if (req.method !== "POST") {
          res.writeHead(404).end();
          return;
        }
        posts.push(req.url ?? "");
        res
          .writeHead(starts ? 200 : 502, { "content-type": "application/json" })
          .end(JSON.stringify({ data: [{ index: 0, embedding: [0.6, 0.8] }] }));
      });
      const healthUrl = await listenLoopback(health);
      const baseUrl = (await listenLoopback(proxy)) + "/v1";
      const localService = {
        command: process.execPath,
        healthUrl,
        readyTimeoutMs: 5000,
        idleStopMs: 30000,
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
                apiKey: "legacy-key",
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
              headers: headers("legacy-key"),
              body: "{}",
            });
            await response.text();
            expect(response.status).toBe(200);
          }
        }
        expect(starts).toBe(1);
        const path = kind === "chat" ? "/v1/chat/completions" : "/v1/embeddings";
        expect(posts).toEqual([path, path]);
      } finally {
        await Promise.all([closeHttpServer(proxy), closeHttpServer(health)]);
      }
    },
  );

  it("uses the configured model header for an existing split health endpoint", async () => {
    const { state, model } = fixture;
    const received: (string | undefined)[] = [];
    const health = createServer((req, res) => {
      const header = req.headers["x-ready"];
      received.push(typeof header === "string" ? header : undefined);
      res.writeHead(header === "configured" ? 200 : 403).end();
    });
    const healthUrl = await listenLoopback(health);
    try {
      const provider = {
        api: "openai-completions" as const,
        baseUrl: model.baseUrl,
        models: [{ ...makeConfiguredModel(), headers: { "X-Ready": "configured" } }],
        localService: {
          command: process.execPath,
          args: ["--version"],
          healthUrl,
          readyTimeoutMs: 1500,
        },
      };
      const [inline] = buildInlineProviderModels({ [model.provider]: provider });
      const target = completeInlineProviderModel(
        expectDefined(inline, "configured model"),
        provider,
      );
      const response = await buildGuardedModelFetch(target)(model.baseUrl + "/chat/completions", {
        method: "POST",
        body: "{}",
      });
      expect(await response.text()).toBe("ok");
      expect(received).toEqual(["configured"]);
      expect(state.modelRequests).toBe(1);
      expect(currentPid()).toBeUndefined();
    } finally {
      await closeHttpServer(health);
    }
  });

  it("binds authenticated reconciliation to the current chat and rejects foreign requests", async () => {
    const { state, model } = fixture;
    const calls: string[] = [];
    const health = createServer((_req, res) => {
      calls.push("foreign");
      res.end();
    });
    const healthUrl = await listenLoopback(health);
    const origin = new URL(model.baseUrl).origin;
    const request = { url: origin + "/healthy", timeoutMs: 2000, auditContext: "test-reload" };
    let retained: LocalServiceReconcileFetch | undefined;
    state.onProbe = (req, res) => {
      const authorized = req.headers.authorization === "Bearer chat-key";
      if (req.url === "/v1/models" && calls.length === 0) {
        const ready = authorized && req.headers["x-tenant"] === "configured";
        calls.push(ready ? "ready" : "denied");
        res.writeHead(ready ? 200 : 401).end();
        return true;
      }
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
    const target = attachModelProviderRuntimePluginHandle({ ...model, headers: configured }, {
      plugin: { reconcileLocalService },
    } as never);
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

  it("keeps authenticated chat on the configured origin across a canonical reload redirect", async () => {
    const { state, model } = fixture;
    const calls: string[] = [];
    state.onProbe = (req, res) => {
      if (req.headers.authorization !== "Bearer chat-key") {
        res.writeHead(401).end();
        return true;
      }
      calls.push(req.url ?? "");
      if (req.url === "/healthy") {
        res.writeHead(302, { location: "/v1/models" }).end();
      } else {
        res.end();
      }
      return true;
    };
    const target = attachModelProviderRuntimePluginHandle(model, {
      plugin: {
        reconcileLocalService: async (ctx: {
          [LOCAL_SERVICE_RECONCILE_FETCH]: LocalServiceReconcileFetch;
        }) => {
          const result = await ctx[LOCAL_SERVICE_RECONCILE_FETCH]({
            url: new URL("/healthy", model.baseUrl).href,
            timeoutMs: 2000,
            auditContext: "canonical-reload",
          });
          try {
            expect(result.response.status).toBe(200);
          } finally {
            await result.release();
          }
        },
      },
    } as never);
    const response = await buildGuardedModelFetch(target)(model.baseUrl + "/chat/completions", {
      method: "POST",
      headers: headers("chat-key"),
      body: "{}",
    });
    expect(await response.text()).toBe("ok");
    expect(calls).toEqual(["/v1/models", "/healthy", "/v1/models"]);
    expect(state.modelRequests).toBe(1);
  });

  it("uses only matching configured headers when chat applies a pending reload", async () => {
    const { state, model } = fixture;
    const calls: IncomingMessage["headers"][] = [];
    state.onProbe = (req, res) => {
      calls.push(req.headers);
      res.writeHead(req.headers["x-workspace-access"] === "configured" ? 200 : 401).end();
      return true;
    };
    const target = attachModelProviderRuntimePluginHandle(
      { ...model, headers: { "X-Workspace-Access": "configured", "X-Other": "original" } },
      {
        plugin: {
          reconcileLocalService: async (ctx: {
            [LOCAL_SERVICE_RECONCILE_FETCH]: LocalServiceReconcileFetch;
          }) => {
            expect(JSON.stringify(ctx)).not.toContain("configured");
            const result = await ctx[LOCAL_SERVICE_RECONCILE_FETCH]({
              url: new URL("/healthy", model.baseUrl).href,
              timeoutMs: 2000,
              auditContext: "configured-reload",
            });
            try {
              expect(result.response.status).toBe(200);
            } finally {
              await result.release();
            }
          },
        },
      } as never,
    );
    const response = await buildGuardedModelFetch(target)(model.baseUrl + "/chat/completions", {
      method: "POST",
      headers: {
        "X-Workspace-Access": "configured",
        "X-Other": "overridden",
        "X-Request": "private",
      },
      body: "{}",
    });
    expect(await response.text()).toBe("ok");
    expect(state.modelRequests).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.["x-workspace-access"]).toBe("configured");
    expect(calls[1]?.["x-other"]).toBeUndefined();
    expect(calls[1]?.["x-request"]).toBeUndefined();
  });

  it("limits authenticated reload to the current API key without other request headers", async () => {
    const { state, model } = fixture;
    const calls: IncomingMessage["headers"][] = [];
    state.onProbe = (req, res) => {
      calls.push(req.headers);
      res.end();
      return true;
    };
    const target = attachModelProviderRuntimePluginHandle(model, {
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
    } as never);
    const lease = await ensureModelProviderLocalService(target, {
      "X-Api-Key": "chat-key",
      "X-Request": "private",
    });
    lease?.release();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.["x-api-key"]).toBe("chat-key");
    expect(calls[1]?.["x-request"]).toBeUndefined();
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
