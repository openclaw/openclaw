import fs from "node:fs/promises";
import path from "node:path";
import { emitAgentHarnessAttemptEvent } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  awaitAgentEndSideEffects,
  embeddedAgentLog,
  formatErrorMessage,
  projectAgentHarnessEndInputAuthors,
  runAgentEndSideEffectsAsync,
  runAgentCleanupStep,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { attemptTerminal, type EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import { codexWorkspaceDirCache } from "./workspace-dir-cache.js";

const CODEX_APP_SERVER_PROJECTED_CHARS_PER_TOKEN = 4;

export function shouldKeepCodexSharedAbortOpen(params: {
  trigger: CodexRunAttemptParams["trigger"];
  result: EmbeddedRunAttemptResult;
  attemptSucceeded: boolean;
  explicitCancellationObserved: boolean;
}): boolean {
  const terminal = attemptTerminal.project(params.result.terminal);
  if (params.explicitCancellationObserved || terminal.aborted || terminal.externalAbort) {
    return false;
  }
  // Memory attempts are preparatory. Failed attempts can still enter runner
  // retries or model fallback. The reply orchestrator owns the shared terminal
  // freeze after those paths settle.
  return params.trigger === "memory" || !params.attemptSucceeded;
}

export function withCodexAppServerFastModeServiceTier(
  appServer: CodexAppServerRuntimeOptions,
  params: Pick<CodexRunAttemptParams, "fastMode">,
  configuredAppServer: Pick<CodexAppServerRuntimeOptions, "serviceTier"> = appServer,
): CodexAppServerRuntimeOptions {
  const fastMode = typeof params.fastMode === "function" ? params.fastMode() : params.fastMode;
  // Ultrafast starts from Fast; the actual turn revalidates native account/model access.
  const configuredServiceTier =
    configuredAppServer.serviceTier === "ultrafast" ? "priority" : configuredAppServer.serviceTier;
  const serviceTier = fastMode === undefined ? configuredServiceTier : fastMode ? "priority" : null;
  if (serviceTier === appServer.serviceTier) {
    return appServer;
  }
  return { ...appServer, serviceTier: serviceTier || null };
}

export function estimateCodexAppServerProjectedTurnTokens(params: {
  prompt: string;
  developerInstructions?: string;
}): number {
  const inputChars = params.prompt.length + (params.developerInstructions?.length ?? 0);
  return Math.max(1, Math.ceil(inputChars / CODEX_APP_SERVER_PROJECTED_CHARS_PER_TOKEN));
}

export async function ensureCodexWorkspaceDirOnce(workspaceDir: string): Promise<void> {
  const normalized = path.resolve(workspaceDir);
  // Workspace teardown clears this cache before cleanup; never stat a stable path per turn.
  if (codexWorkspaceDirCache.has(normalized)) {
    return;
  }
  await fs.mkdir(normalized, { recursive: true });
  codexWorkspaceDirCache.add(normalized);
}

export function emitCodexAppServerEvent(
  params: CodexRunAttemptParams,
  event: Parameters<NonNullable<CodexRunAttemptParams["onAgentEvent"]>>[0],
): Promise<void> {
  return emitAgentHarnessAttemptEvent(params, event, {
    label: "codex app-server",
    log: embeddedAgentLog,
  });
}

type CodexAgentEndHookParams = Parameters<typeof runAgentEndSideEffectsAsync>[0];

export async function runCodexAgentEndHook(
  params: CodexRunAttemptParams,
  hookParams: CodexAgentEndHookParams,
  acceptedInputRecorders?: Iterable<
    NonNullable<CodexRunAttemptParams["userTurnTranscriptRecorder"]>
  >,
): Promise<void> {
  const sideEffectParams = {
    ...hookParams,
    event: {
      ...hookParams.event,
      acceptedInputAuthors: projectAgentHarnessEndInputAuthors(
        hookParams.event.messages,
        params.userTurnTranscriptRecorder,
        acceptedInputRecorders,
      ),
    },
    ctx: { ...hookParams.ctx, config: params.config },
  };
  if (!params.messageChannel && !params.messageProvider) {
    await awaitAgentEndSideEffects(sideEffectParams);
    return;
  }
  await runAgentEndSideEffectsAsync(sideEffectParams);
}

export function reportCodexBackgroundCleanupFailure(
  params: CodexRunAttemptParams,
  error: unknown,
): void {
  const message = formatErrorMessage(error);
  embeddedAgentLog.warn("codex native background work remains unsettled", {
    runId: params.runId,
    sessionId: params.sessionId,
    error: message,
  });
  void emitCodexAppServerEvent(params, {
    stream: "codex_app_server.lifecycle",
    data: { phase: "background_cleanup_failed", error: message },
  });
}

export function runCodexCleanupStep(
  params: Pick<CodexRunAttemptParams, "runId" | "sessionId">,
  step: string,
  cleanup: () => Promise<void>,
): Promise<void> {
  return runAgentCleanupStep({
    runId: params.runId,
    sessionId: params.sessionId,
    step,
    log: embeddedAgentLog,
    cleanup,
  });
}
