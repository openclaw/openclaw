import type { z } from "zod";
import type { SafeBinProfileFixture } from "../infra/exec-safe-bin-policy.js";
import type { AgentElevatedAllowFromConfig } from "./types.base.js";
import type { ConfiguredProviderRequest } from "./types.provider-request.js";
import type {
  AgentEntrySchema,
  ToolsSchema,
  ToolPolicySchema,
} from "./zod-schema.agent-runtime.js";
type SchemaAgentToolsConfig = NonNullable<z.input<typeof AgentEntrySchema>["tools"]>;
type SchemaToolsConfig = NonNullable<z.input<typeof ToolsSchema>>;
type ParsedToolsConfig = NonNullable<z.output<typeof ToolsSchema>>;
type SchemaMediaConfig = NonNullable<SchemaToolsConfig["media"]>;
type SchemaAudioConfig = NonNullable<SchemaMediaConfig["audio"]>;

export type { MemorySearchConfig } from "./types.memory.js";

export type MediaUnderstandingScopeConfig = NonNullable<SchemaAudioConfig["scope"]>;

export type MediaUnderstandingCapability = "image" | "audio" | "video";

export type MediaUnderstandingAttachmentsConfig = NonNullable<SchemaAudioConfig["attachments"]>;

export type MediaUnderstandingModelConfig = Omit<
  NonNullable<NonNullable<SchemaMediaConfig["models"]>[number]>,
  "request"
> & { request?: ConfiguredProviderRequest };

export type MediaUnderstandingConfig = Omit<SchemaAudioConfig, "scope" | "request"> & {
  scope?: MediaUnderstandingScopeConfig;
  request?: ConfiguredProviderRequest;
  models?: MediaUnderstandingModelConfig[];
};

export type MediaUnderstandingCapabilityConfig = Omit<MediaUnderstandingConfig, "models">;

export type LinkModelConfig = NonNullable<
  NonNullable<NonNullable<SchemaToolsConfig["links"]>["models"]>[number]
>;

export type LinkToolsConfig = Omit<NonNullable<SchemaToolsConfig["links"]>, "scope"> & {
  scope?: MediaUnderstandingScopeConfig;
};

export type MediaToolsConfig = {
  remoteProxyUrl?: SchemaMediaConfig["remoteProxyUrl"];
  models?: MediaUnderstandingModelConfig[];
  concurrency?: number;
  image?: MediaUnderstandingCapabilityConfig;
  audio?: MediaUnderstandingCapabilityConfig;
  video?: MediaUnderstandingCapabilityConfig;
};

export type ToolProfileId = NonNullable<SchemaToolsConfig["profile"]>;

export type ToolLoopDetectionConfig = NonNullable<SchemaToolsConfig["loopDetection"]>;

export type ToolSearchConfig = NonNullable<SchemaToolsConfig["toolSearch"]>;
export type ToolSearchSelector = NonNullable<Exclude<ToolSearchConfig, boolean>["include"]>[number];

export type CodeModeConfig = NonNullable<SchemaToolsConfig["codeMode"]>;

export type ToolAllowDenyPolicyConfig = NonNullable<z.input<typeof ToolPolicySchema>>;

export type ToolPolicyConfig = ToolAllowDenyPolicyConfig & {
  profile?: ToolProfileId;
  exec?: { mode?: ExecToolConfig["mode"] };
};

export type GroupToolPolicyConfig = ToolAllowDenyPolicyConfig;

export const TOOLS_BY_SENDER_KEY_TYPES = ["channel", "id", "e164", "username", "name"] as const;
export type ToolsBySenderKeyType = (typeof TOOLS_BY_SENDER_KEY_TYPES)[number];

export function parseToolsBySenderTypedKey(
  rawKey: string,
): { type: ToolsBySenderKeyType; value: string } | undefined {
  const trimmed = rawKey.trim();
  const lowered = trimmed.toLowerCase();
  for (const type of TOOLS_BY_SENDER_KEY_TYPES) {
    const prefix = `${type}:`;
    if (!lowered.startsWith(prefix)) {
      continue;
    }
    return {
      type,
      value: trimmed.slice(prefix.length),
    };
  }
  return undefined;
}

export type GroupToolPolicyBySenderConfig = Record<string, GroupToolPolicyConfig>;

type WithExecProfiles<T> = Omit<NonNullable<T>, "safeBinProfiles"> & {
  safeBinProfiles?: Record<string, SafeBinProfileFixture>;
};

export type ExecToolConfig = WithExecProfiles<SchemaToolsConfig["exec"]>;

export type GitHubToolIdentityConfig = NonNullable<SchemaToolsConfig["github"]>;

export type AgentToolsConfig = Omit<
  SchemaAgentToolsConfig,
  "toolsBySender" | "exec" | "elevated"
> & {
  toolsBySender?: GroupToolPolicyBySenderConfig;
  exec?: WithExecProfiles<SchemaAgentToolsConfig["exec"]>;
  elevated?: {
    enabled?: boolean;
    allowFrom?: AgentElevatedAllowFromConfig;
  };
};

export type ToolsConfig = Omit<
  SchemaToolsConfig,
  "toolsBySender" | "media" | "web" | "exec" | "elevated" | "links"
> & {
  toolsBySender?: GroupToolPolicyBySenderConfig;
  media?: MediaToolsConfig;
  exec?: ExecToolConfig;
  elevated?: AgentToolsConfig["elevated"];
  links?: LinkToolsConfig;
  web?: NonNullable<ParsedToolsConfig["web"]>;
};

export type MessageToolsConfig = NonNullable<SchemaToolsConfig["message"]>;

export type GatewayToolPolicyConfig = NonNullable<SchemaToolsConfig["gatewayPolicy"]>;
