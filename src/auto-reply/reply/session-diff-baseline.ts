import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { captureAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { isSessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import {
  ensureSessionDiffBaseline,
  shouldCaptureSessionDiffBaseline,
} from "../../sessions/session-diff-baseline.js";
import type { SessionInitResult } from "./session-init.types.js";

type ReplySessionDiffBaselineParams = {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir: string;
  sessionState: Pick<
    SessionInitResult,
    "sessionEntry" | "sessionEntryHandle" | "isNewSession" | "sessionKey" | "storePath"
  >;
};

export type ReplyDiffBaseline = {
  start(
    params: ReplySessionDiffBaselineParams,
    trace: (name: string, run: () => Promise<void>) => Promise<void>,
  ): (() => Promise<void>) | undefined;
  resumeAfterRestore(): void;
};

export async function withReplySessionDiffBaseline<T>(
  run: (baseline: ReplyDiffBaseline) => Promise<T>,
): Promise<T> {
  let capture: Promise<void> | undefined;
  let captureRestored: (() => Promise<void>) | undefined;
  let settled = true;
  const track = (pending: Promise<void>) => {
    capture = pending;
    settled = false;
    const settle = () => {
      settled ||= capture === pending;
    };
    void pending.then(settle, settle);
  };
  try {
    return await run({
      start(params, trace) {
        const { sessionEntry, isNewSession } = params.sessionState;
        const prepare = async () => {
          try {
            await trace("reply.capture_session_diff_baseline", () =>
              runWithGatewayDetachedWorkContinuation(
                () => prepareReplySessionDiffBaseline(params),
                "session-diff-baseline",
              ),
            );
          } catch (error) {
            if (isSessionWorkStartInvalidatedError(error)) {
              throw error;
            }
            logVerbose(
              `session diff baseline capture failed; continuing without attribution filtering: ${formatErrorMessage(error)}`,
            );
          }
        };
        track(
          prepare().catch(async (error: unknown) => {
            const { SessionWorktreeUnavailableError } =
              await import("../../agents/worktrees/session-lifecycle.js");
            if (!(error instanceof SessionWorktreeUnavailableError)) {
              throw error;
            }
            captureRestored = prepare;
          }),
        );
        return shouldCaptureSessionDiffBaseline(sessionEntry, isNewSession)
          ? async () => await capture
          : undefined;
      },
      resumeAfterRestore() {
        if (capture) {
          track(capture.then(() => captureRestored?.()));
        }
      },
    });
  } finally {
    if (settled) {
      await capture;
    }
  }
}

async function prepareReplySessionDiffBaseline(
  params: ReplySessionDiffBaselineParams,
): Promise<void> {
  const { sessionState } = params;
  if (captureAgentWorkspaceReadiness(sessionState.sessionKey)) {
    return;
  }
  const entry = await ensureSessionDiffBaseline({
    cfg: params.cfg,
    agentId: params.agentId,
    cwd:
      normalizeOptionalString(sessionState.sessionEntry.spawnedCwd) ??
      normalizeOptionalString(sessionState.sessionEntry.spawnedWorkspaceDir) ??
      params.workspaceDir,
    entry: sessionState.sessionEntry,
    isNewSession: sessionState.isNewSession,
    sessionKey: sessionState.sessionKey,
    storePath: sessionState.storePath,
  });
  const current: InternalSessionEntry =
    sessionState.sessionEntryHandle.getCurrent() ?? sessionState.sessionEntry;
  if (current.sessionId === entry.sessionId) {
    current.sessionDiffBaseline = entry.sessionDiffBaseline;
    current.sessionDiffBaselineCapture = entry.sessionDiffBaselineCapture;
    sessionState.sessionEntry = current;
    sessionState.sessionEntryHandle.replaceCurrent(current);
  }
}
