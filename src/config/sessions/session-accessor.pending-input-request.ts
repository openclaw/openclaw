import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { formatAudioTranscriptForDisplay } from "../../../packages/media-understanding-common/src/format.js";
import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import { resolveMediaFactKind } from "../../media/media-facts.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import {
  prepareUserTurnTranscriptAnnotation,
  readUserTurnTranscriptAnnotation,
} from "../../sessions/user-turn-transcript-annotation-message.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionPendingInputRow } from "./session-accessor.sqlite-pending-inputs.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import { readOwedKind, withPendingInputContextExclusion } from "./session-pending-input-value.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";

function resolvePendingInputRequestHash(
  message: Record<string, unknown>,
  requestFingerprint?: string,
): string {
  if (requestFingerprint) {
    return `request:${requestFingerprint}`;
  }
  // Keep the released receipt identity. Source tracking and sender aliases are derived metadata.
  const metadata = asOptionalRecord(message["__openclaw"]);
  const origin = asOptionalRecord(metadata?.requesterOrigin);
  const media = Array.isArray(metadata?.media) ? metadata.media : undefined;
  const aliases = origin && Object.hasOwn(origin, "senderAliases");
  if (!media && metadata?.mediaSourceRecorded !== true && !aliases) {
    return sha256Hex(stableStringify(message));
  }
  const stable = { ...metadata };
  delete stable.mediaSourceRecorded;
  if (media) {
    stable.media = media.map((value) => {
      const item = asOptionalRecord(value);
      if (item && ("metadata" in item || "exact" in item)) {
        const key = "exact" in item ? "exact" : "metadata";
        const fact = legacyAttachmentIdentity(item[key]);
        return fact === item[key] ? item : Object.assign({}, item, { [key]: fact });
      }
      return legacyAttachmentIdentity(value);
    });
  }
  if (aliases) {
    const { senderAliases: _senderAliases, ...hashedOrigin } = origin;
    stable.requesterOrigin = hashedOrigin;
  }
  return sha256Hex(stableStringify({ ...message, __openclaw: stable }));
}

function preparePendingInputMessage(
  message: PersistedUserTurnMessage,
  requestFingerprint?: string,
) {
  const { timestamp: _timestamp, ...stableMessage } = message;
  if (Buffer.byteLength(JSON.stringify(stableMessage), "utf8") > MAX_PAYLOAD_BYTES) {
    throw new Error("Pending input exceeds the Gateway payload limit");
  }
  return {
    stableMessage,
    requestHash: resolvePendingInputRequestHash(stableMessage, requestFingerprint),
  };
}

export function sourceTurnMediaRequestHash(
  message: PersistedUserTurnMessage,
  identities: readonly unknown[],
) {
  return preparePendingInputMessage({
    ...message,
    __openclaw: { ...message["__openclaw"], media: identities },
  }).requestHash;
}

export function matchRedeliveredVoiceTranscript(
  message: PersistedUserTurnMessage,
  transcript: string,
  identities: readonly unknown[],
  accepted: PersistedUserTurnMessage["content"],
  acceptedHash: string,
): string | undefined {
  const fact = asOptionalRecord(asOptionalRecord(identities[0])?.metadata);
  if (
    fact?.kind !== "audio" ||
    fact.transcribed !== true ||
    fact.audioCaption ||
    (message.content !== accepted &&
      message.content !== formatAudioTranscriptForDisplay({ transcript })) ||
    typeof accepted !== "string"
  ) {
    return undefined;
  }
  const original = accepted.slice("Transcript:\n".length);
  return original &&
    !/\n\r?\n/u.test(original) &&
    formatAudioTranscriptForDisplay({ transcript: original }) === accepted &&
    sourceTurnMediaRequestHash({ ...message, content: accepted }, identities) === acceptedHash
    ? original
    : undefined;
}

function matchAcceptedPendingInputMessage(
  message: PersistedUserTurnMessage,
  acceptedHash: string,
): ReturnType<typeof preparePendingInputMessage> | undefined {
  const request = preparePendingInputMessage(message);
  if (request.requestHash === acceptedHash) {
    return request;
  }
  const origin = message["__openclaw"]?.requesterOrigin;
  if (!origin) {
    return undefined;
  }
  const legacy = preparePendingInputMessage({
    ...message,
    __openclaw: {
      ...message["__openclaw"],
      requesterOrigin: {
        operatorProfileId: undefined,
        messageProvider: undefined,
        accountId: undefined,
        chatType: undefined,
        conversationId: undefined,
        messageThreadId: undefined,
        groupId: undefined,
        groupChannel: undefined,
        groupSpace: undefined,
        senderId: undefined,
        senderName: undefined,
        senderUsername: undefined,
        senderE164: undefined,
        ...origin,
      },
    },
  });
  return legacy.requestHash === acceptedHash
    ? { ...request, requestHash: acceptedHash }
    : undefined;
}

export type PendingInputRequest = {
  message: PersistedUserTurnMessage;
  runId: string;
  requestFingerprint?: string;
  replaySourceSessionKeys?: readonly string[];
  prepareMessageAfterIdempotencyCheck?: (
    message: PersistedUserTurnMessage,
  ) => PersistedUserTurnMessage | undefined;
  config?: OpenClawConfig;
};

export function preparePendingInputRequest(params: PendingInputRequest) {
  const idempotencyKey = readMessageIdempotencyKey(params.message);
  if (!idempotencyKey || !params.runId) {
    throw new Error("Pending input requires an exact run and message idempotency key");
  }
  return {
    message: params.message,
    runId: params.runId,
    idempotencyKey,
    replaySourceSessionKeys: params.replaySourceSessionKeys,
    ...preparePendingInputMessage(params.message, params.requestFingerprint),
  };
}

export function resolvePendingInputReplayRequest(
  prepared: ReturnType<typeof preparePendingInputRequest>,
  accepted?: Pick<SessionPendingInputRow, "request_hash" | "run_id"> &
    Partial<Pick<SessionPendingInputRow, "message_json" | "state">>,
): {
  message: PersistedUserTurnMessage;
  stableMessage: Omit<PersistedUserTurnMessage, "timestamp">;
  requestHash: string;
  owed?: true;
} {
  const { message, replaySourceSessionKeys } = prepared;
  const original = {
    message,
    stableMessage: prepared.stableMessage,
    requestHash: prepared.requestHash,
  };
  if (!replaySourceSessionKeys) {
    const owedKind =
      accepted?.state === "queued" && accepted.message_json
        ? readOwedKind(accepted.message_json)
        : undefined;
    if (accepted && owedKind && owedKind === message.provenance?.sourceTool) {
      return { ...original, requestHash: accepted.request_hash, owed: true };
    }
    if (
      accepted?.run_id === prepared.runId &&
      accepted.request_hash !== prepared.requestHash &&
      !prepared.requestHash.startsWith("request:")
    ) {
      const request = matchAcceptedPendingInputMessage(message, accepted.request_hash);
      if (request) {
        return { message, ...request };
      }
    }
    return original;
  }
  if (
    prepared.requestHash.startsWith("request:") ||
    message.provenance?.kind !== "inter_session" ||
    message.provenance.sourceTool !== "subagent_settle"
  ) {
    throw new Error("Pending input source replay requires an internal settle request");
  }
  if (accepted?.run_id !== prepared.runId || accepted.request_hash === prepared.requestHash) {
    return original;
  }
  const request = matchAcceptedPendingInputMessage(message, accepted.request_hash);
  if (request) {
    return { message, ...request };
  }
  for (const sourceSessionKey of new Set(replaySourceSessionKeys)) {
    const candidate = { ...message, provenance: { ...message.provenance, sourceSessionKey } };
    const candidateRequest = matchAcceptedPendingInputMessage(candidate, accepted.request_hash);
    if (candidateRequest) {
      return { message: candidate, ...candidateRequest };
    }
  }
  return original;
}

function legacyAttachmentIdentity(item: unknown) {
  const fact = asOptionalRecord(item);
  if (!fact) {
    return item;
  }
  const kind = resolveMediaFactKind(fact);
  if (
    fact.source === "quote" ||
    (fact.source === "unknown" && (kind === "audio" || kind === "video"))
  ) {
    const { source: _source, ...legacy } = fact;
    return legacy;
  }
  return item;
}

// Old transcripts did not record attachment sources. Compare without the new
// fields only for those records; never grant a source to the stored message.
function matchesLegacyCommittedMedia(
  prepared: Record<string, unknown>,
  committed: Record<string, unknown>,
  expected: string,
) {
  const old = asOptionalRecord(committed["__openclaw"]);
  const next = asOptionalRecord(prepared["__openclaw"]);
  if (
    !old ||
    !next ||
    "mediaSourceRecorded" in old ||
    !Array.isArray(old.media) ||
    !old.media.length ||
    !Array.isArray(next.media)
  ) {
    return false;
  }
  const metadata = { ...next };
  if (metadata.mediaSourceRecorded === true) {
    delete metadata.mediaSourceRecorded;
  }
  if (old.media.some((item) => Object.hasOwn(asOptionalRecord(item) ?? {}, "source"))) {
    return stableStringify({ ...prepared, __openclaw: metadata }) === expected;
  }
  metadata.media = next.media.map((item) => {
    const fact = asOptionalRecord(item);
    if (fact?.source !== "quote") {
      if (fact?.source !== "unknown") {
        return item;
      }
      const kind = resolveMediaFactKind(fact);
      if (kind !== "audio" && kind !== "video") {
        return item;
      }
    }
    const { source: _source, ...legacy } = fact;
    return legacy;
  });
  return stableStringify({ ...prepared, __openclaw: metadata }) === expected;
}

export function resolveCommittedPendingInputRequestHash(
  options: PendingInputRequest,
  committedMessage: PersistedUserTurnMessage,
): string | undefined {
  let candidate = preparePendingInputRequest(options);
  if (options.replaySourceSessionKeys) {
    if (candidate.idempotencyKey !== `${options.runId}:user`) {
      throw new Error("Input completion retry conflicts with the accepted run");
    }
    const committedProvenance = committedMessage.provenance;
    const sourceSessionKey = committedProvenance?.sourceSessionKey;
    if (
      !options.message.provenance ||
      committedProvenance?.kind !== "inter_session" ||
      committedProvenance.sourceTool !== "subagent_settle" ||
      !sourceSessionKey ||
      !options.replaySourceSessionKeys.includes(sourceSessionKey)
    ) {
      throw new Error("Input completion committed source is outside the frozen settle cohort");
    }
    candidate = preparePendingInputRequest({
      ...options,
      message: {
        ...options.message,
        provenance: { ...options.message.provenance, sourceSessionKey },
      },
    });
  }
  const prepared = options.prepareMessageAfterIdempotencyCheck
    ? options.prepareMessageAfterIdempotencyCheck(candidate.message)
    : candidate.message;
  if (!prepared) {
    return undefined;
  }
  const storedPrepared = withPendingInputContextExclusion(
    sanitizeTranscriptMessageForStorage(prepared),
    committedMessage,
  );
  const annotation = readUserTurnTranscriptAnnotation(committedMessage, options.runId);
  const { timestamp: _preparedTimestamp, ...stablePrepared } = annotation
    ? prepareUserTurnTranscriptAnnotation(storedPrepared, annotation, options.runId)
    : storedPrepared;
  const { timestamp: _committedTimestamp, ...stableCommitted } = committedMessage;
  const expected = stableStringify(stableCommitted);
  if (
    stableStringify(stablePrepared) !== expected &&
    !matchesLegacyCommittedMedia(stablePrepared, stableCommitted, expected)
  ) {
    throw new Error("Input completion retry conflicts with the committed input");
  }
  return candidate.requestHash;
}

export function matchesSessionPendingInputRequest(
  receipt: Pick<SessionPendingInputRow, "request_hash" | "consumed_event_id">,
  message: Record<string, unknown>,
  requestHash: string,
): boolean {
  if (receipt.request_hash === requestHash) {
    return true;
  }
  if (receipt.consumed_event_id == null) {
    return false;
  }
  if (receipt.request_hash === resolvePendingInputRequestHash(message)) {
    return true;
  }
  const metadata = asOptionalRecord(message["__openclaw"]);
  if (!metadata) {
    return false;
  }
  const legacyMetadata = { ...metadata };
  delete legacyMetadata.requesterOrigin;
  const legacyMessage = { ...message };
  if (Object.keys(legacyMetadata).length) {
    legacyMessage["__openclaw"] = legacyMetadata;
  } else {
    delete legacyMessage["__openclaw"];
  }
  if (receipt.request_hash === resolvePendingInputRequestHash(legacyMessage)) {
    return true;
  }
  const transport = asOptionalRecord(legacyMetadata.transport);
  if (!transport || !Object.hasOwn(transport, "clients")) {
    return false;
  }
  const legacyTransport = { ...transport };
  delete legacyTransport.clients;
  if (Object.keys(legacyTransport).length) {
    legacyMetadata.transport = legacyTransport;
  } else {
    delete legacyMetadata.transport;
  }
  if (!Object.keys(legacyMetadata).length) {
    delete legacyMessage["__openclaw"];
  }
  return receipt.request_hash === resolvePendingInputRequestHash(legacyMessage);
}
