import fs from "node:fs/promises";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

// Parent rollouts grow with every turn. The receipt and its sampling live in
// the parent's latest turns, so only the file's tail needs reading.
const ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;

type SampledReceiptQuery = {
  rolloutPath: string;
  agentPaths: ReadonlySet<string>;
  result: string;
  turnIds: ReadonlySet<string>;
};

/**
 * Finds native proof that a parent model request included a child's FINAL_ANSWER.
 *
 * Codex streams that envelope as a raw item only on threads started with raw
 * events; `thread/resume` cannot request them, so a parent resumed after a
 * Gateway restart never yields a live receipt. The rollout still records the
 * envelope's history sequence and, on each later item, the sequence the model
 * had sampled through. A later item in the same turn whose sampled sequence
 * covers the envelope is the positive acknowledgment. History replacement
 * (compaction) between the two voids it, so an unsampled result stays owed.
 */
export async function hasCodexNativeSampledFinalAnswer(
  query: SampledReceiptQuery,
): Promise<boolean> {
  const expected = normalizeResult(query.result);
  if (!expected || query.agentPaths.size === 0 || query.turnIds.size === 0) {
    return false;
  }
  let candidate: { sequence: number; turnId: string } | undefined;
  for (const record of await readRolloutTail(query.rolloutPath)) {
    if (record.type === "compacted") {
      candidate = undefined;
      continue;
    }
    if (record.type !== "response_item" || !isRecord(record.payload)) {
      continue;
    }
    const metadata = isRecord(record.metadata) ? record.metadata : undefined;
    const turnId = readTurnId(record.payload);
    const envelope = readFinalAnswer(record.payload, query.agentPaths);
    if (envelope !== undefined) {
      const sequence = readSequence(metadata, "history_sequence");
      candidate =
        normalizeResult(envelope) === expected &&
        sequence !== undefined &&
        turnId &&
        query.turnIds.has(turnId)
          ? { sequence, turnId }
          : candidate;
      continue;
    }
    const sampled = readSequence(metadata, "sampled_through_sequence");
    if (candidate && turnId === candidate.turnId && sampled !== undefined) {
      if (sampled >= candidate.sequence) {
        return true;
      }
    }
  }
  return false;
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
): string | undefined {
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
    ? text.slice(prefix.length)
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

function normalizeResult(result: string): string {
  // Native receipt families can differ in whitespace, as in the live receipt owner.
  return result.replace(/\s+/g, " ").trim();
}
