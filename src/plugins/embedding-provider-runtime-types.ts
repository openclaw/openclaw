import type { EmbeddingUsage } from "../../packages/llm-core/src/usage-cost.js";

export const EMBEDDING_DEADLINE_CONTROL: unique symbol = Symbol.for(
  "openclaw.memory-search-deadline-control",
);

type EmbeddingDeadlineControlAction = "pause" | "resume";

export type EmbeddingDeadlineControl = {
  report: (action: EmbeddingDeadlineControlAction) => void;
  subscribe: (listener: (action: EmbeddingDeadlineControlAction) => void) => () => void;
};

export type EmbeddingDeadlineControlOptions = {
  [EMBEDDING_DEADLINE_CONTROL]?: EmbeddingDeadlineControl;
};

export type EmbeddingInput =
  | string
  | {
      text: string;
      parts?: Array<
        { type: "text"; text: string } | { type: "inline-data"; mimeType: string; data: string }
      >;
    };

export type { EmbeddingUsage } from "../../packages/llm-core/src/usage-cost.js";

export type EmbeddingProviderCallOptions = {
  signal?: AbortSignal;
  inputType?: "query" | "document" | "semantic" | "classification" | "clustering";
  queryInstructionApplied?: boolean;
  documentFormatApplied?: boolean;
  onUsage?: (usage: EmbeddingUsage | undefined) => void;
} & EmbeddingDeadlineControlOptions;

export type EmbeddingProviderRuntime = {
  id: string;
  cacheKeyData?: Record<string, unknown>;
  indexIdentityAliases?: Array<{
    model: string;
    cacheKeyData: Record<string, unknown>;
  }>;
  inlineQueryTimeoutMs?: number;
  inlineBatchTimeoutMs?: number;
  inlineIndexConcurrency?: number;
  /** Media accepted inline; only opt in to incremental expansion for identical text vectors. */
  inlineMedia?: { mimeTypes: readonly string[]; preservesTextEmbeddings: boolean };
} & Partial<EmbeddingProviderBatchRuntime>;

export type EmbeddingProviderIndexIdentity = {
  model: string;
  cacheKeyData: Record<string, unknown>;
  aliases?: Array<{
    model: string;
    cacheKeyData: Record<string, unknown>;
  }>;
};

export type EmbeddingProvider = {
  weightsSha256?: string;
  weightsChanged?: AbortSignal;
  id: string;
  model: string;
  dimensions?: number;
  maxInputTokens?: number;
  maxInputsPerRequest?: number;
  embed: (input: EmbeddingInput, options?: EmbeddingProviderCallOptions) => Promise<number[]>;
  embedBatch: (
    inputs: EmbeddingInput[],
    options?: EmbeddingProviderCallOptions,
  ) => Promise<number[][]>;
  close?: () => Promise<void> | void;
};

export type EmbeddingBatchChunk = {
  text: string;
};

export type EmbeddingBatchOptions = {
  signal?: AbortSignal;
  agentId: string;
  chunks: EmbeddingBatchChunk[];
  documentFormatApplied?: boolean;
  wait: boolean;
  concurrency: number;
  pollIntervalMs: number;
  timeoutMs: number;
  debug: (message: string, data?: Record<string, unknown>) => void;
};

export type EmbeddingProviderBatchRuntime = {
  batchEmbed: (options: EmbeddingBatchOptions) => Promise<number[][] | null>;
  sourceWideBatchEmbed?: boolean;
};
