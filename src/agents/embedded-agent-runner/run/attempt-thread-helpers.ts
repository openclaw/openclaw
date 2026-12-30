import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import type { isCacheTtlEligibleProvider } from "../cache-ttl.js";
import {
  persistToolResultProjections,
  type ToolResultPromptProjectionState,
} from "../session-prompt-state.js";

export function composeSystemPromptWithHookContext(params: {
  baseSystemPrompt?: string;
  prependSystemContext?: string;
  appendSystemContext?: string;
}): string | undefined {
  if (!params.prependSystemContext && !params.appendSystemContext) {
    return undefined;
  }
  return joinPresentTextSegments(
    [params.prependSystemContext, params.baseSystemPrompt, params.appendSystemContext],
    { trim: true },
  );
}

export function resolveAttemptSpawnWorkspaceDir(params: {
  sandbox?: {
    enabled?: boolean;
    workspaceAccess?: string;
  } | null;
  resolvedWorkspace: string;
}): string | undefined {
  return params.sandbox?.enabled && params.sandbox.workspaceAccess !== "rw"
    ? params.resolvedWorkspace
    : undefined;
}

export async function appendAttemptCacheTtlIfNeeded(params: {
  sessionManager: {
    appendCustomEntryAsync: (customType: string, data: unknown) => Promise<unknown>;
  };
  timedOutDuringCompaction: boolean;
  compactionOccurredThisAttempt: boolean;
  config?: OpenClawConfig;
  provider: string;
  modelId: string;
  modelApi?: string;
  modelRoute?: Parameters<typeof isCacheTtlEligibleProvider>[3];
  isCacheTtlEligibleProvider: typeof isCacheTtlEligibleProvider;
  toolResultPromptProjectionState: ToolResultPromptProjectionState;
}): Promise<void> {
  if (
    params.timedOutDuringCompaction ||
    params.compactionOccurredThisAttempt ||
    params.config?.agents?.defaults?.contextPruning?.mode !== "cache-ttl" ||
    !params.isCacheTtlEligibleProvider(
      params.provider,
      params.modelId,
      params.modelApi,
      params.modelRoute,
    )
  ) {
    return;
  }
  await persistToolResultProjections(
    params.toolResultPromptProjectionState,
    (customType, data) => params.sessionManager.appendCustomEntryAsync(customType, data),
    { timestamp: Date.now(), provider: params.provider, modelId: params.modelId },
  );
}
