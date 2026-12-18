import type { ModelCatalogCompatConfig } from "@openclaw/model-catalog-core/model-catalog-types";
import { z } from "zod";
import type {
  OpenAICompletionsCompat,
  OpenRouterRouting,
  VercelGatewayRouting,
} from "../llm/types.js";
import { MODEL_THINKING_FORMATS } from "./model-config-vocabulary.js";

const RoutingPercentileCutoffsSchema = z.strictObject({
  p50: z.number().optional(),
  p75: z.number().optional(),
  p90: z.number().optional(),
  p99: z.number().optional(),
});

const OpenRouterRoutingSchema = z.strictObject({
  allow_fallbacks: z.boolean().optional(),
  require_parameters: z.boolean().optional(),
  data_collection: z.enum(["deny", "allow"]).optional(),
  zdr: z.boolean().optional(),
  enforce_distillable_text: z.boolean().optional(),
  order: z.array(z.string()).optional(),
  only: z.array(z.string()).optional(),
  ignore: z.array(z.string()).optional(),
  quantizations: z.array(z.string()).optional(),
  sort: z
    .union([
      z.string(),
      z.strictObject({
        by: z.string().optional(),
        partition: z.string().nullable().optional(),
      }),
    ])
    .optional(),
  max_price: z
    .strictObject({
      prompt: z.union([z.number(), z.string()]).optional(),
      completion: z.union([z.number(), z.string()]).optional(),
      image: z.union([z.number(), z.string()]).optional(),
      audio: z.union([z.number(), z.string()]).optional(),
      request: z.union([z.number(), z.string()]).optional(),
    })
    .optional(),
  preferred_min_throughput: z.union([z.number(), RoutingPercentileCutoffsSchema]).optional(),
  preferred_max_latency: z.union([z.number(), RoutingPercentileCutoffsSchema]).optional(),
} satisfies Record<keyof OpenRouterRouting, z.ZodType>);

const VercelGatewayRoutingSchema = z.strictObject({
  only: z.array(z.string()).optional(),
  order: z.array(z.string()).optional(),
} satisfies Record<keyof VercelGatewayRouting, z.ZodType>);

export const ModelCompatSchema = z
  .strictObject({
    supportsStore: z.boolean().optional(),
    supportsPromptCacheKey: z.boolean().optional(),
    supportsResponsesContinuation: z.boolean().optional(),
    supportsDeveloperRole: z.boolean().optional(),
    supportsReasoningEffort: z.boolean().optional(),
    supportsTemperature: z.boolean().optional(),
    supportsInstructions: z.boolean().optional(),
    cachesInstructions: z.boolean().optional(),
    supportsUsageInStreaming: z.boolean().optional(),
    supportsTools: z.boolean().optional(),
    codeMode: z.enum(["preferred", "capable"]).optional(),
    supportsStrictMode: z.boolean().optional(),
    supportsJsonSchemaResponseFormat: z.boolean().optional(),
    requiresStringContent: z.boolean().optional(),
    strictMessageKeys: z.boolean().optional(),
    visibleReasoningDetailTypes: z.array(z.string().min(1)).optional(),
    supportedReasoningEfforts: z.array(z.string().min(1)).optional(),
    reasoningEffortMap: z.record(z.string().min(1), z.string().min(1)).optional(),
    defaultThinkingLevel: z.string().min(1).optional(),
    thinkingLevels: z.array(z.string().min(1)).optional(),
    adaptiveThinking: z.boolean().optional(),
    thinkingRequired: z.boolean().optional(),
    thinkingLevelLabels: z.record(z.string().min(1), z.string().min(1)).optional(),
    maxTokensField: z
      .union([z.literal("max_completion_tokens"), z.literal("max_tokens")])
      .optional(),
    seedField: z.union([z.literal("seed"), z.literal("random_seed")]).optional(),
    emitsDsmlToolCalls: z.boolean().optional(),
    emitsReasoningInContent: z.boolean().optional(),
    requiresTypedUnionBranches: z.boolean().optional(),
    requiresNonEmptyUserOrAssistantMessage: z.boolean().optional(),
    thinkingFormat: z.enum(MODEL_THINKING_FORMATS).optional(),
    requiresToolResultName: z.boolean().optional(),
    requiresAssistantAfterToolResult: z.boolean().optional(),
    requiresThinkingAsText: z.boolean().optional(),
    requiresReasoningContentOnAssistantMessages: z.boolean().optional(),
    toolSchemaProfile: z.string().optional(),
    unsupportedToolSchemaKeywords: z.array(z.string().min(1)).optional(),
    toolCallArgumentsEncoding: z.string().optional(),
    requiresOpenAiAnthropicToolPayload: z.boolean().optional(),
    openRouterRouting: OpenRouterRoutingSchema.optional(),
    vercelGatewayRouting: VercelGatewayRoutingSchema.optional(),
    zaiToolStream: z.boolean().optional(),
    cacheControlFormat: z.literal("anthropic").optional(),
    cacheControlSystemOnly: z.boolean().optional(),
    cacheControlSharedSystem: z.boolean().optional(),
    sendSessionAffinityHeaders: z.boolean().optional(),
    sendSessionIdHeader: z.boolean().optional(),
    supportsEagerToolInputStreaming: z.boolean().optional(),
    supportsLongCacheRetention: z.boolean().optional(),
  } satisfies Record<
    Exclude<keyof ModelCatalogCompatConfig, "supportedServiceTiers" | "supportsTopP">,
    z.ZodType
  >)
  .optional();

export type ModelCompatConfig = Omit<
  NonNullable<z.input<typeof ModelCompatSchema>>,
  "openRouterRouting" | "vercelGatewayRouting"
> &
  Pick<OpenAICompletionsCompat, "openRouterRouting" | "vercelGatewayRouting">;
