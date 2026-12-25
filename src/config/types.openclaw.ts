import type { z } from "zod";
import type { TranscriptsConfig } from "../transcripts/config.js";
import type { ConfigIncludeOwnership } from "./includes.js";
import type { AcpConfig } from "./types.acp.js";
import type { AgentBinding, AgentsConfig } from "./types.agents.js";
import type { AuditConfig } from "./types.base.js";
import type { BrowserConfig } from "./types.browser.js";
import type { ChannelsConfig } from "./types.channels.js";
import type { CronConfig } from "./types.cron.js";
import type { GatewayConfig } from "./types.gateway.js";
import type { HooksConfig } from "./types.hooks.js";
import type { McpConfig } from "./types.mcp.js";
import type { MemoryConfig } from "./types.memory.js";
import type { BroadcastConfig, CommandsConfig, MessagesConfig } from "./types.messages.js";
import type { ModelsConfig, ModelsConfigInput } from "./types.models.js";
import type { NodeHostConfig } from "./types.node-host.js";
import type { PluginsConfig } from "./types.plugins.js";
import type { SkillsConfig } from "./types.skills.js";
import type { ToolsConfig } from "./types.tools.js";
import type { TtsConfig } from "./types.tts.js";
import type { ProxyConfig } from "./zod-schema.proxy.js";
import type { OpenClawSchemaShape } from "./zod-schema.root-shape.js";
import type { SecuritySchema } from "./zod-schema.root-support.js";

export type SecurityConfig = NonNullable<z.input<typeof SecuritySchema>>;
export type SecurityAuditSuppression = NonNullable<
  NonNullable<SecurityConfig["audit"]>["suppressions"]
>[number];

export type SurfaceConfigEntry = NonNullable<z.input<typeof OpenClawSchemaShape.surfaces>>[string];

type SchemaConfig = {
  [K in keyof typeof OpenClawSchemaShape]?: NonNullable<z.input<(typeof OpenClawSchemaShape)[K]>>;
};

type ConfigAuthoringOverrides = {
  /** @deprecated Doctor-only legacy input. */
  audit?: AuditConfig;
  acp?: AcpConfig;
  env?: {
    shellEnv?: {
      enabled?: boolean;
      timeoutMs?: number;
    };
    vars?: Record<string, string>;
    [key: string]:
      | string
      | Record<string, string>
      | { enabled?: boolean; timeoutMs?: number }
      | undefined;
  };
  browser?: BrowserConfig;
  skills?: SkillsConfig;
  plugins?: PluginsConfig;
  models?: ModelsConfig;
  nodeHost?: NodeHostConfig;
  agents?: AgentsConfig;
  tools?: ToolsConfig;
  bindings?: AgentBinding[];
  broadcast?: BroadcastConfig;
  messages?: MessagesConfig;
  tts?: TtsConfig;
  commands?: CommandsConfig;
  channels?: ChannelsConfig;
  cron?: CronConfig;
  transcripts?: TranscriptsConfig;
  hooks?: HooksConfig;
  gateway?: GatewayConfig;
  memory?: MemoryConfig;
  mcp?: McpConfig;
  proxy?: ProxyConfig;
};

export type OpenClawConfig = Omit<SchemaConfig, keyof ConfigAuthoringOverrides> &
  ConfigAuthoringOverrides;

export type OpenClawConfigInput = Omit<OpenClawConfig, "models"> & {
  models?: ModelsConfigInput;
};

declare const openClawConfigStateBrand: unique symbol;

type BrandedConfigState<TState extends string> = OpenClawConfig & {
  readonly [openClawConfigStateBrand]?: TState;
};

export type ResolvedSourceConfig = BrandedConfigState<"resolved-source">;
export type RuntimeConfig = BrandedConfigState<"runtime">;

export type ConfigValidationIssue = {
  errorCode?: string;
  fixHint?: string;
  code?: import("../plugins/manifest-types.js").PluginDiagnosticCode;
  source?: string;
  path: string;
  pathSegments?: Array<string | number>;
  unknownSettings?: { keys: readonly string[]; pluginId?: string };
  message: string;
  allowedValues?: string[];
  allowedValuesHiddenCount?: number;
};

export type LegacyConfigIssue = Pick<ConfigValidationIssue, "path" | "message"> & {
  reviewOnly?: true;
};

export type ConfigFileSnapshot = {
  path: string;
  includedPaths?: string[];
  includeProvenance?: readonly ConfigIncludeOwnership[];
  agentRosterIncludeOwned?: boolean;
  bindingsIncludeOwned?: boolean;
  exists: boolean;
  raw: string | null;
  parsed: unknown;
  authoredConfig?: OpenClawConfig;
  sourceConfigBeforeMigrations?: ResolvedSourceConfig;
  sourceConfig: ResolvedSourceConfig;
  resolved: ResolvedSourceConfig;
  valid: boolean;
  runtimeConfig: RuntimeConfig;
  /** @deprecated Prefer runtimeConfig. */
  config: RuntimeConfig;
  hash?: string;
  readError?: { code: string | null };
  issues: ConfigValidationIssue[];
  warnings: ConfigValidationIssue[];
  legacyIssues: LegacyConfigIssue[];
};
