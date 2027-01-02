import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import type { AgentSession } from "../../sessions/index.js";
import type { TranscriptPolicy } from "../../transcript-policy.types.js";
import type { LlmBoundaryOptions } from "./attempt-llm-boundary.types.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export type EmbeddedAttemptSessionPreparationInput = {
  attempt: EmbeddedRunAttemptParams;
  transcriptPolicy: TranscriptPolicy;
  activeContextEngine?: ContextEngine;
  agentDir: string;
  assertCurrent: () => void;
  effectiveCwd: string;
  effectiveWorkspace: string;
  onSessionManagerCreated: (sessionManager: ReturnType<typeof guardSessionManager>) => void;
  recordPrepWait?: EmbeddedAttemptSetup["recordPrepWait"];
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
  preserveSignedThinkingBeforeCompaction?: boolean;
  abortSignal?: AbortSignal;
  activeSession: Pick<AgentSession, "agent" | "subscribe">;
  historyGuard?: boolean;
  replayCompletedMoves?: boolean;
  attempt: SessionBoundaryAttempt;
  getSpawnWorkspaceGuidance?: () => string | undefined;
  getUserTranscriptContexts: () => LlmBoundaryOptions["userTranscriptContexts"];
  isRawModelRun: boolean;
  preparedUserTurnMessage: PersistedUserTurnMessage | undefined;
  recordPrepWait?: EmbeddedAttemptSetup["recordPrepWait"];
  sessionManager: ReturnType<typeof guardSessionManager>;
  setActiveSessionSystemPrompt: (systemPrompt: string) => void;
};
