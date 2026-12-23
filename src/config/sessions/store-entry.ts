import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeConversationPeerId } from "../../routing/conversation-ref.js";
import {
  matrixDmThreadEventId,
  normalizeSessionKeyPreservingOpaquePeerIds,
  parseAgentSessionKey,
  parseThreadSessionSuffix,
  requiresFoldedSessionKeyAliasProof,
} from "../../sessions/session-key-utils.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import type { SessionEntry } from "./types.js";

type SessionCanonicalDeliveryEvidence = Pick<SessionEntry, "delivery" | "groupId">;

export function normalizeStoreSessionKey(sessionKey: string): string {
  return normalizeSessionKeyPreservingOpaquePeerIds(sessionKey);
}

export function sessionStoreWriterIdentities(sessionKey: string | undefined) {
  return sessionKey &&
    parseAgentSessionKey(sessionKey) &&
    normalizeStoreSessionKey(sessionKey) === sessionKey
    ? [sessionKey]
    : undefined;
}

export function foldedSessionKeyAliasCandidates(normalizedKey: string): string[] {
  const aliases = new Set<string>();
  const foldedLegacyKey = normalizeLowercaseStringOrEmpty(normalizedKey);
  if (foldedLegacyKey !== normalizedKey) {
    aliases.add(foldedLegacyKey);
  }
  if (requiresFoldedSessionKeyAliasProof(normalizedKey)) {
    const { baseSessionKey, threadId } = parseThreadSessionSuffix(normalizedKey);
    const foldedBaseKey = normalizeLowercaseStringOrEmpty(baseSessionKey);
    if (baseSessionKey && threadId && foldedBaseKey !== baseSessionKey) {
      aliases.add(`${foldedBaseKey}:thread:${threadId}`);
    }
  }
  return [...aliases];
}

function normalizeEntryTarget(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  const sigilIndex = trimmed.search(/[!#]/);
  return sigilIndex < 0 ? trimmed : trimmed.slice(sigilIndex);
}

function entryDeliveryTargets(entry: SessionCanonicalDeliveryEvidence | undefined): string[] {
  const context = deliveryContextFromSession(entry);
  const origin = sessionDeliveryOrigin(entry);
  const candidates = [context?.to, origin?.nativeChannelId, origin?.to, entry?.groupId];
  return candidates.map(normalizeEntryTarget).filter(Boolean);
}

function normalizeEntryThreadId(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  return String(value).trim();
}

function entryThreadId(entry: SessionCanonicalDeliveryEvidence | undefined): string {
  return normalizeEntryThreadId(deliveryContextFromSession(entry)?.threadId);
}

export function isConfirmedLowercasedLegacyAlias(
  entry: SessionCanonicalDeliveryEvidence | undefined,
  normalizedKey: string,
): boolean {
  if (!entry) {
    return false;
  }
  if (!requiresFoldedSessionKeyAliasProof(normalizedKey)) {
    return true;
  }
  const eventId = matrixDmThreadEventId(normalizedKey);
  if (eventId) {
    const delivery = deliveryContextFromSession(entry);
    return delivery?.channel === "matrix" && delivery.threadId === eventId;
  }
  const { baseSessionKey, threadId } = parseThreadSessionSuffix(normalizedKey);
  const normalizedBaseKey = baseSessionKey ?? normalizedKey;
  const targetMatches = entryDeliveryTargets(entry).some((target) =>
    normalizedBaseKey.includes(target),
  );
  if (!targetMatches) {
    return false;
  }
  if (!threadId) {
    return true;
  }
  return entryThreadId(entry) === threadId;
}

export function hasMismatchedCaseSensitiveDeliveryProof(
  entry: SessionCanonicalDeliveryEvidence | undefined,
  normalizedKey: string,
): boolean {
  if (!entry || !requiresFoldedSessionKeyAliasProof(normalizedKey)) {
    return false;
  }
  const eventId = matrixDmThreadEventId(normalizedKey);
  if (eventId) {
    const delivery = deliveryContextFromSession(entry);
    return (
      (delivery?.channel !== undefined && delivery.channel !== "matrix") ||
      (delivery?.threadId !== undefined && delivery.threadId !== eventId)
    );
  }
  const { baseSessionKey, threadId } = parseThreadSessionSuffix(normalizedKey);
  const normalizedBaseKey = baseSessionKey ?? normalizedKey;
  const targets = entryDeliveryTargets(entry);
  if (targets.length > 0 && !targets.some((target) => normalizedBaseKey.includes(target))) {
    return true;
  }
  const storedThreadId = entryThreadId(entry);
  return Boolean(threadId && storedThreadId && storedThreadId !== threadId);
}

export function resolveDeliveryProvenCanonicalSessionKey(
  sessionKey: string,
  entry: SessionCanonicalDeliveryEvidence,
): string {
  const normalizedKey = normalizeStoreSessionKey(sessionKey);
  const delivery = deliveryContextFromSession(entry);
  const channel = delivery?.channel?.trim().toLowerCase();
  if (channel === "matrix" && typeof delivery?.threadId === "string") {
    const foldedEvent = matrixDmThreadEventId(normalizedKey);
    if (foldedEvent && foldedEvent === delivery.threadId.toLowerCase()) {
      return normalizedKey.slice(0, -foldedEvent.length) + delivery.threadId;
    }
  }
  const peerId =
    channel && delivery?.to ? normalizeConversationPeerId(channel, delivery.to) : undefined;
  if (!channel || !peerId) {
    return normalizedKey;
  }
  const parsedThread = parseThreadSessionSuffix(normalizedKey);
  const baseSessionKey = parsedThread.baseSessionKey ?? normalizedKey;
  const foldedBase = baseSessionKey.toLowerCase();
  let peerStart = -1;
  for (const peerKind of ["channel", "group"] as const) {
    const marker = `${channel}:${peerKind}:`;
    const nestedMarkerIndex = foldedBase.lastIndexOf(`:${marker}`);
    const markerIndex = foldedBase.startsWith(marker)
      ? 0
      : nestedMarkerIndex >= 0
        ? nestedMarkerIndex + 1
        : -1;
    if (markerIndex >= 0) {
      peerStart = Math.max(peerStart, markerIndex + marker.length);
    }
  }
  if (peerStart < 0) {
    return normalizedKey;
  }
  const storedPeerId = baseSessionKey.slice(peerStart);
  if (storedPeerId.toLowerCase() !== peerId.toLowerCase()) {
    return normalizedKey;
  }
  const threadId = parsedThread.threadId
    ? String(delivery?.threadId ?? parsedThread.threadId).trim()
    : undefined;
  const candidate = normalizeStoreSessionKey(
    `${baseSessionKey.slice(0, peerStart)}${peerId}${threadId ? `:thread:${threadId}` : ""}`,
  );
  return candidate !== normalizedKey &&
    foldedSessionKeyAliasCandidates(candidate).includes(normalizedKey) &&
    isConfirmedLowercasedLegacyAlias(entry, candidate)
    ? candidate
    : normalizedKey;
}

export function collectSessionEntryLookupKeys(sessionKey: string): string[] {
  const trimmedKey = sessionKey.trim();
  return trimmedKey
    ? [
        ...new Set([
          trimmedKey,
          ...foldedSessionKeyAliasCandidates(normalizeStoreSessionKey(trimmedKey)),
        ]),
      ]
    : [];
}

type SessionEntryCandidate = {
  entry: SessionEntry;
  sessionKey: string;
};

export function resolveSessionEntryCandidates(params: {
  entries: Iterable<SessionEntryCandidate>;
  sessionKey: string;
  canonicalKeys?: true;
}): {
  normalizedKey: string;
  existing: SessionEntryCandidate | undefined;
  legacyKeys: string[];
} {
  const trimmedKey = params.sessionKey.trim();
  const normalizedKey = normalizeStoreSessionKey(trimmedKey);
  const foldedLegacyKeys = foldedSessionKeyAliasCandidates(normalizedKey);
  const lookupKeys = params.canonicalKeys
    ? new Set([trimmedKey, normalizedKey, ...foldedLegacyKeys])
    : undefined;
  const entries = new Map<string, SessionEntryCandidate>();
  for (const candidate of params.entries) {
    if (!lookupKeys || lookupKeys.has(candidate.sessionKey)) {
      entries.set(candidate.sessionKey, candidate);
    }
  }
  const legacyKeySet = new Set<string>();
  const trimmedCandidate = entries.get(trimmedKey);
  if (
    trimmedKey !== normalizedKey &&
    trimmedCandidate &&
    !hasMismatchedCaseSensitiveDeliveryProof(trimmedCandidate.entry, normalizedKey)
  ) {
    legacyKeySet.add(trimmedKey);
  }
  let foldedLegacyEntry: SessionEntryCandidate | undefined;
  let foldedLegacyUpdatedAt = 0;
  for (const foldedLegacyKey of foldedLegacyKeys) {
    const candidate = entries.get(foldedLegacyKey);
    if (!candidate || !isConfirmedLowercasedLegacyAlias(candidate.entry, normalizedKey)) {
      continue;
    }
    legacyKeySet.add(foldedLegacyKey);
    const updatedAt = candidate.entry.updatedAt ?? 0;
    if (!foldedLegacyEntry || updatedAt > foldedLegacyUpdatedAt) {
      foldedLegacyEntry = candidate;
      foldedLegacyUpdatedAt = updatedAt;
    }
  }
  const exactEntry = entries.get(normalizedKey);
  const usableExactEntry = hasMismatchedCaseSensitiveDeliveryProof(exactEntry?.entry, normalizedKey)
    ? undefined
    : exactEntry;
  const exactKeyWins = requiresFoldedSessionKeyAliasProof(normalizedKey);
  const fallbackLegacyEntry =
    legacyKeySet.size > 0 &&
    !hasMismatchedCaseSensitiveDeliveryProof(trimmedCandidate?.entry, normalizedKey)
      ? trimmedCandidate
      : undefined;
  let existing = exactKeyWins
    ? (usableExactEntry ?? foldedLegacyEntry ?? fallbackLegacyEntry)
    : undefined;
  let existingUpdatedAt = existing?.entry.updatedAt ?? 0;
  if (!exactKeyWins) {
    for (const candidate of [usableExactEntry, foldedLegacyEntry, fallbackLegacyEntry]) {
      const candidateUpdatedAt = candidate?.entry.updatedAt ?? 0;
      if (candidate && (!existing || candidateUpdatedAt > existingUpdatedAt)) {
        existing = candidate;
        existingUpdatedAt = candidateUpdatedAt;
      }
    }
  }
  for (const [candidateKey, candidate] of entries) {
    if (params.canonicalKeys || candidateKey === normalizedKey) {
      continue;
    }
    if (normalizeStoreSessionKey(candidateKey) !== normalizedKey) {
      continue;
    }
    if (hasMismatchedCaseSensitiveDeliveryProof(candidate.entry, normalizedKey)) {
      continue;
    }
    legacyKeySet.add(candidateKey);
    const candidateUpdatedAt = candidate.entry.updatedAt ?? 0;
    if (!existing || candidateUpdatedAt > existingUpdatedAt) {
      existing = candidate;
      existingUpdatedAt = candidateUpdatedAt;
    }
  }
  return {
    normalizedKey,
    existing,
    legacyKeys: [...legacyKeySet],
  };
}

export function resolveSessionStoreEntryCore(params: {
  store: Record<string, SessionEntry>;
  sessionKey: string;
}): {
  normalizedKey: string;
  existing: SessionEntry | undefined;
  legacyKeys: string[];
} {
  const resolved = resolveSessionEntryCandidates({
    entries: Object.entries(params.store).map(([sessionKey, entry]) => ({ entry, sessionKey })),
    sessionKey: params.sessionKey,
  });
  return {
    normalizedKey: resolved.normalizedKey,
    existing: resolved.existing?.entry,
    legacyKeys: resolved.legacyKeys,
  };
}
