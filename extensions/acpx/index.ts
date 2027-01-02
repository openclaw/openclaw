import { isDeepStrictEqual } from "node:util";
import { createAgentRegistry } from "acpx/agent-registry";
import {
  getAcpRuntimeBackend,
  registerAcpRuntimeBackend,
  requireAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
  tryDispatchAcpReplyHook,
} from "openclaw/plugin-sdk/acp-runtime-backend";
import type { OpenClawPluginService, OpenClawPluginServiceContext } from "openclaw/plugin-sdk/core";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { OpenClawPluginApi } from "./runtime-api.js";
import { ACPX_NATIVE_AGENT_IDS } from "./src/config-schema.js";
import { createAcpAgentHarness, createAcpNativeSessionControls } from "./src/harness.js";
import { isAcpxNativeAgentEnabled, listAcpxNativeAgents } from "./src/native-agents.js";
import { createNativeSessionBindings } from "./src/native-session-binding.js";
import {
  createAcpxNativeSessionCommand,
  type AcpxSessionAgent,
} from "./src/native-session-command.js";
import { registerPiSessionCatalog } from "./src/pi-session-catalog-plugin.js";
import { createLazyAcpRuntimeProxy, type CompleteAcpRuntime } from "./src/runtime-proxy.js";

const ACPX_BACKEND_ID = "acpx";
const ACPX_PUBLISHED_RUNTIMES_KEY = Symbol.for("openclaw.acpx.publishedRuntimes");
type RealAcpxServiceModule = typeof import("./src/service.js");
type PublishedRuntimeEntry = {
  runtime: CompleteAcpRuntime;
  configSnapshot: unknown;
  stateDir: string;
};

function getPublishedRuntimes(): WeakMap<object, PublishedRuntimeEntry> {
  // SAFETY: process-wide WeakMap keyed by runtime facade survives cross-module reloads.
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[ACPX_PUBLISHED_RUNTIMES_KEY];
  if (existing instanceof WeakMap) {
    // SAFETY: only this plugin writes PublishedRuntimeEntry values under ACPX_PUBLISHED_RUNTIMES_KEY.
    return existing as WeakMap<object, PublishedRuntimeEntry>;
  }
  const created = new WeakMap<object, PublishedRuntimeEntry>();
  store[ACPX_PUBLISHED_RUNTIMES_KEY] = created;
  return created;
}

function snapshotEffectivePluginConfig(pluginConfig: unknown): unknown {
  if (!pluginConfig || typeof pluginConfig !== "object" || Array.isArray(pluginConfig)) {
    return pluginConfig;
  }
  const filtered = Object.fromEntries(
    Object.entries(pluginConfig).filter(([key]) => key !== "nativeAgents"),
  );
  return structuredClone(filtered);
}
const loadServiceModule = createLazyRuntimeModule(() => import("./src/service.js"));

function unregisterOwnedRuntime(runtime: CompleteAcpRuntime | null): void {
  if (runtime && getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime === runtime) {
    unregisterAcpRuntimeBackend(ACPX_BACKEND_ID);
  }
}

const plugin = {
  id: "acpx",
  name: "ACPX Runtime",
  description: "Embedded ACP runtime backend with plugin-owned session and transport management.",
  register(api: OpenClawPluginApi) {
    registerPiSessionCatalog(api);
    const pluginConfig = api.pluginConfig;
    let ctx: OpenClawPluginServiceContext | null = null;
    let published = false;
    let lifecycleRevision = 0;
    let ownedRuntime: CompleteAcpRuntime | null = null;
    let realService: ReturnType<RealAcpxServiceModule["createAcpxRuntimeService"]> | null = null;
    let startPromise: Promise<CompleteAcpRuntime> | null = null;
    let stopPromise: Promise<void> | null = null;
    async function startRealService(
      expectedRevision: number,
      deferredRuntime: CompleteAcpRuntime,
      purpose: "gateway" | "inspection" = "gateway",
      probeAtStartup = purpose === "gateway",
    ): Promise<CompleteAcpRuntime> {
      if (lifecycleRevision !== expectedRevision || !ctx) {
        throw new Error("ACPX runtime service is not started");
      }
      if (startPromise) {
        return await startPromise;
      }
      const activeContext = ctx;
      let starting = true;
      startPromise = (async () => {
        let publishedRuntime: CompleteAcpRuntime | null = null;
        const { createAcpxRuntimeService: createAcpxRuntimeServiceLocal } =
          await loadServiceModule();
        const activeService = createAcpxRuntimeServiceLocal({
          pluginConfig,
          runtimeSource: api.runtimeSource,
          getAllowedAgents: () => api.runtime.config.current().acp?.allowedAgents,
          getSessionMaintenance: () => api.runtime.config.current().session?.maintenance,
          openKeyedStore: (options) => api.runtime.state.openKeyedStoreV2(options),
          probeAtStartup,
          startupPurpose: purpose,
          assertCurrent: () => {
            if (
              lifecycleRevision !== expectedRevision ||
              ctx !== activeContext ||
              (published && getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime !== ownedRuntime)
            ) {
              throw new Error("ACPX runtime service lost recovery ownership");
            }
          },
          backendLifecycle: {
            publish(backend) {
              if (lifecycleRevision !== expectedRevision || ctx !== activeContext) {
                throw new Error("ACPX runtime service stopped during activation");
              }
              if (published && getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime !== deferredRuntime) {
                throw new Error("ACPX runtime service lost registry ownership during activation");
              }
              if (published) {
                const { healthy } = backend;
                registerAcpRuntimeBackend({
                  id: ACPX_BACKEND_ID,
                  ...backend,
                  runtime: deferredRuntime,
                  ...(healthy ? { healthy: () => starting || healthy() } : {}),
                });
              }
              publishedRuntime = backend.runtime;
            },
            retract() {},
          },
        });
        realService = activeService;
        await activeService.start(activeContext);
        if (lifecycleRevision !== expectedRevision || ctx !== activeContext) {
          throw new Error("ACPX runtime service stopped during activation");
        }
        if (!publishedRuntime) {
          throw new Error("ACPX runtime service did not register an ACP backend");
        }
        if (published && getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime !== deferredRuntime) {
          throw new Error("ACPX runtime service lost registry ownership during activation");
        }
        return publishedRuntime;
      })().finally(() => {
        starting = false;
      });
      try {
        return await startPromise;
      } catch (error) {
        if (lifecycleRevision === expectedRevision) {
          startPromise = null;
          realService = null;
        }
        throw error;
      }
    }

    function createDeferredRuntime(expectedRevision: number): CompleteAcpRuntime {
      const deferredRuntime: CompleteAcpRuntime = {
        ...createLazyAcpRuntimeProxy(() => startRealService(expectedRevision, deferredRuntime)),
        async ensureSession(input) {
          const runtime = await startRealService(expectedRevision, deferredRuntime);
          requireAcpRuntimeBackend(ACPX_BACKEND_ID);
          return await runtime.ensureSession(input);
        },
      };
      return deferredRuntime;
    }

    const service: OpenClawPluginService & {
      getRuntime: (serviceContext: OpenClawPluginServiceContext) => Promise<CompleteAcpRuntime>;
    } = {
      id: "acpx-runtime",
      async getRuntime(serviceContext) {
        if (stopPromise) {
          await stopPromise;
        }
        if (!ctx && !published) {
          const existingRuntime = getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime;
          const publishedEntry = existingRuntime
            ? getPublishedRuntimes().get(existingRuntime)
            : undefined;
          if (
            publishedEntry &&
            publishedEntry.stateDir === serviceContext.stateDir &&
            isDeepStrictEqual(
              publishedEntry.configSnapshot,
              snapshotEffectivePluginConfig(pluginConfig),
            )
          ) {
            return publishedEntry.runtime;
          }
        }
        if (!ctx) {
          ctx = serviceContext;
          lifecycleRevision += 1;
          ownedRuntime = createDeferredRuntime(lifecycleRevision);
        }
        if (!ownedRuntime) {
          throw new Error("ACPX runtime service lost its runtime owner");
        }
        return await startRealService(
          lifecycleRevision,
          ownedRuntime,
          published ? "gateway" : "inspection",
          false,
        );
      },
      async start(serviceContext) {
        if (process.env.OPENCLAW_SKIP_ACPX_RUNTIME === "1") {
          serviceContext.logger.info(
            "skipping embedded acpx runtime backend (OPENCLAW_SKIP_ACPX_RUNTIME=1)",
          );
          return;
        }
        if (stopPromise) {
          await stopPromise;
        }

        if (ctx && ownedRuntime) {
          const revision = lifecycleRevision;
          const previous = getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime;
          const assertCurrent = () => {
            const current = getAcpRuntimeBackend(ACPX_BACKEND_ID)?.runtime;
            if (
              lifecycleRevision !== revision ||
              !ctx ||
              (current !== previous && current !== ownedRuntime)
            ) {
              throw new Error("ACPX runtime service lost promotion ownership");
            }
          };
          await startPromise;
          assertCurrent();
          await realService?.promote(serviceContext, assertCurrent);
          assertCurrent();
          published = true;
          getPublishedRuntimes().set(ownedRuntime, {
            runtime: ownedRuntime,
            configSnapshot: snapshotEffectivePluginConfig(pluginConfig),
            stateDir: serviceContext.stateDir,
          });
          registerAcpRuntimeBackend({ id: ACPX_BACKEND_ID, runtime: ownedRuntime });
          return;
        }
        published = true;
        lifecycleRevision += 1;
        ctx = serviceContext;
        const deferredRuntime = createDeferredRuntime(lifecycleRevision);
        ownedRuntime = deferredRuntime;
        getPublishedRuntimes().set(deferredRuntime, {
          runtime: deferredRuntime,
          configSnapshot: snapshotEffectivePluginConfig(pluginConfig),
          stateDir: serviceContext.stateDir,
        });
        registerAcpRuntimeBackend({
          id: ACPX_BACKEND_ID,
          runtime: deferredRuntime,
        });
        serviceContext.logger.info("embedded acpx runtime backend registered lazily");
      },
      async stop(serviceContext) {
        if (stopPromise) {
          return await stopPromise;
        }

        lifecycleRevision += 1;
        ctx = null;
        published = false;
        const stoppingRuntime = ownedRuntime;
        unregisterOwnedRuntime(stoppingRuntime);
        const startingPromise = startPromise;
        stopPromise = (async () => {
          await startingPromise?.catch(() => undefined);
          try {
            await realService?.stop?.(serviceContext);
          } finally {
            unregisterOwnedRuntime(stoppingRuntime);
            ownedRuntime = null;
            realService = null;
            startPromise = null;
          }
        })();
        try {
          await stopPromise;
        } finally {
          stopPromise = null;
        }
      },
    };
    api.registerService(service);
    const currentConfig = () => api.runtime.config.current().plugins?.entries?.acpx?.config;
    const registry = createAgentRegistry();
    const sessionAgents = new Map<string, AcpxSessionAgent>();
    const bindings = createNativeSessionBindings(api.runtime.state);
    const nativeAgents = ACPX_NATIVE_AGENT_IDS.map((agentId) => {
      const agent = registry.inspect(agentId);
      if (!agent) {
        throw new Error(`Unknown ACP harness: ${agentId}`);
      }
      const runtimeId = `acp-${agentId}`;
      const isEnabled = () => isAcpxNativeAgentEnabled(currentConfig()?.nativeAgents, agentId);
      sessionAgents.set(runtimeId, {
        label: agent.name,
        controls: createAcpNativeSessionControls({
          agent: agentId,
          label: agent.name,
          api,
          getRuntime: service.getRuntime,
          bindings,
        }),
        containedTurns: agentId === "antigravity",
        isEnabled,
      });
      api.registerAgentHarness(
        createAcpAgentHarness({
          agent: agentId,
          label: agent.name,
          isEnabled,
          api,
          getRuntime: service.getRuntime,
          bindings,
          shutdown: () => stopPromise ?? (ctx ? service.stop?.(ctx) : undefined),
        }),
      );
      return { id: agentId, name: agent.name, runtimeId };
    });
    api.registerCommand(createAcpxNativeSessionCommand({ api, agents: sessionAgents }));
    api.registerReload({ noopPrefixes: ["plugins.entries.acpx.config.nativeAgents"] });
    api.registerGatewayMethod(
      "acpx.agents.list",
      ({ params, respond }) => {
        if (Object.keys(params).length > 0) {
          respond(false, undefined, {
            code: "INVALID_REQUEST",
            message: "acpx.agents.list takes no parameters",
          });
          return;
        }
        respond(true, { agents: listAcpxNativeAgents(currentConfig(), nativeAgents) }, undefined);
      },
      { scope: "operator.read", profileAccess: "independent" },
    );
    api.on("reply_dispatch", tryDispatchAcpReplyHook, { eligibleDispatchKinds: ["acp"] });
  },
};

export default plugin;
