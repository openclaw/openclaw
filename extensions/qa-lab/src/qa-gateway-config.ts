import { OPENCLAW_VERSION } from "openclaw/plugin-sdk/agent-harness-registration";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  normalizeStringEntries,
  normalizeUniqueStringEntries,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  remapModelRefForForcedRuntime,
  splitQaModelRef,
  type QaProviderMode,
} from "./model-selection.js";
import { resolveQaRuntimeModelPair } from "./model-selection.runtime.js";
import { getQaProvider, DEFAULT_QA_PROVIDER_MODE, defaultQaImageModel } from "./providers/index.js";
import { QA_FRONTIER_PROVIDER_IDS } from "./providers/live-frontier/catalog.js";
import {
  QA_SESSION_OBSERVER_HEADER,
  resolveQaSessionObserverUrl,
} from "./providers/shared/session-observer-registry.js";
import type { QaThinkingLevel } from "./qa-thinking.js";
import type { QaTransportGatewayConfig } from "./qa-transport.js";
import type { QaRuntimeSelection, RuntimeId } from "./runtime-id.js";

export { normalizeQaThinkingLevel, type QaThinkingLevel } from "./qa-thinking.js";

const DEFAULT_QA_CONTROL_UI_ALLOWED_ORIGINS: readonly string[] = [
  "http://127.0.0.1:18789",
  "http://localhost:18789",
  "http://127.0.0.1:43124",
  "http://localhost:43124",
];

export const QA_BASE_RUNTIME_PLUGIN_IDS = Object.freeze(["memory-core"]);
export const QA_CODEX_OPENAI_CATALOG_BASE_URL = "https://api.openai.com/v1";
const QA_LAB_PLUGIN_ID = "qa-lab";
const QA_DIRECT_FRONTIER_PLUGIN_IDS = new Set<string>(QA_FRONTIER_PROVIDER_IDS);

function buildQaModelSelection(primaryModel: string, alternateModel: string) {
  const fallbacks = alternateModel !== primaryModel ? [alternateModel] : undefined;
  return fallbacks ? { primary: primaryModel, fallbacks } : { primary: primaryModel };
}

export function buildQaGatewayConfig(params: {
  bind: "loopback" | "lan";
  gatewayPort: number;
  gatewayToken: string;
  providerBaseUrl?: string;
  mockSessionObserverUrl?: string;
  workspaceDir: string;
  stampCurrentVersion?: boolean;
  controlUiRoot?: string;
  controlUiAllowedOrigins?: string[];
  controlUiEnabled?: boolean;
  providerMode?: QaProviderMode;
  primaryModel?: string;
  alternateModel?: string;
  imageGenerationModel?: string | null;
  enabledProviderIds?: string[];
  enabledPluginIds?: string[];
  transportPluginIds?: readonly string[];
  transportConfig?: QaTransportGatewayConfig;
  liveProviderConfigs?: Record<string, ModelProviderConfig>;
  fastMode?: boolean;
  thinkingDefault?: QaThinkingLevel;
  forcedRuntime?: RuntimeId;
  runtimeSelection?: QaRuntimeSelection;
}): OpenClawConfig {
  const providerBaseUrl = params.providerBaseUrl ?? "http://127.0.0.1:44080/v1";
  const mockSessionObserverUrl =
    params.mockSessionObserverUrl ?? resolveQaSessionObserverUrl(providerBaseUrl);
  const provider = getQaProvider(params.providerMode ?? DEFAULT_QA_PROVIDER_MODE);
  const providerMode = provider.mode;
  const usesCodexMockAppServer = params.forcedRuntime === "codex" && providerMode === "mock-openai";
  const { primaryModel: normalizedPrimaryModel, alternateModel: normalizedAlternateModel } =
    resolveQaRuntimeModelPair({
      providerMode,
      primaryModel: params.primaryModel,
      alternateModel: params.alternateModel,
    });
  const remapModel = (modelRef: string) =>
    remapModelRefForForcedRuntime({ modelRef, providerMode, forcedRuntime: params.forcedRuntime });
  const primaryModel = remapModel(normalizedPrimaryModel);
  const alternateModel = remapModel(normalizedAlternateModel);
  const modelProviderIds = [primaryModel, alternateModel]
    .map((ref) => splitQaModelRef(ref)?.provider)
    .filter((providerValue): providerValue is string => Boolean(providerValue));
  const imageGenerationModelRef =
    params.imageGenerationModel !== undefined
      ? params.imageGenerationModel
      : modelProviderIds.includes("openai")
        ? defaultQaImageModel(provider.kind)
        : null;
  const selectedProviderIds =
    provider.kind === "live" || usesCodexMockAppServer
      ? [
          ...new Set(
            [...(params.enabledProviderIds ?? []), ...modelProviderIds, imageGenerationModelRef]
              .map((value) =>
                typeof value === "string" ? (splitQaModelRef(value)?.provider ?? value) : null,
              )
              .filter((providerLocal): providerLocal is string => Boolean(providerLocal)),
          ),
        ]
      : [];
  const configuredPluginIds = normalizeUniqueStringEntries(params.enabledPluginIds);
  const inferredProviderPluginIds = selectedProviderIds.filter((providerId) =>
    QA_DIRECT_FRONTIER_PLUGIN_IDS.has(providerId),
  );
  const providerSelectedPluginIds = usesCodexMockAppServer
    ? uniqueStrings([...configuredPluginIds, ...selectedProviderIds])
    : provider.kind === "live"
      ? uniqueStrings([...configuredPluginIds, ...inferredProviderPluginIds])
      : configuredPluginIds;
  const selectedPluginIds =
    params.forcedRuntime === "codex"
      ? uniqueStrings([...providerSelectedPluginIds, "codex"])
      : providerSelectedPluginIds;
  const transportPluginIds = normalizeStringEntries(uniqueStrings(params.transportPluginIds ?? []));
  const pluginEntries = Object.fromEntries(
    selectedPluginIds.map((pluginId) => [
      pluginId,
      pluginId === "acpx"
        ? {
            enabled: true,
            config: { pluginToolsMcpBridge: true, openClawToolsMcpBridge: true },
          }
        : params.forcedRuntime === "codex" && pluginId === "codex"
          ? {
              enabled: true,
              config: {
                appServer: {
                  sandbox: "workspace-write",
                  ...(params.fastMode === true ? { serviceTier: "priority" } : {}),
                },
              },
            }
          : { enabled: true },
    ]),
  );
  const transportPluginEntries = Object.fromEntries(
    transportPluginIds.map((pluginId) => [pluginId, { enabled: true }]),
  );
  const allowedPlugins = [
    ...new Set([
      ...QA_BASE_RUNTIME_PLUGIN_IDS,
      QA_LAB_PLUGIN_ID,
      ...selectedPluginIds,
      ...transportPluginIds,
    ]),
  ];
  const resolveModelEntry = (modelRef: string) => {
    const runtimePolicy =
      params.runtimeSelection === "configured" && params.forcedRuntime
        ? { agentRuntime: { id: params.forcedRuntime } }
        : {};
    if (params.forcedRuntime === "codex") {
      return runtimePolicy;
    }
    return {
      ...runtimePolicy,
      params: provider.resolveModelParams({
        modelRef,
        fastMode: params.fastMode,
        thinkingDefault: params.thinkingDefault,
      }),
    };
  };
  const allowedOrigins = uniqueStrings([
    ...DEFAULT_QA_CONTROL_UI_ALLOWED_ORIGINS,
    ...normalizeStringEntries(params.controlUiAllowedOrigins),
  ]);
  const providerGatewayModels = provider.buildGatewayModels({
    providerBaseUrl,
    primaryModel,
    alternateModel,
    liveProviderConfigs: params.liveProviderConfigs,
  });
  const codexMockOpenAiCatalog = providerGatewayModels?.providers.openai;
  const gatewayModels: ReturnType<typeof provider.buildGatewayModels> =
    usesCodexMockAppServer && codexMockOpenAiCatalog
      ? {
          mode: "replace" as const,
          providers: {
            openai: {
              ...codexMockOpenAiCatalog,
              baseUrl: QA_CODEX_OPENAI_CATALOG_BASE_URL,
              request: undefined,
              models: codexMockOpenAiCatalog.models.map(({ compat: _compat, ...model }) => model),
            },
          },
        }
      : providerGatewayModels;
  const mockProvider = gatewayModels?.providers["mock-openai"];
  if (mockSessionObserverUrl && mockProvider) {
    mockProvider.request = {
      ...mockProvider.request,
      headers: {
        ...mockProvider.request?.headers,
        [QA_SESSION_OBSERVER_HEADER]: mockSessionObserverUrl,
      },
    };
  }
  const mockMemorySearch =
    provider.kind === "mock"
      ? {
          provider: "openai-compatible",
          model: "text-embedding-3-small",
          remote: {
            baseUrl: providerBaseUrl,
            apiKey: "test",
          },
        }
      : {};

  return {
    ...(params.stampCurrentVersion === false
      ? {}
      : { meta: { lastTouchedVersion: OPENCLAW_VERSION } }),
    logging: {
      file: `${params.workspaceDir}/logs/openclaw-YYYY-MM-DD.log`,
    },
    memory: {
      search: {
        ...mockMemorySearch,
      },
    },
    plugins: {
      allow: allowedPlugins,
      slots: {
        memory: "memory-core",
      },
      entries: {
        "memory-core": {
          enabled: true,
        },
        [QA_LAB_PLUGIN_ID]: {
          enabled: true,
        },
        ...pluginEntries,
        ...transportPluginEntries,
      },
    },
    agents: {
      defaults: {
        workspace: params.workspaceDir,
        model: buildQaModelSelection(primaryModel, alternateModel),
        ...(imageGenerationModelRef
          ? {
              mediaModels: {
                image: { primary: imageGenerationModelRef },
              },
            }
          : {}),
        ...(params.thinkingDefault ? { thinkingDefault: params.thinkingDefault } : {}),
        models: {
          [primaryModel]: resolveModelEntry(primaryModel),
          [alternateModel]: resolveModelEntry(alternateModel),
        },
        modelPolicy: { allow: uniqueStrings([primaryModel, alternateModel]) },
        subagents: {
          allowAgents: ["*"],
          maxConcurrent: 2,
        },
      },
      entries: {
        qa: {
          model: buildQaModelSelection(primaryModel, alternateModel),
          ...(params.forcedRuntime === "codex" && params.fastMode !== undefined
            ? { fastModeDefault: params.fastMode }
            : {}),
          identity: {
            name: "C-3PO QA",
            theme: "Flustered Protocol Droid",
            emoji: "🤖",
            avatar: "avatars/c3po.png",
          },
          subagents: {
            allowAgents: ["*"],
          },
          tools: {
            profile: "coding",
          },
        },
      },
    },
    tools: {
      profile: "coding",
    },
    ...(transportPluginIds.includes("qa-channel")
      ? {
          commands: {
            allowFrom: { "qa-channel": ["*"] },
            ownerAllowFrom: ["qa-channel:qa-operator", "qa-channel:dm:qa-operator"],
          },
        }
      : {}),
    ...(gatewayModels
      ? {
          models: {
            mode: gatewayModels.mode,
            providers: gatewayModels.providers,
          },
        }
      : {}),
    gateway: {
      mode: "local",
      bind: params.bind,
      port: params.gatewayPort,
      auth: {
        mode: "token",
        token: params.gatewayToken,
      },
      controlUi: {
        enabled: params.controlUiEnabled ?? true,
        ...((params.controlUiEnabled ?? true) && params.controlUiRoot
          ? { root: params.controlUiRoot }
          : {}),
        ...((params.controlUiEnabled ?? true)
          ? {
              allowedOrigins,
            }
          : {}),
      },
    },
    discovery: {
      mdns: {
        mode: "off",
      },
    },
    ...(params.transportConfig?.channels ? { channels: params.transportConfig.channels } : {}),
    ...(params.transportConfig?.messages ? { messages: params.transportConfig.messages } : {}),
  } satisfies OpenClawConfig;
}
