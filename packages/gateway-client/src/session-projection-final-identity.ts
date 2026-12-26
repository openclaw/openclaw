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
  isPersistedIdentity,
  readSessionMessageIdentity,
  sameTranscriptIdentity,
  type SessionMessageIdentity,
  type SessionProjectionEntry,
} from "./session-projection-message-identity.js";

const contentIdentityEncoder = new TextEncoder();

export function isWholeAnswerReceipt(entry: SessionProjectionEntry): boolean {
  const id = entry.identity;
  if (
    !entry.live ||
    id?.role !== "assistant" ||
    !id.runId ||
    id.isImported ||
    isPersistedIdentity(id)
  ) {
    return false;
  }
  const meta = readRecord(readRecord(entry.message)?.["__openclaw"]);
  return Boolean(
    id.idempotencyKey &&
    meta?.receiptStart === 0 &&
    meta.runId === id.runId &&
    meta.idempotencyKey === id.idempotencyKey,
  );
}

export function receiptMessageId(identity: SessionMessageIdentity) {
  return isPersistedIdentity(identity) ? identity.id : (identity.receiptId ?? null);
}

export function matchesReceiptTarget(
  receipt: { idempotencyKey?: string | null; receiptId?: string },
  target: SessionMessageIdentity,
): boolean {
  return receipt.idempotencyKey
    ? receipt.idempotencyKey === target.idempotencyKey
    : Boolean(receipt.receiptId && receipt.receiptId === receiptMessageId(target));
}

export function sameAssistantPersistenceReceipt(
  left: SessionMessageIdentity | null,
  right: SessionMessageIdentity | null,
): boolean {
  if (
    left?.role !== "assistant" ||
    right?.role !== "assistant" ||
    left.isImported ||
    right.isImported ||
    !left.runId ||
    left.runId !== right.runId
  ) {
    return false;
  }
  return isPersistedIdentity(left)
    ? !isPersistedIdentity(right) && matchesReceiptTarget(right, left)
    : matchesReceiptTarget(left, right);
}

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

function readPersistedFinalIdentity(identity: SessionMessageIdentity | null): string | null {
  if (identity?.externalSource) {
    return `import:${identity.role}:${identity.externalSource}`;
  }
  if (identity?.id && !identity.isImported) {
    return `id:${identity.role}:${identity.id}`;
  }
  if (identity?.sequence !== null && identity?.sequence !== undefined) {
    return `seq:${identity.role}:${identity.sequence}`;
  }
  if (identity?.role === "assistant" && !identity.isImported) {
    if (identity.idempotencyKey) {
      return `key:assistant:${identity.idempotencyKey}`;
    }
    if (identity.runId && identity.receiptId) {
      return `receipt:assistant:${JSON.stringify([identity.runId, identity.receiptId])}`;
    }
  }
  return null;
}

export function readFinalContentIdentity(
  message: unknown,
  preparedIdentity?: SessionMessageIdentity | null,
): string | null {
  const terminalMessage = projectSessionTerminalReplyMessage(message);
  const display = readSessionMessageDisplayContent(terminalMessage);
  if (!display.text && !display.hasNonText) {
    return null;
  }
  const identity =
    preparedIdentity === undefined ? readSessionMessageIdentity(message) : preparedIdentity;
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
  const identity = readSessionMessageIdentity(message);
  return readPersistedFinalIdentity(identity) ?? readFinalContentIdentity(message, identity);
}

export function canRecoverSessionProjectionFinal(
  currentMessage: unknown,
  incomingMessage: unknown,
): boolean {
  const current = readSessionMessageIdentity(currentMessage);
  if (!readPersistedFinalIdentity(current)) {
    return true;
  }
  const incoming = readSessionMessageIdentity(incomingMessage);
  return (
    sameTranscriptIdentity(current, incoming, true) ||
    sameAssistantPersistenceReceipt(current, incoming)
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

const directMatch = { inferred: false };

export function findUniqueSnapshotTerminalMatch(
  current: TerminalProjectionEntry,
  matches: readonly TerminalProjectionEntry[],
  run: TerminalProjectionRun | undefined,
  snapshot: readonly TerminalProjectionEntry[],
  allowOrdinary = false,
): { entry?: TerminalProjectionEntry; inferred: boolean } | null {
  if (!matches.length) {
    return null;
  }
  const single = allowOrdinary && matches.length === 1 ? matches[0] : undefined;
  const ordinary = single ? directMatch : null;
  if (
    !current.live ||
    current.identity?.role !== "assistant" ||
    current.identity.id ||
    current.identity.sequence !== null ||
    !run ||
    run.status === "streaming"
  ) {
    return ordinary;
  }
  const terminalContent = readFinalContentIdentity(current.message, current.identity);
  if (
    current.message !== run.message &&
    terminalContent !== readFinalContentIdentity(run.message)
  ) {
    return ordinary;
  }
  const receipt =
    single && sameAssistantPersistenceReceipt(single.identity, current.identity)
      ? directMatch
      : null;
  if (!terminalContent) {
    return receipt;
  }
  const runId = current.identity.runId;
  let tail: number | undefined;
  let match = null;
  for (const entry of matches) {
    const metadata = readRecord(readRecord(entry.message)?.["__openclaw"]);
    const sameRun = entry.identity?.runId === runId;
    const inferred =
      metadata?.runTerminal !== true && !(sameRun && hasTerminalStopReason(entry.message));
    if (inferred) {
      if (!runId || !sameRun) {
        continue;
      }
      const index = (tail ??= snapshot.findLastIndex(
        ({ identity }) => identity?.runId === runId && identity.role === "assistant",
      ));
      if (
        snapshot[index] !== entry ||
        (!isToolUsePersistedFinalRow(entry.message) &&
          !snapshot.some(
            ({ identity }, i) => i < index && identity?.runId === runId && identity.role === "user",
          ))
      ) {
        continue;
      }
    }
    if (readFinalContentIdentity(entry.message, entry.identity) === terminalContent) {
      if (match) {
        return null;
      }
      match = inferred ? { entry, inferred } : directMatch;
    }
  }
  return match ?? receipt;
}
