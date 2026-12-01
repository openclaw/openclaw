import type { CliSessionBinding } from "../../config/sessions/types.js";
import { loadBundledPluginPublicArtifactModuleSync } from "../../plugins/public-surface-loader.js";
import { resolveCliSessionId, type CliRecoveryOptions } from "./cli-run-recovery.js";
import { resolveCliChildEnv } from "./execution-env.js";
import { hashCliReseedPrompt } from "./reseed-envelope.js";
import {
  loadCliSessionPromptContext,
  readCliForkCheckpointEntryId,
  renderCliSessionHistory,
  resolveAutoCliSessionReseedHistoryChars,
} from "./session-history.js";
import type { PreparedCliRunContext } from "./types.js";

type NativeCheckpoint = { sessionId: string; resumeCheckpointId: string };

/** Compact the child's native session, never the mutable tip of its parent. */
export async function runCliControlOperation<T>(
  context: PreparedCliRunContext,
  executeAttempt: (sessionId?: string, options?: CliRecoveryOptions) => Promise<T>,
  execute: typeof import("./execute.runtime.js").executePreparedCliRun,
) {
  const { params, backendResolved, executionTarget, preparedBackend } = context;
  const sessionId = resolveCliSessionId(context.reusableCliSession);
  if (!sessionId) {
    throw new Error(
      `CLI backend ${backendResolved.id} cannot ${params.controlOperation} without a reusable native session.`,
    );
  }
  if (
    !params.forkCliSessionOnResume ||
    backendResolved.id !== "claude-cli" ||
    executionTarget.kind !== "process"
  ) {
    return { attempt: await executeAttempt(sessionId), sessionId };
  }
  const source = params.cliSessionBinding;
  const checkpointId = source?.resumeCheckpointId;
  if (!checkpointId || !params.persistCliSessionForkSuccessor) {
    throw new Error("Claude fork compaction requires a pinned checkpoint and a successor writer.");
  }
  // The SDK uses the calling process's native store. Leave other homes to their own CLI.
  const { env } = resolveCliChildEnv(preparedBackend, params);
  if (
    ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PROJECT_DIR_NAME"].some(
      (key) => env[key] !== process.env[key],
    )
  ) {
    return { attempt: await executeAttempt(sessionId), sessionId };
  }
  if (!(await params.claimCliSessionFork?.())) {
    throw new Error("CLI session fork marker is no longer available");
  }
  const remaining = () => {
    params.abortSignal?.throwIfAborted();
    const ms = Math.floor(params.timeoutMs - (performance.now() - context.startedMonotonicMs));
    if (ms <= 0) {
      throw new Error("Claude fork compaction timed out");
    }
    return ms;
  };
  remaining();
  const api = loadBundledPluginPublicArtifactModuleSync<{
    forkClaudeSessionAtCheckpoint(params: {
      sessionId: string;
      checkpointId: string;
      workspaceDir: string;
    }): Promise<NativeCheckpoint | undefined>;
  }>({ dirName: "anthropic", artifactBasename: "session-fork-api.js" });
  let child = await api.forkClaudeSessionAtCheckpoint({
    sessionId,
    checkpointId,
    workspaceDir: context.cwd ?? context.workspaceDir,
  });
  let reseedReceipt: CliSessionBinding["reseedReceipt"];
  // The SDK remaps the verified native pin without moving its position in the copied transcript.
  let anchorEntryId =
    source.compactionAnchor?.checkpointId === checkpointId
      ? source.compactionAnchor.entryId
      : undefined;
  const target = context.cliHistoryAdmission?.target;
  if (child && !anchorEntryId && target) {
    anchorEntryId = await readCliForkCheckpointEntryId(target, source, params.abortSignal);
  } else if (!child) {
    if (!target) {
      throw new Error(
        "Claude fork checkpoint is missing and its saved history cannot be restored.",
      );
    }
    const { reseedMessages, transcriptCursor } = await loadCliSessionPromptContext({
      ...params,
      sessionTarget: target,
      allowRawTranscriptReseed: preparedBackend.backend.reseedFromRawTranscriptWhenUncompacted,
      rawTranscriptReseedReason: "session-expired",
    });
    const data = renderCliSessionHistory(
      reseedMessages,
      context.contextWindowInfo &&
        resolveAutoCliSessionReseedHistoryChars(context.contextWindowInfo.tokens),
    );
    if (!data) {
      throw new Error(
        "Claude fork checkpoint is missing and there is no saved history to restore.",
      );
    }
    const appended = await execute(
      {
        ...context,
        params: {
          ...params,
          prompt: data,
          timeoutMs: remaining(),
          forkCliSessionOnResume: false,
          cliSessionResumeAt: undefined,
        },
      },
      undefined,
      { appendOnlyHistory: true },
    );
    if (!appended.sessionId || !appended.resumeCheckpointId) {
      throw new Error("Claude did not acknowledge the restored history.");
    }
    child = { sessionId: appended.sessionId, resumeCheckpointId: appended.resumeCheckpointId };
    anchorEntryId = transcriptCursor?.entryId ?? undefined;
    reseedReceipt = {
      version: 1,
      promptHash: hashCliReseedPrompt(data),
      localSessionId: params.sessionId,
      userTurnDisposition: "omitted",
    };
  }
  // This receipt is final even if the following /compact finds too little history.
  await params.persistCliSessionForkSuccessor(child.sessionId, {
    resumeCheckpointId: child.resumeCheckpointId,
    ...(reseedReceipt ? { reseedReceipt } : {}),
    compactionAnchor: anchorEntryId
      ? { checkpointId: child.resumeCheckpointId, entryId: anchorEntryId }
      : undefined,
  });
  return {
    attempt: await executeAttempt(child.sessionId, {
      timeoutMs: remaining(),
      forkCliSessionOnResume: false,
    }),
    sessionId: child.sessionId,
  };
}
