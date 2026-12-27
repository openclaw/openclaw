import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { asNullableRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { writeStableStringify } from "@openclaw/normalization-core/stable-stringify";
import {
  hasDisplayableSessionMessage,
  readSessionMessageDisplayContent,
  projectSessionTerminalReplyMessage,
} from "./session-projection-message-content.js";
import {
  readSessionMessageIdentity,
  sameAssistantPersistenceReceipt,
  type SessionMessageIdentity,
} from "./session-projection-message-identity.js";

const contentIdentityEncoder = new TextEncoder();

export function isToolUsePersistedFinalRow(message: unknown): boolean {
  const record = readRecord(message);
  return record?.["stopReason"] === "toolUse" && !isSessionProjectionToolContinuation(message);
}

type TerminalProjectionEntry = {
  message: unknown;
  identity: SessionMessageIdentity | null;
  live: boolean;
};

type TerminalProjectionRun = {
  message?: unknown;
  status: string;
  acceptedFinalMessageIdentities?: readonly string[];
};

export function isSessionProjectionToolContinuation(message: unknown): boolean {
  const record = readRecord(message);
  if (
    Array.isArray(record?.content) &&
    record.content.some((block) => {
      const type = readRecord(block)?.type;
      return type === "toolCall" || type === "toolUse" || type === "functionCall";
    })
  ) {
    return true;
  }
  return record?.stopReason === "toolUse" && !hasDisplayableSessionMessage(message);
}

function readPersistedFinalIdentity(message: unknown): string | null {
  const identity = readSessionMessageIdentity(message);
  if (identity?.externalSource) {
    return `import:${identity.role}:${identity.externalSource}`;
  }
  if (identity?.id && !identity.isImported) {
    return `id:${identity.role}:${identity.id}`;
  }
  if (identity?.sequence !== null && identity?.sequence !== undefined) {
    return `seq:${identity.role}:${identity.sequence}`;
  }
  if (identity?.role === "assistant" && !identity.isImported && identity.idempotencyKey) {
    return `key:assistant:${identity.idempotencyKey}`;
  }
  return null;
}

function hasCompatiblePersistedFinalIdentity(currentMessage: unknown, incomingMessage: unknown) {
  const current = readSessionMessageIdentity(currentMessage);
  const incoming = readSessionMessageIdentity(incomingMessage);
  if (!current || !incoming || current.role !== incoming.role) {
    return false;
  }
  if (current.isImported || incoming.isImported) {
    if (!current.isImported || !incoming.isImported) {
      return false;
    }
    if (current.externalSource && incoming.externalSource) {
      return current.externalSource === incoming.externalSource;
    }
    return (
      current.sequence !== null &&
      incoming.sequence !== null &&
      current.sequence === incoming.sequence
    );
  }
  if (sameAssistantPersistenceReceipt(current, incoming)) {
    return true;
  }
  if (current.id && incoming.id) {
    return current.id === incoming.id;
  }
  return (
    current.sequence !== null &&
    incoming.sequence !== null &&
    current.sequence === incoming.sequence
  );
}

export function readFinalContentIdentity(message: unknown): string | null {
  const terminalMessage = projectSessionTerminalReplyMessage(message);
  const display = readSessionMessageDisplayContent(terminalMessage);
  if (!display.text && !display.hasNonText) {
    return null;
  }
  const identity = readSessionMessageIdentity(message);
  const record = readRecord(terminalMessage);
  const metadata = readRecord(record?.["__openclaw"]);
  const hash = sha256.create();
  try {
    writeStableStringify(
      [
        identity?.role ?? "assistant",
        display.text,
        display.hasNonText ? (record?.content ?? null) : null,
        metadata?.media ?? null,
        identity?.isImported
          ? [
              metadata?.importedFrom ?? null,
              metadata?.cliSessionId ?? null,
              metadata?.externalId ?? null,
            ]
          : null,
      ],
      (chunk) => hash.update(contentIdentityEncoder.encode(chunk)),
    );
    return `content:sha256:${bytesToHex(hash.digest())}`;
  } catch {
    return null;
  } finally {
    hash.destroy();
  }
}

function hasTerminalStopReason(message: unknown): boolean {
  const stopReason = readRecord(message)?.stopReason;
  return (
    stopReason === "stop" ||
    stopReason === "length" ||
    stopReason === "error" ||
    stopReason === "aborted" ||
    stopReason === "end_turn"
  );
}

export function readSessionProjectionFinalMessageIdentity(message: unknown): string | null {
  if (!hasDisplayableSessionMessage(message)) {
    return null;
  }
  return readPersistedFinalIdentity(message) ?? readFinalContentIdentity(message);
}

export function canRecoverSessionProjectionFinal(
  currentMessage: unknown,
  incomingMessage: unknown,
): boolean {
  if (hasDisplayableSessionMessage(currentMessage)) {
    return false;
  }
  const currentIdentity = readPersistedFinalIdentity(currentMessage);
  return (
    currentIdentity === null || hasCompatiblePersistedFinalIdentity(currentMessage, incomingMessage)
  );
}

export function hasSessionProjectionAcceptedFinal(
  run: TerminalProjectionRun | undefined,
  message: unknown,
): boolean {
  const identity = readSessionProjectionFinalMessageIdentity(message);
  return Boolean(
    identity &&
    run &&
    (run.acceptedFinalMessageIdentities?.includes(identity) ||
      readSessionProjectionFinalMessageIdentity(run.message) === identity),
  );
}

export function findUniqueSnapshotTerminalMatch(
  current: TerminalProjectionEntry,
  matches: readonly TerminalProjectionEntry[],
  run: TerminalProjectionRun | undefined,
  snapshot: readonly TerminalProjectionEntry[],
): { entry: TerminalProjectionEntry; inferred: boolean } | null {
  if (
    !current.live ||
    current.identity?.role !== "assistant" ||
    current.identity.id ||
    current.identity.sequence !== null ||
    !run ||
    run.status === "streaming" ||
    matches.length === 0
  ) {
    return null;
  }
  const terminalContent = readFinalContentIdentity(current.message);
  if (!terminalContent || readFinalContentIdentity(run.message) !== terminalContent) {
    return null;
  }
  let snapshotIndexes: Map<TerminalProjectionEntry, number> | undefined;
  let firstUserIndex = -1;
  let lastAssistantIndex = -1;
  const ensureRunIndexes = (): void => {
    if (snapshotIndexes) {
      return;
    }
    const runId = current.identity?.runId;
    const indexes = new Map<TerminalProjectionEntry, number>();
    if (runId) {
      snapshot.forEach((candidate, index) => {
        if (candidate.identity?.runId === runId) {
          if (!indexes.has(candidate)) {
            indexes.set(candidate, index);
          }
          if (candidate.identity.role === "user" && firstUserIndex < 0) {
            firstUserIndex = index;
          } else if (candidate.identity.role === "assistant") {
            lastAssistantIndex = index;
          }
        }
      });
    }
    snapshotIndexes = indexes;
  };
  const hasTerminalSnapshotPosition = (
    entry: TerminalProjectionEntry,
    requireUser: boolean,
  ): boolean => {
    const runId = current.identity?.runId;
    if (!runId || entry.identity?.runId !== runId) {
      return false;
    }
    ensureRunIndexes();
    const entryIndex = snapshotIndexes?.get(entry);
    return (
      entryIndex !== undefined &&
      lastAssistantIndex <= entryIndex &&
      (requireUser ? firstUserIndex >= 0 && firstUserIndex < entryIndex : lastAssistantIndex >= 0)
    );
  };
  const durableTerminalMatches = matches.filter((entry) => {
    const metadata = readRecord(readRecord(entry.message)?.["__openclaw"]);
    return (
      (metadata?.runTerminal === true ||
        (entry.identity?.runId === current.identity?.runId &&
          (hasTerminalStopReason(entry.message) ||
            (isToolUsePersistedFinalRow(entry.message) &&
              hasTerminalSnapshotPosition(entry, false)))) ||
        hasTerminalSnapshotPosition(entry, true)) &&
      readFinalContentIdentity(entry.message) === terminalContent
    );
  });
  const entry = durableTerminalMatches.length === 1 ? durableTerminalMatches[0] : undefined;
  if (!entry) {
    return null;
  }
  const metadata = readRecord(readRecord(entry.message)?.["__openclaw"]);
  return {
    entry,
    inferred: metadata?.runTerminal !== true && !hasTerminalStopReason(entry.message),
  };
}

export function isUnsequencedLiveTerminal(
  current: TerminalProjectionEntry,
  run: TerminalProjectionRun | undefined,
): boolean {
  return Boolean(
    current.live &&
    current.identity?.role === "assistant" &&
    !current.identity.id &&
    current.identity.sequence === null &&
    run &&
    run.status !== "streaming" &&
    readFinalContentIdentity(current.message) === readFinalContentIdentity(run.message),
  );
}

/** A run that answered several messages ends with one final that joins its saved replies. */
export function isTerminalCoveredBySnapshotReplies(
  current: TerminalProjectionEntry,
  run: TerminalProjectionRun | undefined,
  snapshot: readonly TerminalProjectionEntry[],
): boolean {
  const runId = current.identity?.runId;
  if (!runId || !isUnsequencedLiveTerminal(current, run)) {
    return false;
  }
  const terminal = readSessionMessageDisplayContent(
    projectSessionTerminalReplyMessage(current.message),
  );
  if (terminal.hasNonText) {
    return false;
  }
  let rest = terminal.text;
  let replies = 0;
  for (const { identity, message } of snapshot) {
    if (
      !rest ||
      identity?.role !== "assistant" ||
      identity.runId !== runId ||
      !identity.id ||
      identity.isImported
    ) {
      continue;
    }
    const { text } = readSessionMessageDisplayContent(message);
    const next = rest.slice(text.length);
    if (text && rest.startsWith(text) && (!next || /^\s*\n/u.test(next))) {
      rest = next.trimStart();
      replies += 1;
    }
  }
  return !rest && replies > 1;
}
