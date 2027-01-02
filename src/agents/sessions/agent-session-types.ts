import type { ThinkLevel } from "../../auto-reply/thinking.js";
import type { ImageContent, Model } from "../../llm/types.js";
import type { Agent, AgentEvent, AgentMessage, ThinkingLevel } from "../runtime/index.js";
import type {
  ExtensionCommandContextActions,
  ExtensionErrorListener,
  ExtensionRunner,
  ExtensionUIContext,
  InputSource,
  ShutdownHandler,
  ToolDefinition,
} from "./extensions/index.js";
import type { ModelRegistry } from "./model-registry.js";
import type { ResourceLoader } from "./resource-loader.js";
import type { SessionManager } from "./session-manager.js";
import type { SettingsManager } from "./settings-manager.js";

// Cold checkpoints read the deferred tool catalog the active transport will declare.
export const agentSessionDeferredToolNames: unique symbol = Symbol(
  "openclaw.agent-session.deferred-tool-names",
);

export const agentSessionRunWarmCompaction: unique symbol = Symbol(
  "openclaw.agent-session.run-warm-compaction",
);

/** Shows a compaction as started while its request waits for a summary already being written. */
export const agentSessionAnnounceCompaction: unique symbol = Symbol(
  "openclaw.agent-session.announce-compaction",
);

export type AnnouncedCompaction = Disposable & { itemId: string; open: boolean };

export const agentSessionRecoverPreparedCompaction: unique symbol = Symbol(
  "openclaw.agent-session.recover-prepared-compaction",
);

type AgentSessionCompactionOutcome =
  | {
      status: "completed";
      tokensBefore: number;
      tokensAfter: number;
      willRetry: boolean;
      qualityDegraded?: true;
      summaryRefused?: true;
      historyDropped?: true;
    }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string }
  | { status: "aborted" };

type AgentSessionCompactionEndEvent = {
  type: "compaction_end";
  hooksHandled?: boolean;
  itemId?: string;
  reason: "manual" | "threshold" | "overflow" | "history_guard";
  outcome: AgentSessionCompactionOutcome;
};

export type AgentSessionEvent =
  | Exclude<AgentEvent, { type: "agent_end" }>
  | {
      type: "agent_end";
      messages: AgentMessage[];
      willRetry: boolean;
      assistantEntryId?: string;
    }
  | { type: "queue_update" }
  | { type: "agent_settled" }
  | { type: "agent_handoff" }
  | {
      type: "compaction_start";
      reason: "manual" | "threshold" | "overflow" | "history_guard";
      itemId?: string;
      hooksHandled?: boolean;
    }
  | { type: "session_info_changed"; name: string | undefined }
  | { type: "thinking_level_changed"; level: ThinkingLevel }
  | AgentSessionCompactionEndEvent
  | { type: "auto_retry_start" }
  | { type: "auto_retry_end" };

export type AgentSessionEventListener = (event: AgentSessionEvent) => unknown;
export type AgentSessionWriteSettlementRunner = <T>(run: () => Promise<T> | T) => Promise<T>;

export interface AgentSessionConfig {
  agent: Agent;
  systemPrompt: string;
  sessionManager: SessionManager;
  settingsManager: SettingsManager;
  cwd: string;
  resourceLoader: ResourceLoader;
  customTools?: ToolDefinition[];
  modelRegistry: ModelRegistry;
  allowedToolNames: string[];
  callableToolNames?: ReadonlySet<string>;
  extensionRunnerRef?: { current?: ExtensionRunner };
  withSessionWriteSettlement?: AgentSessionWriteSettlementRunner;
  preserveSignedThinkingBeforeCompaction?: boolean;
  rejectedCompactionRequests?: ReadonlyMap<string, Error>;
  resolveCompactionThinkingLevel?: (
    model: Model & { compactionThinkingDefault?: ThinkLevel },
  ) => ThinkingLevel;
}

export interface ExtensionBindings {
  uiContext?: ExtensionUIContext;
  commandContextActions?: ExtensionCommandContextActions;
  abortHandler?: () => void;
  shutdownHandler?: ShutdownHandler;
  onError?: ExtensionErrorListener;
}

export interface PromptOptions {
  expandPromptTemplates?: boolean;
  images?: ImageContent[];
  streamingBehavior?: "steer" | "followUp";
  source?: InputSource;
  preflightResult?: (success: boolean) => void;
  persistedUserIdempotencyKey?: string;
  replayPersistedInput?: boolean;
}
