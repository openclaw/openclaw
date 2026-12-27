import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import { createMessageInjectionAuthority } from "../auto-reply/reply/message-injection-authority.js";
import type { SessionPendingInputReceipt } from "../config/sessions/session-pending-input-receipt.types.js";
import type { SessionReactionWrite } from "../config/sessions/session-reaction-store.types.js";
import type {
  PreparedSessionMentionInvitation,
  SessionMentionInvitation,
} from "../config/sessions/session-sharing-authority.types.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import type {
  CreateUserTurnTranscriptRecorderParams,
  UserTurnOriginalInputCommit,
  UserTurnTranscriptAdmissionReceipt,
  UserTurnTranscriptRecorder,
} from "./user-turn-transcript.types.js";

export type CurrentPromptReaction = (params: {
  emoji: string;
  remove: boolean;
  dryRun: boolean;
  assertCurrent: () => void;
}) => Promise<Pick<SessionReactionWrite, "changed" | "reactions"> & { messageId: string }>;

export type UserTurnPromptReactionSource = Readonly<{
  agentId: string;
  sessionKey: string;
  prepare?: () => Promise<void>;
  assertCurrent: () => void;
  createReaction: (recorder: UserTurnTranscriptRecorder) => CurrentPromptReaction;
}>;

export type RewriteAdmittedUserTurn = (
  prepare: (message: PersistedUserTurnMessage) => PersistedUserTurnMessage | undefined,
  assertCurrent?: () => void,
) => Promise<{ generation: string; message: PersistedUserTurnMessage } | null>;

type AdmissionOwner = {
  rewriteRecording?: RewriteAdmittedUserTurn;
  markInputAccepted: () => void;
  onCollectedInputPersisted?: (approved: PersistedUserTurnMessage, unchanged: boolean) => void;
  onCollectedInputCommitted?: (
    commit: UserTurnOriginalInputCommit,
    unchanged: boolean,
    sourceIndex: number,
    sourceCount: number,
  ) => boolean;
  onOriginalInputCommitted?: (anchor: TranscriptEntryAnchor) => void;
  prepareMentionInvitation?: (
    message: PersistedUserTurnMessage,
  ) => PreparedSessionMentionInvitation | undefined;
  inputProvenance?: PersistedUserTurnMessage["provenance"];
  inputSenderIsOwner?: boolean;
  requesterOrigin: () => RequesterOrigin | undefined;
  promptReactionSource?: UserTurnPromptReactionSource;
  pendingInput: () => SessionPendingInputReceipt | undefined;
  withdrawnInputId: () => string | undefined;
  receipt: () => UserTurnTranscriptAdmissionReceipt | undefined;
  message: () => PersistedUserTurnMessage | undefined;
  submittedText?: string;
  captureSubmittedText: (message: PersistedUserTurnMessage | undefined) => void;
  invalidateSubmittedText: () => void;
  blocked: () => boolean;
  sentToProvider: () => boolean;
  queuedRecordingRevision?: Promise<string | undefined>;
  promptProjection?: "captures" | "external";
  declarePromptProjection: (kind: "captures" | "external" | undefined) => void;
  refresh: (
    admission: UserTurnTranscriptAdmissionReceipt,
    message: PersistedUserTurnMessage,
  ) => void;
};

export function notifyCollectedInputPersisted(
  sources: readonly UserTurnTranscriptRecorder[] | undefined,
  approved: PersistedUserTurnMessage,
  original: PersistedUserTurnMessage | undefined,
  lossless: boolean,
) {
  if (
    !sources ||
    approved["__openclaw"]?.beforeAgentRunBlocked !== undefined ||
    approved.display === false ||
    approved.excludeFromContext === true ||
    (approved.provenance && approved.provenance.kind !== "external_user")
  ) {
    return;
  }
  const unchanged = lossless && isDeepStrictEqual(approved.content, original?.content);
  for (const source of sources) {
    getUserTurnTranscriptAdmissionOwner(source)?.onCollectedInputPersisted?.(approved, unchanged);
  }
}

const admissionOwners = new WeakMap<UserTurnTranscriptRecorder, AdmissionOwner>();

export function registerUserTurnTranscriptAdmissionOwner(
  recorder: UserTurnTranscriptRecorder,
  source: Pick<CreateUserTurnTranscriptRecorderParams, "message" | "input">,
  owner: Omit<
    AdmissionOwner,
    | "inputProvenance"
    | "inputSenderIsOwner"
    | "captureSubmittedText"
    | "invalidateSubmittedText"
    | "declarePromptProjection"
  >,
): AdmissionOwner {
  const registered = Object.assign(owner, {
    inputProvenance:
      !source.message && source.input?.provenance
        ? structuredClone(source.input.provenance)
        : undefined,
    inputSenderIsOwner: !source.message ? source.input?.senderIsOwner : undefined,
    captureSubmittedText(message: PersistedUserTurnMessage | undefined) {
      if (!message || owner.pendingInput() || owner.receipt()) {
        return;
      }
      owner.submittedText ??=
        extractTextFromChatContent(message.content, {
          joinWith: "\n",
          normalizeText: (value) => value,
        }) ?? "";
    },
    invalidateSubmittedText() {
      delete owner.submittedText;
    },
    declarePromptProjection(kind: "captures" | "external" | undefined) {
      if (!owner.sentToProvider()) {
        owner.promptProjection = kind;
      }
    },
  });
  admissionOwners.set(recorder, registered);
  return registered;
}

export function getUserTurnTranscriptAdmissionOwner(
  recorder: UserTurnTranscriptRecorder,
): AdmissionOwner | undefined {
  return admissionOwners.get(recorder);
}

export function readRecordingDestination(recorder: UserTurnTranscriptRecorder | undefined) {
  if (!recorder) {
    return undefined;
  }
  const message =
    recorder.getPersistedMessage?.() ?? recorder.getPendingInputMessage?.() ?? recorder.message;
  const revision = message?.["__openclaw"]?.chatSendRuntime?.recordingRevision;
  if (!revision || recorder.isBlocked()) {
    return undefined;
  }
  const owner = admissionOwners.get(recorder);
  return {
    recorder,
    revision,
    queuedRevision: owner?.queuedRecordingRevision,
    submitted: owner?.sentToProvider() === true,
  };
}

export function readUnsentRecording(recorder: UserTurnTranscriptRecorder | undefined) {
  const recording = readRecordingDestination(recorder);
  return recording?.submitted ? undefined : recording;
}

export function isDispatchedUserTurnFallback(attempt: {
  fallbackActive?: boolean;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
}): boolean {
  return (
    attempt.fallbackActive === true &&
    attempt.userTurnTranscriptRecorder !== undefined &&
    admissionOwners.get(attempt.userTurnTranscriptRecorder)?.sentToProvider() === true
  );
}

const mentionCommitInvitations = new WeakMap<() => void, SessionMentionInvitation>();

export function prepareUserTurnMessageCommit(
  recorder: UserTurnTranscriptRecorder | undefined,
  message: AgentMessage,
): (() => void) | undefined {
  const owner = recorder && admissionOwners.get(recorder);
  const prepared =
    message.role === "user" &&
    owner &&
    !owner.blocked() &&
    !owner.pendingInput() &&
    !owner.receipt()
      ? owner.prepareMentionInvitation?.(message)
      : undefined;
  const assertCommit = recorder?.assertOriginalInputCommit;
  if (!assertCommit && !prepared) {
    return undefined;
  }
  const assertCurrent = createMessageInjectionAuthority(() => {
    assertCommit?.();
    prepared?.assertCurrent();
    return true;
  });
  if (prepared) {
    mentionCommitInvitations.set(assertCurrent, prepared.invitation);
  }
  return assertCurrent;
}

export function readUserTurnMentionInvitation(
  assertCurrent: (() => void) | undefined,
): SessionMentionInvitation | undefined {
  return assertCurrent && mentionCommitInvitations.get(assertCurrent);
}

export function readUserTurnRequesterOrigin(recorder: UserTurnTranscriptRecorder | undefined) {
  const owner = recorder && admissionOwners.get(recorder);
  return owner?.requesterOrigin();
}

export function bindUserTurnPromptReactionSource(
  recorder: UserTurnTranscriptRecorder,
  source: UserTurnPromptReactionSource,
): void {
  const owner = admissionOwners.get(recorder);
  if (!owner) {
    throw new Error("Prompt reaction source requires its native recorder owner");
  }
  owner.promptReactionSource = source;
}

export function readUserTurnPromptReactionSource(
  recorder: UserTurnTranscriptRecorder | undefined,
): UserTurnPromptReactionSource | undefined {
  return recorder ? admissionOwners.get(recorder)?.promptReactionSource : undefined;
}

export function inheritUserTurnPromptReactionSource(
  recorder: UserTurnTranscriptRecorder,
  sources: readonly UserTurnTranscriptRecorder[] | undefined,
): void {
  if (!sources?.length) {
    return;
  }
  const inherited: UserTurnPromptReactionSource[] = [];
  for (const sourceRecorder of sources) {
    const source = readUserTurnPromptReactionSource(sourceRecorder);
    if (!source) {
      return;
    }
    inherited.push(source);
  }
  const latest = inherited.at(-1);
  if (
    !latest ||
    inherited.some(
      (source) => source.agentId !== latest.agentId || source.sessionKey !== latest.sessionKey,
    )
  ) {
    return;
  }
  bindUserTurnPromptReactionSource(recorder, {
    ...latest,
    prepare: async () => {
      await Promise.all(inherited.flatMap((source) => (source.prepare ? [source.prepare()] : [])));
    },
    assertCurrent: () => inherited.forEach((source) => source.assertCurrent()),
  });
}

export function readWithdrawnUserTurnInputId(
  recorder: UserTurnTranscriptRecorder | undefined,
): string | undefined {
  return recorder && admissionOwners.get(recorder)?.withdrawnInputId();
}

export function readPendingUserTurnTranscriptAdmission(
  recorder: UserTurnTranscriptRecorder | undefined,
): UserTurnTranscriptAdmissionReceipt | undefined {
  const owner = recorder ? admissionOwners.get(recorder) : undefined;
  if (!owner || owner.blocked() || owner.sentToProvider()) {
    return undefined;
  }
  const receipt = owner.receipt();
  return receipt ? { ...receipt } : undefined;
}

export function projectUserTurnRequesterOrigin<T extends PersistedUserTurnMessage | undefined>(
  candidate: T,
  requesterOrigin: RequesterOrigin | undefined,
): T {
  if (!candidate) {
    return candidate;
  }
  const { requesterOrigin: _previousOrigin, ...metadata } = candidate["__openclaw"] ?? {};
  if (requesterOrigin) {
    metadata.requesterOrigin = requesterOrigin;
  }
  const next = { ...candidate };
  delete next["__openclaw"];
  if (Object.keys(metadata).length > 0) {
    next["__openclaw"] = metadata;
  }
  return next;
}
