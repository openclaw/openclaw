import fs from "node:fs/promises";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

// Parent rollouts grow with every turn. The receipt and its sampling live in
// the parent's latest turns, so only the file's tail needs reading.
const ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;

type SampledReceiptQuery = {
  rolloutPath: string;
  agentPaths: ReadonlySet<string>;
  turnIds: ReadonlySet<string>;
};

type SampledReceipt = { id: string; agentPath: string; result: string };

/**
 * Reads native proof that parent model requests included a child's FINAL_ANSWER.
 *
 * Codex streams that envelope as a raw item only on threads started with raw
 * events; `thread/resume` cannot request them, so a parent resumed after a
 * Gateway restart never yields a live receipt. The rollout still records the
 * envelope's history sequence and, on each later item, the sequence the model
 * had sampled through. A later item in the same turn whose sampled sequence
 * covers the envelope is the positive acknowledgment. History replacement
 * (compaction) between the two voids it, so an unsampled result stays owed.
 *
 * The envelope names a worker, not an assignment: a reused worker can return
 * the same text twice. Callers correlate these receipts through the
 * assignment-aware receipt owner, oldest assignment first, like live receipts.
 */
export async function readCodexNativeSampledFinalAnswers(
  query: SampledReceiptQuery,
): Promise<SampledReceipt[]> {
  if (query.agentPaths.size === 0 || query.turnIds.size === 0) {
    return [];
  }
  const sampled: SampledReceipt[] = [];
  let unsampled: Array<SampledReceipt & { sequence: number; turnId: string }> = [];
  for (const record of await readRolloutTail(query.rolloutPath)) {
    if (record.type === "compacted") {
      unsampled = [];
      continue;
    }
    if (record.type !== "response_item" || !isRecord(record.payload)) {
      continue;
    }
    const metadata = isRecord(record.metadata) ? record.metadata : undefined;
    const turnId = readTurnId(record.payload);
    const envelope = readFinalAnswer(record.payload, query.agentPaths);
    if (envelope) {
      const sequence = readSequence(metadata, "history_sequence");
      if (sequence !== undefined && turnId && query.turnIds.has(turnId)) {
        unsampled.push({
          id: `rollout:${sequence}`,
          agentPath: envelope.author,
          result: envelope.result,
          sequence,
          turnId,
        });
      }
      continue;
    }
    const through = readSequence(metadata, "sampled_through_sequence");
    if (through === undefined || !turnId) {
      continue;
    }
    unsampled = unsampled.filter(({ sequence, turnId: envelopeTurnId, ...receipt }) => {
      if (envelopeTurnId !== turnId || through < sequence) {
        return true;
      }
      sampled.push(receipt);
      return false;
    });
  }
  return sampled;
}

async function readRolloutTail(rolloutPath: string): Promise<Record<string, unknown>[]> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(rolloutPath, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, ROLLOUT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    // A window that starts mid-file starts mid-record.
    if (length < size) {
      lines.shift();
    }
    return lines.flatMap((line) => {
      if (!line.trim()) {
        return [];
      }
      try {
        const record: unknown = JSON.parse(line);
        return isRecord(record) ? [record] : [];
      } catch {
        return [];
      }
    });
  } catch {
    // No readable rollout (ephemeral or archived thread) proves nothing.
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function readFinalAnswer(
  payload: Record<string, unknown>,
  agentPaths: ReadonlySet<string>,
): { author: string; result: string } | undefined {
  const { author, recipient, content } = payload;
  if (
    payload.type !== "agent_message" ||
    typeof author !== "string" ||
    typeof recipient !== "string" ||
    !agentPaths.has(author) ||
    !Array.isArray(content) ||
    content.length !== 1
  ) {
    return undefined;
  }
  const part: unknown = content[0];
  const text = isRecord(part) && part.type === "input_text" ? part.text : undefined;
  // Same envelope the live receipt parser accepts; quoted user text never matches.
  const prefix = `Message Type: FINAL_ANSWER\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`;
  return typeof text === "string" && text.startsWith(prefix)
    ? { author, result: text.slice(prefix.length) }
    : undefined;
}

function readTurnId(payload: Record<string, unknown>): string | undefined {
  const passthrough = payload.internal_chat_message_metadata_passthrough;
  const turnId = isRecord(passthrough) ? passthrough.turn_id : undefined;
  return typeof turnId === "string" && turnId ? turnId : undefined;
}

function readSequence(
  metadata: Record<string, unknown> | undefined,
  key: "history_sequence" | "sampled_through_sequence",
): number | undefined {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}
