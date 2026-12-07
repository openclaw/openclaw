import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import type { AgentSession } from "../../sessions/index.js";
import type { LlmBoundaryOptions } from "./attempt-llm-boundary.types.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export type EmbeddedAttemptSessionPreparationInput = {
  attempt: EmbeddedRunAttemptParams;
  activeContextEngine?: ContextEngine;
  agentDir: string;
  assertCurrent: () => void;
  effectiveCwd: string;
  effectiveWorkspace: string;
  onSessionManagerCreated: (sessionManager: ReturnType<typeof guardSessionManager>) => void;
  resolveActiveContextEnginePluginId: () => string | undefined;
  runAbortSignal: AbortSignal;
  sessionAgentId: string;
  sessionTarget: SessionTranscriptRuntimeTarget;
  withOwnedTranscriptWrite: <T>(operation: () => Promise<T> | T) => Promise<T>;
};

type SessionBoundaryAttempt = Pick<
  EmbeddedRunAttemptParams,
  | "config"
  | "inputProvenance"
  | "onUserMessagePersistenceInvalidated"
  | "operation"
  | "prompt"
  | "promptCacheKey"
  | "replayCurrentTranscript"
  | "sessionId"
  | "sessionKey"
  | "skipPreparedUserTurnMessage"
  | "suppressNextUserMessagePersistence"
  | "userTurnTranscriptRecorder"
>;

export type EmbeddedAttemptSessionBoundaryInput = {
  supportsTurnInstructionReferences?: boolean;
  abortSignal?: AbortSignal;
  activeSession: Pick<AgentSession, "agent" | "subscribe">;
  replayCompletedMoves?: boolean;
  attempt: SessionBoundaryAttempt;
  getUserTranscriptContexts: (
    runtimeMessages?: readonly AgentMessage[],
  ) => LlmBoundaryOptions["userTranscriptContexts"];
  isRawModelRun: boolean;
  preparedUserTurnMessage: PersistedUserTurnMessage | undefined;
  sessionManager: ReturnType<typeof guardSessionManager>;
  setActiveSessionSystemPrompt: (systemPrompt: string) => void;
};
