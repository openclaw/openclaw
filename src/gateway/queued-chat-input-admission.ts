import { AsyncLocalStorage } from "node:async_hooks";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { PreparedRequesterProfile } from "../auto-reply/requester-profile.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type QueuedChatInputTarget = {
  agentId: string;
  storePath: string;
  sessionKey: string;
  sessionId: string;
  inputId: string;
  runId: string;
  message: PersistedUserTurnMessage;
  requestHash: string;
  acceptedAt?: number;
};

type QueuedChatInputAdmission = {
  target: QueuedChatInputTarget;
  recoverQueuedInput?: SessionPendingInputRow;
  requestFingerprint: string;
  onAdmitted?: () => void;
  onWithdrawn?: (inputId: string) => void;
  stopQueuedInput?: (assertCurrent: () => void) => Promise<boolean>;
  requesterProfile?: PreparedRequesterProfile;
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

export const queuedChatInputAdmission = resolveGlobalSingleton(
  Symbol.for("openclaw.queuedChatInputAdmission"),
  () => new AsyncLocalStorage<QueuedChatInputAdmission>(),
);

export function readQueuedChatInputAdmission(runId: string): QueuedChatInputAdmission | undefined {
  const current = queuedChatInputAdmission.getStore();
  return current?.target.runId === runId ? current : undefined;
}

type QueuePause = Pick<SessionEntry, "queuePausedAt" | "queuePausedFor">;

export const SENDER_WITHOUT_PROFILE = "";

export function isInputPaused(
  pause: QueuePause | undefined,
  acceptedAt: number | undefined,
  profileId = SENDER_WITHOUT_PROFILE,
): boolean {
  const pausedAt = Math.max(pause?.queuePausedAt ?? 0, pause?.queuePausedFor?.[profileId] ?? 0);
  return acceptedAt !== undefined && acceptedAt <= pausedAt;
}

export function isRestoredInputPaused(runId: string, pause: QueuePause | undefined): boolean {
  const admission = readQueuedChatInputAdmission(runId);
  return isInputPaused(
    pause,
    admission?.target.acceptedAt,
    admission?.operatorAuthority?.profileId,
  );
}
