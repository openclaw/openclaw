import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import { parseInboundMediaUri } from "../../media/inbound-media-uri.js";
import { stagedInputFileName, stagedInputPathDirectory } from "../../media/staged-inputs.js";
import { parseSavedMediaId, readSavedInboundMediaId } from "../../media/store-path.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import {
  prepareUserTurnTranscriptAnnotation,
  readUserTurnTranscriptAnnotation,
} from "../../sessions/user-turn-transcript-annotation-message.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionPendingInputRow } from "./session-accessor.sqlite-pending-inputs.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import {
  parseSessionPendingInputMessage,
  readOwedKind,
  withPendingInputContextExclusion,
} from "./session-pending-input-value.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";

function resolvePendingInputRequestHash(
  message: Record<string, unknown>,
  requestFingerprint?: string,
): string {
  return requestFingerprint ? `request:${requestFingerprint}` : sha256Hex(stableStringify(message));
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

function readMediaStoreId(url: unknown): string | undefined {
  try {
    return typeof url === "string" ? parseInboundMediaUri(url)?.id : undefined;
  } catch {
    return undefined;
  }
}

function readGeneratedInboundMediaId(fact: Record<string, unknown> | undefined) {
  const location = fact?.path;
  if (typeof location !== "string") {
    return undefined;
  }
  if (fact?.url === undefined || fact.url === location) {
    return readSavedInboundMediaId(location);
  }
  const id = readMediaStoreId(fact.url);
  const saved = id && parseSavedMediaId(id);
  if (!saved) {
    return undefined;
  }
  const workspace = fact.workspaceDir;
  const relative =
    typeof workspace === "string" && path.isAbsolute(workspace) && path.isAbsolute(location)
      ? path.relative(workspace, location).split(path.sep).join("/")
      : undefined;
  const directory = relative && stagedInputPathDirectory(relative);
  const staged =
    directory &&
    typeof workspace === "string" &&
    location === path.join(workspace, directory, stagedInputFileName(id));
  const stored = path.basename(location) === id && readSavedInboundMediaId(location) !== undefined;
  return staged || stored ? saved : undefined;
}

export function matchRedeliveredSourceTurnMedia(
  message: PersistedUserTurnMessage,
  accepted: Pick<SessionPendingInputRow, "request_hash" | "message_json">,
): string | undefined {
  const retryMedia = message["__openclaw"]?.media;
  const acceptedMedia = parseSessionPendingInputMessage(accepted.message_json)["__openclaw"]?.media;
  if (
    !Array.isArray(retryMedia) ||
    retryMedia.length === 0 ||
    !Array.isArray(acceptedMedia) ||
    retryMedia.length !== acceptedMedia.length
  ) {
    return undefined;
  }
  const media: Record<string, unknown>[] = [];
  for (const [index, entry] of retryMedia.entries()) {
    const retry = asOptionalRecord(entry);
    const original = asOptionalRecord(acceptedMedia[index]);
    if (!retry || !original) {
      return undefined;
    }
    if (retry.path === original.path && retry.url === original.url) {
      media.push(retry);
      continue;
    }
    const incoming = readGeneratedInboundMediaId(retry);
    const saved = readGeneratedInboundMediaId(original);
    if (!incoming || !saved || incoming.name !== saved.name || incoming.ext !== saved.ext) {
      return undefined;
    }
    media.push({ ...retry, path: original.path, ...("url" in retry && { url: original.url }) });
  }
  const candidate = { ...message, __openclaw: { ...message["__openclaw"], media } };
  return matchAcceptedPendingInputMessage(candidate, accepted.request_hash)?.requestHash;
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
  if (stableStringify(stablePrepared) !== stableStringify(stableCommitted)) {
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
