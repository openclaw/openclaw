import type { DiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import type { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import type { ToolSearchCatalogRef } from "../../tool-search-types.js";
import type { ToolSearchCatalogToolExecutor } from "../../tool-search.js";
import type { EmbeddedAgentQueueHandle } from "../runs.js";
import type { AttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import type { prepareEmbeddedAttemptAgentSession } from "./attempt-session-prepare.js";
import type { createEmbeddedAttemptDeferredLifecycleOwner } from "./deferred-lifecycle-owner.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import type { EmbeddedRunAttemptParams, StreamRunState } from "./types.js";

export type PrepareEmbeddedAttemptStreamInput = {
  attempt: EmbeddedRunAttemptInternalParams;
  supportsNativeAudio?: boolean;
  toolSearchCatalogRef?: ToolSearchCatalogRef;
  agentSession: Pick<
    Awaited<ReturnType<typeof prepareEmbeddedAttemptAgentSession>>,
    | "activeSession"
    | "hookRunner"
    | "clientToolCallSlots"
    | "hasDeliveredSourceReply"
    | "markSourceReplyDelivered"
    | "builtinToolNames"
    | "coreBuiltinToolNames"
    | "replaySafeToolNames"
    | "codeModeExecToolNames"
    | "sourceReplyCapableToolNames"
    | "sideEffectToolOwners"
    | "trustedLocalMediaToolNames"
  > & {
    toolUsageIdsByName?: ReadonlyMap<string, string>;
  };
  applyPermissionMode?: (
    mode: NonNullable<EmbeddedRunAttemptParams["permissionMode"]> | null,
    revokeApprovals: () => void,
  ) => Promise<void>;
  onModelUsage?: Parameters<typeof subscribeEmbeddedAgentSession>[0]["onModelUsage"];
  getUserTranscriptContexts?: Parameters<
    typeof subscribeEmbeddedAgentSession
  >[0]["getUserTranscriptContexts"];
  runtimeChannel?: string;
  offersReminders?: boolean;
  hookAgentId: string;
  diagnosticTrace: DiagnosticTraceContext;
  nestedToolActivityState: AttemptNestedToolActivityState;
  isReplaySafeTool: (tool: Parameters<ToolSearchCatalogToolExecutor>[0]["tool"]) => boolean;
  runAbortController: AbortController;
  abortRun: (isTimeout?: boolean, reason?: unknown) => void;
  markExternalAbort: () => void;
  background?: {
    available: () => boolean;
    backgroundShellWriter: () =>
      | ((background: boolean, replyToId?: string) => Promise<void>)
      | undefined;
  };
  recoverStalledModelCall?: () => boolean;
  getRunState: () => StreamRunState;
  onBlockReply: EmbeddedRunAttemptParams["onBlockReply"];
  onBlockReplyFlush: EmbeddedRunAttemptParams["onBlockReplyFlush"];
  diagnosticOwner: DiagnosticEmbeddedRunOwner;
  trajectoryRecorder?: Parameters<
    typeof createEmbeddedAttemptDeferredLifecycleOwner
  >[0]["trajectoryRecorder"];
};

export type AttemptStreamQueueHandle = EmbeddedAgentQueueHandle & {
  kind: "embedded";
  cancel: (reason?: "user_abort" | "restart" | "superseded") => void;
};
