import type { z } from "zod";
import type {
  ChannelPreviewStreamingConfigSchema,
  ChannelStreamingProgressSchema,
  ChannelThreadBindingsSchema,
  UnifiedStreamingModeSchema,
} from "./zod-schema.channel-messaging-common.js";
import type {
  BlockStreamingChunkSchema,
  BlockStreamingCoalesceSchema,
  ChannelDeliveryStreamingConfigSchema,
  ChannelStreamingBlockSchema,
  ContextVisibilityModeSchema,
  DmPolicySchema,
  GroupPolicySchema,
  HumanDelaySchema,
  IdentitySchema,
  MarkdownConfigSchema,
  ReplyToModeSchema,
  TextChunkModeSchema,
  TypingModeSchema,
} from "./zod-schema.core.js";
import type { DiagnosticsConfigSchema, LoggingConfigSchema } from "./zod-schema.logging.js";
import type { SessionSchema } from "./zod-schema.session-config.js";

export type TypingMode = z.input<typeof TypingModeSchema>;
export type SessionScope = NonNullable<SessionConfig["scope"]>;
export type DmScope = NonNullable<SessionConfig["dmScope"]>;
export type GroupScope = NonNullable<SessionConfig["groupScope"]>;
export type ReplyToMode = z.input<typeof ReplyToModeSchema>;
export type GroupPolicy = z.input<typeof GroupPolicySchema>;
export type DmPolicy = z.input<typeof DmPolicySchema>;
export type ContextVisibilityMode = z.input<typeof ContextVisibilityModeSchema>;
export type TextChunkMode = z.input<typeof TextChunkModeSchema>;
export type StreamingMode = z.input<typeof UnifiedStreamingModeSchema>;
export type ChannelStreamingCommandTextMode = NonNullable<
  z.input<typeof ChannelStreamingProgressSchema>["commandText"]
>;

export type BlockStreamingCoalesceConfig = z.input<typeof BlockStreamingCoalesceSchema>;
export type BlockStreamingChunkConfig = z.input<typeof BlockStreamingChunkSchema>;
export type ChannelStreamingProgressConfig = z.input<typeof ChannelStreamingProgressSchema>;
export type ChannelStreamingBlockConfig = z.input<typeof ChannelStreamingBlockSchema>;

type SchemaChannelStreamingConfig = z.input<typeof ChannelPreviewStreamingConfigSchema>;

export type ChannelStreamingConfig<
  TProgress extends ChannelStreamingProgressConfig = ChannelStreamingProgressConfig,
> = Omit<SchemaChannelStreamingConfig, "progress"> & {
  nativeTransport?: boolean;
  progress?: TProgress;
};

export type ChannelDeliveryStreamingConfig = z.input<typeof ChannelDeliveryStreamingConfigSchema>;

export type ChannelPreviewStreamingConfig = SchemaChannelStreamingConfig;

export type MarkdownConfig = NonNullable<z.input<typeof MarkdownConfigSchema>>;
export type MarkdownTableMode = NonNullable<MarkdownConfig["tables"]>;
export type HumanDelayConfig = z.input<typeof HumanDelaySchema>;

type SessionSchemaInput = NonNullable<z.input<typeof SessionSchema>>;

export type SessionResetConfig = NonNullable<SessionSchemaInput["reset"]>;
export type SessionResetMode = NonNullable<SessionResetConfig["mode"]>;

export type SessionThreadBindingsConfig = z.input<typeof ChannelThreadBindingsSchema>;

export type SessionConfig = SessionSchemaInput;

export type SessionMaintenanceConfig = NonNullable<SessionSchemaInput["maintenance"]>;
export type SessionMaintenanceMode = NonNullable<SessionMaintenanceConfig["mode"]>;

export type AgentElevatedAllowFromConfig = Partial<Record<string, Array<string | number>>>;

export type IdentityConfig = NonNullable<z.input<typeof IdentitySchema>>;

export type LoggingConfig = NonNullable<z.input<typeof LoggingConfigSchema>>;

export type DiagnosticsConfig = NonNullable<z.input<typeof DiagnosticsConfigSchema>>;

export type AuditConfig = NonNullable<LoggingConfig["audit"]>;
