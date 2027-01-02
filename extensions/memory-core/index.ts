import { randomUUID } from "node:crypto";
import { listAgentIds, resolveSessionAgentIdStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { AcquireConfiguredProviderLocalService } from "openclaw/plugin-sdk/embedding-providers";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  asToolParamsRecord,
  jsonResult,
  resolveMemorySearchSourceConfig,
  type MemoryPluginRuntime,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { resolveMemoryBackendConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import {
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
} from "openclaw/plugin-sdk/param-readers";
import { normalizePluginsConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawPluginToolContext,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { registerMemoryCoreCli } from "./cli-metadata.js";
import { buildMemoryFlushPlan } from "./src/flush-plan.js";
import { configureMemoryCoreState } from "./src/memory-core-state.js";
import {
  buildMemoryPromptSection,
  buildMemoryFileInstructions,
  MEMORY_GET_TOOL_CONTRACT,
  MEMORY_SEARCH_TOOL_CONTRACT,
  resolveMemoryToolContext,
  type MemoryToolContract,
  type MemoryToolOptions,
} from "./src/memory-tool-contract.js";
import {
  getMemoryManagerLifecycle,
  prepareMemoryManagerReload,
  retainMemoryIndexingAgents,
} from "./src/memory/lifecycle.js";
import { closeAllMemorySearchManagers } from "./src/memory/manager-runtime-loader.js";
import type { MemoryCoreRuntimeHost } from "./src/memory/runtime-host.js";
import { shouldIndexSessions } from "./src/memory/session-index-readers.js";
import { registerSessionBackfillGatewayMethods } from "./src/session-backfill-gateway.js";

type MemoryToolsModule = typeof import("./src/tools.js");

const loadMemoryToolsModule = createLazyRuntimeModule(() => import("./src/tools.js"));
const loadStandingIntentsModule = createLazyRuntimeModule(
  () => import("./src/standing-intents.js"),
);
const loadStandingIntentToolModule = createLazyRuntimeModule(
  () => import("./src/standing-intents-tool.js"),
);

const loadRuntimeProviderModule = createLazyRuntimeModule(
  () => import("./src/runtime-provider.js"),
);

function createLazyMemoryTool(params: {
  options: MemoryToolOptions;
  contract: MemoryToolContract;
  load: (module: MemoryToolsModule, options: MemoryToolOptions) => AnyAgentTool | null;
}): AnyAgentTool | null {
  const initialContext = resolveMemoryToolContext(params.options);
  if (!initialContext) {
    return null;
  }

  let toolPromise: Promise<AnyAgentTool | null> | undefined;
  return {
    label: params.contract.label,
    name: params.contract.name,
    description: params.contract.describe(initialContext.sources),
    parameters: params.contract.parameters,
    prepareArguments: params.contract.prepareArguments,
    execute: async (toolCallId, toolParams, signal, onUpdate) => {
      toolPromise ??= loadMemoryToolsModule().then((module) => params.load(module, params.options));
      const tool = await toolPromise;
      if (!tool) {
        return jsonResult({
          disabled: true,
          unavailable: true,
          error: "memory search unavailable",
        });
      }
      return await tool.execute(toolCallId, toolParams, signal, onUpdate);
    },
  };
}

const StandingIntentSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["create", "list", "cancel"] },
    id: { type: "string" },
    description: { type: "string" },
    triggerKeywords: { type: "array", items: { type: "string" } },
    scope: {
      type: "string",
      enum: ["conversation", "channel", "anywhere"],
      default: "channel",
    },
    senderScope: {
      type: "string",
      enum: ["sender", "anyone"],
      default: "sender",
    },
    expiresAt: { type: "string" },
    maxFires: { type: "integer", minimum: 1 },
    cooldownSeconds: { type: "integer", minimum: 0 },
    status: {
      type: "string",
      enum: ["pending", "armed", "fired", "done", "cancelled", "expired"],
    },
  },
  required: ["action"],
  additionalProperties: false,
};

function createLazyStandingIntentTool(
  ctx: OpenClawPluginToolContext,
  reportUnavailable: (reason: string) => void,
): AnyAgentTool | null {
  const cfg = ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config;
  const provider = ctx.messageChannel?.trim();
  const senderId = ctx.requesterSenderId?.trim();
  if (!cfg) {
    reportUnavailable("runtime config is unavailable for this turn");
    return null;
  }
  const agentId = resolveSessionAgentIdStrict({
    sessionKey: ctx.sessionKey,
    config: cfg,
    agentId: ctx.agentId,
  });
  let executorPromise: Promise<AnyAgentTool["execute"]> | undefined;
  return {
    label: "Standing Intent",
    name: "intent",
    description:
      "Create, list, or explicitly cancel event-conditioned standing intents. A created intent is armed; the system injects the reminder automatically when it triggers. Do not deliver it early or cancel it unless the user asks. Use scheduled tasks for time-based reminders.",
    parameters: StandingIntentSchema,
    prepareArguments: (args) => {
      const params = asToolParamsRecord(args);
      return {
        ...params,
        maxFires: readPositiveIntegerParam(params, "maxFires"),
        cooldownSeconds: readNonNegativeIntegerParam(params, "cooldownSeconds"),
      };
    },
    execute: async (toolCallId, params, signal, onUpdate) => {
      executorPromise ??= loadStandingIntentToolModule().then((module) =>
        module.createStandingIntentExecutor({
          agentId,
          assertCurrent: ctx.assertInvocationCurrent,
          ...(ctx.sessionId ? { sourceSessionId: ctx.sessionId } : {}),
          ...(ctx.nativeChannelId ? { conversationId: ctx.nativeChannelId } : {}),
          ...(provider ? { provider } : {}),
          ...(ctx.agentAccountId ? { accountId: ctx.agentAccountId } : {}),
          ...(senderId ? { senderId } : {}),
        }),
      );
      const execute = await executorPromise;
      return await execute(toolCallId, params, signal, onUpdate);
    },
  };
}

function resolveMemoryToolOptions(
  ctx: OpenClawPluginToolContext,
  host: MemoryCoreRuntimeHost,
): MemoryToolOptions {
  const getConfig = ctx.getRuntimeConfig
    ? () => ctx.getRuntimeConfig?.()
    : () => ctx.runtimeConfig ?? ctx.config;
  return {
    config: getConfig(),
    getConfig,
    agentId: ctx.agentId,
    agentSessionKey: ctx.sessionKey,
    sandboxed: ctx.sandboxed,
    oneShotCliRun: ctx.oneShotCliRun,
    conversationRecall: ctx.conversationRecall,
    activeProjectKeys: ctx.activeProjectKeys,
    ...(host.acquireLocalService ? { acquireLocalService: host.acquireLocalService } : {}),
    runInBackgroundContext: host.runInBackgroundContext,
  };
}

function createLazyMemoryRuntime(host: MemoryCoreRuntimeHost): MemoryPluginRuntime {
  return {
    async searchForCli(params) {
      const { createMemoryRuntime } = await loadRuntimeProviderModule();
      return await createMemoryRuntime(host).searchForCli(params);
    },
    prepareReload: prepareMemoryManagerReload,
    async getMemorySearchManager(params) {
      const { createMemoryRuntime } = await loadRuntimeProviderModule();
      return await createMemoryRuntime(host).getMemorySearchManager(params);
    },
    async authorizeSearchHits(params) {
      const { createMemoryRuntime } = await loadRuntimeProviderModule();
      return await createMemoryRuntime(host).authorizeSearchHits(params);
    },
    resolveMemoryBackendConfig,
    closeAllMemorySearchManagers,
    async closeMemorySearchManager(params) {
      const { createMemoryRuntime } = await loadRuntimeProviderModule();
      await createMemoryRuntime(host).closeMemorySearchManager(params);
    },
  };
}

function registerStandingIntents(api: OpenClawPluginApi) {
  let stopIntentMaintenance: (() => void) | undefined;
  api.registerService({
    apiVersion: 2,
    id: "memory-core-standing-intents",
    reload: { configPrefixes: ["agents"] },
    async start({ config, scheduler, logger }) {
      const module = await loadStandingIntentsModule();
      stopIntentMaintenance = module.startStandingIntentMaintenance({
        agentIds: listAgentIds(config),
        scheduler,
        warn: (message) => logger.warn(message),
      });
    },
    stop() {
      stopIntentMaintenance?.();
      stopIntentMaintenance = undefined;
    },
  });
  api.registerTool(
    {
      contextVersion: 2,
      create: (ctx) =>
        createLazyStandingIntentTool(ctx, (reason) => {
          api.logger.warn(`memory-core: intent tool unavailable: ${reason}`);
        }),
    },
    { names: ["intent"], workspaceAccess: "execute" },
  );

  api.on("before_prompt_build", async (event, ctx) => {
    if (ctx.trigger !== "user") {
      return undefined;
    }
    try {
      const invocation = ctx.hookInvocation;
      if (!invocation) {
        throw new Error("prompt hook invocation support is required; intent matching skipped");
      }
      const module = await loadStandingIntentsModule();
      invocation.assertActive();
      if (!module.isEligibleStandingIntentTurn(ctx)) {
        return undefined;
      }
      const config = (api.runtime.config?.current?.() ?? api.config) as OpenClawConfig;
      const agentId = resolveSessionAgentIdStrict({
        sessionKey: ctx.sessionKey,
        config,
        agentId: ctx.agentId,
      });
      const intents = await module.matchStandingIntents({
        agentId,
        prompt: event.prompt,
        assertCurrent: invocation.assertActive,
        ...((ctx.chatId ?? ctx.channelId)
          ? { channel: (ctx.chatId ?? ctx.channelId) as string }
          : {}),
        ...((ctx.channel ?? ctx.messageProvider)
          ? { provider: (ctx.channel ?? ctx.messageProvider) as string }
          : {}),
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        ...(ctx.senderId ? { senderId: ctx.senderId } : {}),
      });
      const prependContext = module.buildStandingIntentContext(intents);
      return prependContext ? { prependContext } : undefined;
    } catch (error) {
      api.logger.warn?.(
        `memory-core: standing intent matching failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  });
}

export default definePluginEntry({
  id: "memory-core",
  name: "OpenClaw Memory",
  description: "File-backed memory search tools and CLI",
  kind: "memory",
  register(api) {
    const acquireLocalService: AcquireConfiguredProviderLocalService = (...args) =>
      api.runtime.llm.acquireLocalService(...args);
    const openKeyedStore = <T>(options: OpenKeyedStoreOptions) =>
      api.runtime.state.openKeyedStore<T>(options);
    const host = {
      acquireLocalService,
      openKeyedStore,
      runInBackgroundContext: api.lifecycle.runInBackgroundContext,
    } satisfies MemoryCoreRuntimeHost;
    if (api.registrationMode === "memory-backend") {
      api.registerMemoryCapability({ runtime: createLazyMemoryRuntime(host) });
      return;
    }
    const ownsMemory = normalizePluginsConfig(api.config.plugins).slots.memory === api.id;
    registerMemoryCoreCli(api, host);
    if (!ownsMemory && api.registrationMode === "discovery") {
      return;
    }
    configureMemoryCoreState(openKeyedStore);
    registerSessionBackfillGatewayMethods(api);
    registerStandingIntents(api);
    if (!ownsMemory) {
      return;
    }
    const memoryRuntime = createLazyMemoryRuntime(host);
    api.on("gateway_start", (_event, { abortSignal }) => {
      getMemoryManagerLifecycle().gatewaySignal = abortSignal;
    });
    let indexStartup: Promise<void> | undefined;
    const stopIndex = async (close: () => Promise<void> | undefined) => {
      const errors: unknown[] = [];
      for (const settle of [() => indexStartup, close]) {
        try {
          await settle();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Memory index shutdown failed");
      }
    };
    api.lifecycle.onDispose?.(async () => {
      const retirement = prepareMemoryManagerReload({
        retireRuntime: true,
        retiringEmbeddingProviders: [],
      });
      await stopIndex(async () => {
        const result = await retirement.drain();
        if (result?.errors.length) {
          throw new AggregateError(result.errors, "Memory manager disposal failed");
        }
      });
    });
    api.registerGatewayMethod(
      "memory.knowledgeImport.start",
      async ({ context, params, respond }) => {
        const mutation = await import("openclaw/plugin-sdk/config-mutation");
        const { snapshot } = await mutation.readConfigFileSnapshotForWrite();
        if (
          !snapshot.valid ||
          !snapshot.hash ||
          context.configRevisionProjector.projectRawHash(snapshot.hash) !== params.baseHash
        ) {
          throw new Error("Refresh memory settings before switching.");
        }
        const config = snapshot.runtimeConfig;
        if (config.gateway?.reload?.mode === "off") {
          respond(true, { blocked: "restart" });
          return;
        }
        const { listWorkspaceMemoryFiles } = await import("./src/memory-workspace-files.js");
        for (const id of listAgentIds(config)) {
          const search = resolveMemorySearchSourceConfig(config, id);
          const workspace = api.runtime.agent.resolveAgentWorkspaceDir(config, id);
          const files = await listWorkspaceMemoryFiles(
            workspace,
            search.extraPaths,
            search.multimodal,
            undefined,
            search.excludePaths,
          );
          if (files.some((file) => !file.toLowerCase().endsWith(".md"))) {
            respond(true, { blocked: "notes" });
            return;
          }
        }
        await api.runtime.config.mutateConfigFile({
          baseHash: snapshot.hash,
          afterWrite: { mode: "auto" },
          mutate(draft) {
            draft.plugins ??= {};
            const plugins = draft.plugins;
            plugins.entries ??= {};
            plugins.entries.knowledge ??= {};
            const knowledge = plugins.entries.knowledge;
            knowledge.config ??= {};
            const settings = knowledge.config;
            if (
              normalizePluginsConfig(plugins).slots.memory !== api.id ||
              plugins.deny?.includes("knowledge") ||
              knowledge.enabled === false ||
              settings.writesEnabled === false ||
              settings.operatorRead === false
            ) {
              throw new Error("Knowledge isn’t available.");
            }
            plugins.slots ??= {};
            plugins.slots.memory = "knowledge";
            settings.memoryImportId = randomUUID();
          },
        });
        respond(true, { blocked: null });
      },
      { scope: "operator.admin" },
    );
    let previousIndexConfig: OpenClawConfig | undefined;
    api.registerReload({ hotPrefixes: ["bindings"] });
    api.registerService({
      id: "memory-core-index",
      reload: {
        configPrefixes: [
          "memory.search",
          "agents",
          "models.providers",
          "session.dmScope",
          "tools.allow",
          "tools.alsoAllow",
          "tools.deny",
          "tools.profile",
          "tools.sandbox.tools",
          "bindings",
          "plugins.entries.active-memory",
          "plugins.entries.voice-call",
        ],
      },
      async start({ config, logger }) {
        const configured = listAgentIds(config);
        const agentIds = retainMemoryIndexingAgents(configured);
        if (previousIndexConfig) {
          for (const agentId of configured) {
            if (
              !agentIds.includes(agentId) &&
              !(await shouldIndexSessions(previousIndexConfig, agentId)) &&
              (await shouldIndexSessions(config, agentId))
            ) {
              agentIds.push(agentId);
            }
          }
        }
        previousIndexConfig = config;
        if (agentIds.length === 0) {
          return;
        }
        const activate = async () => {
          await Promise.all(
            agentIds.map(async (agentId) => {
              const { error } = await memoryRuntime
                .getMemorySearchManager({ cfg: config, agentId })
                .catch((cause: unknown) => ({ error: String(cause) }));
              if (error) {
                logger.warn(`memory-core: index startup failed for ${agentId}: ${error}`);
              }
            }),
          );
        };
        indexStartup = api.lifecycle.runInBackgroundContext
          ? api.lifecycle.runInBackgroundContext(activate)
          : activate();
        void indexStartup.catch(() => {});
      },
      stop: () => stopIndex(() => memoryRuntime.closeAllMemorySearchManagers?.()),
    });
    api.registerMemoryCapability({
      recallToolNames: ["memory_search", "memory_get"],
      toolNamesForAgent: (params) =>
        resolveMemoryToolContext(params)
          ? [MEMORY_SEARCH_TOOL_CONTRACT.name, MEMORY_GET_TOOL_CONTRACT.name]
          : [],
      deterministicRecallToolName: "memory_search",
      supportsPrivateTranscriptRecall: true,
      workspacePromptBuilder: buildMemoryFileInstructions,
      promptBuilder: (params) => {
        if (
          !params.availableTools.has("memory_search") &&
          !params.availableTools.has("memory_get")
        ) {
          return [];
        }
        const liveConfig = api.runtime.config?.current ? api.runtime.config.current() : api.config;
        const context = resolveMemoryToolContext({
          // SAFETY: Runtime config is host-validated and this resolver only reads the snapshot.
          config: liveConfig as OpenClawConfig,
          agentId: params.agentId,
          agentSessionKey: params.agentSessionKey,
        });
        return context ? buildMemoryPromptSection(params) : [];
      },
      flushPlanResolver: buildMemoryFlushPlan,
      runtime: memoryRuntime,
      publicArtifacts: {
        async listArtifacts(params) {
          const { listMemoryHostPublicArtifacts } =
            await import("openclaw/plugin-sdk/memory-host-core");
          return await listMemoryHostPublicArtifacts(params);
        },
      },
    });

    for (const contract of [MEMORY_SEARCH_TOOL_CONTRACT, MEMORY_GET_TOOL_CONTRACT]) {
      api.registerTool(
        (ctx) =>
          createLazyMemoryTool({
            options: resolveMemoryToolOptions(ctx, host),
            contract,
            load: (module, options) =>
              contract.name === "memory_search"
                ? module.createMemorySearchTool(options)
                : module.createMemoryGetTool(options),
          }),
        { names: [contract.name], workspaceAccess: "execute" },
      );
    }
  },
});
