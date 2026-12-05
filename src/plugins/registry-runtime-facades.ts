import { createLazyRuntimeSurface } from "../shared/lazy-runtime.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import type { PluginRuntime } from "./runtime/types.js";
import type { PluginRegistrationMode } from "./types.js";

/** One namespace projection belongs to its runtime source, not the invocation reading it. */
function createRuntimeFacade<T extends { [K in keyof T]: (...args: never[]) => unknown }>(
  invoke: <TResult>(run: () => TResult) => TResult,
  methods: readonly (keyof T)[],
) {
  let cached: { source: T; value: T } | undefined;
  return (source: T): T => {
    if (cached && cached.source === source) {
      return cached.value;
    }
    const value = { ...source };
    for (const method of methods) {
      Object.defineProperty(value, method, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: (...args: unknown[]) => invoke(() => Reflect.apply(source[method], source, args)),
      });
    }
    cached = { source, value };
    return value;
  };
}

export function createScopedAgentRuntime(
  agent: PluginRuntime["agent"],
  invokeSelectedRuntime: <T>(run: () => T) => T,
  owned: Pick<PluginRuntime["agent"], "runCommandFromIngress" | "runEmbeddedAgent" | "session">,
): PluginRuntime["agent"] {
  const scopedAgent = Object.create(
    Object.getPrototypeOf(agent),
    Object.getOwnPropertyDescriptors(agent),
    // SAFETY: cloning the prototype and every own descriptor preserves the complete agent surface.
  ) as PluginRuntime["agent"];
  const overrides = {
    resolveThinkingDefault: (params: Parameters<typeof agent.resolveThinkingDefault>[0]) =>
      invokeSelectedRuntime(() => agent.resolveThinkingDefault(params)),
    resolveCliBackendDispatchEligibility: (
      params: Parameters<typeof agent.resolveCliBackendDispatchEligibility>[0],
    ) => invokeSelectedRuntime(() => agent.resolveCliBackendDispatchEligibility(params)),
    resolveCliBackendDispatchEligibilityAsync: (
      params: Parameters<typeof agent.resolveCliBackendDispatchEligibilityAsync>[0],
    ) => invokeSelectedRuntime(() => agent.resolveCliBackendDispatchEligibilityAsync(params)),
    resolveSessionCatalogCreateTarget: (
      params: Parameters<typeof agent.resolveSessionCatalogCreateTarget>[0],
    ) => invokeSelectedRuntime(() => agent.resolveSessionCatalogCreateTarget(params)),
    resolveThinkingPolicy: (params: Parameters<typeof agent.resolveThinkingPolicy>[0]) =>
      invokeSelectedRuntime(() => agent.resolveThinkingPolicy(params)),
    explainToolAvailability: (params: Parameters<typeof agent.explainToolAvailability>[0]) =>
      invokeSelectedRuntime(() => agent.explainToolAvailability(params)),
    ...owned,
  } satisfies Partial<PluginRuntime["agent"]>;
  Object.defineProperties(
    scopedAgent,
    Object.fromEntries(
      Object.entries(overrides).map(([key, value]) => [
        key,
        { configurable: true, enumerable: true, value },
      ]),
    ),
  );

  return scopedAgent;
}

export function isPluginRuntimeFacadeNamespace(
  facades: ReturnType<typeof createPluginRuntimeFacades>,
  prop: PropertyKey,
): prop is Exclude<keyof typeof facades, "mcp"> {
  return prop !== "mcp" && Object.hasOwn(facades, prop);
}

export function createPluginRuntimeFacades(
  invokeSelectedRuntime: <T>(run: () => T) => T,
  record: PluginRecord,
  currentRegistry: () => PluginRegistry,
  registrationMode: PluginRegistrationMode,
) {
  let mcp: PluginRuntime["mcp"];
  return {
    mcp() {
      if (!record.mcpServers || registrationMode !== "full") {
        return undefined;
      }
      if (!mcp) {
        const load = createLazyRuntimeSurface(
          () => import("./registry-runtime-mcp.js"),
          (module) => module.createPluginOwnedMcpRuntime(record, currentRegistry),
        );
        mcp = {
          listTools: async (...args) =>
            invokeSelectedRuntime(async () => (await load()).listTools(...args)),
          callTool: async (...args) =>
            invokeSelectedRuntime(async () => (await load()).callTool(...args)),
        };
      }
      return mcp;
    },
    media: createRuntimeFacade<PluginRuntime["media"]>(invokeSelectedRuntime, ["loadWebMedia"]),
    imageGeneration: createRuntimeFacade<PluginRuntime["imageGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    videoGeneration: createRuntimeFacade<PluginRuntime["videoGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    musicGeneration: createRuntimeFacade<PluginRuntime["musicGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    webSearch: createRuntimeFacade<PluginRuntime["webSearch"]>(invokeSelectedRuntime, [
      "listProviders",
      "listProvidersAsync",
      "search",
    ]),
    tts: createRuntimeFacade<PluginRuntime["tts"]>(invokeSelectedRuntime, [
      "prepareTtsRequest",
      "textToSpeech",
      "textToSpeechStream",
      "textToSpeechTelephony",
      "listVoices",
    ]),
    mediaUnderstanding: createRuntimeFacade<PluginRuntime["mediaUnderstanding"]>(
      invokeSelectedRuntime,
      [
        "resolveAudioInputBudget",
        "runFile",
        "describeImageFile",
        "describeImageFileWithModel",
        "extractStructuredWithModel",
        "describeVideoFile",
        "transcribeAudioFile",
      ],
    ),
    modelAuth: createRuntimeFacade<PluginRuntime["modelAuth"]>(invokeSelectedRuntime, [
      "ensureAuthProfileStore",
      "ensureAuthProfileStoreAsync",
      "isProviderApiKeyConfigured",
      "isProviderApiKeyConfiguredAsync",
      "getApiKeyForModel",
      "getRuntimeAuthForModel",
      "resolveApiKeyForProvider",
    ]),
    modelConfig: createRuntimeFacade<PluginRuntime["modelConfig"]>(invokeSelectedRuntime, [
      "resolveDefaultModelForAgent",
      "resolveAllowedModelRef",
    ]),
    sandbox: createRuntimeFacade<PluginRuntime["sandbox"]>(invokeSelectedRuntime, [
      "resolveWorkspaceAuthority",
      "prepareWorkspaceAuthority",
    ]),
  };
}
