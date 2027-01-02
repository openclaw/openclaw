import path from "node:path";
import {
  isPathStrictlyInside,
  readFileWindowFully,
  root as openSafeFilesystemRoot,
} from "openclaw/plugin-sdk/file-access-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readCodexNativeFinalAnswer } from "./native-subagent-notification.js";
import { isJsonObject } from "./protocol.js";

const ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;

type SampledReceiptQuery = {
  localCodexHome: string;
  threadId: string;
  rolloutPath: string;
  agentPaths: ReadonlySet<string>;
  turnIds: ReadonlySet<string>;
};

type SampledReceipt = { id: string; agentPath: string; result: string };

export async function readCodexNativeSampledFinalAnswers(
  query: SampledReceiptQuery,
): Promise<SampledReceipt[]> {
  if (query.agentPaths.size === 0 || query.turnIds.size === 0) {
    return [];
  }
  const sampled: SampledReceipt[] = [];
  let unsampled: Array<SampledReceipt & { sequence: number; turnId: string }> = [];
  for (const record of await readRolloutTail(query)) {
    if (record.type === "compacted") {
      unsampled = [];
      continue;
    }
    if (record.type !== "response_item" || !isJsonObject(record.payload)) {
      continue;
    }
    const metadata = isRecord(record.metadata) ? record.metadata : undefined;
    const turnId = readTurnId(record.payload);
    const envelope = readCodexNativeFinalAnswer(record.payload);
    if (envelope && query.agentPaths.has(envelope.author)) {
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

async function readRolloutTail({
  localCodexHome,
  threadId,
  rolloutPath,
}: SampledReceiptQuery): Promise<Record<string, unknown>[]> {
  if (
    !path.isAbsolute(rolloutPath) ||
    !isPathStrictlyInside(path.join(localCodexHome, "sessions"), rolloutPath) ||
    !path.basename(rolloutPath).endsWith(`-${threadId}.jsonl`)
  ) {
    return [];
  }
  try {
    const home = await openSafeFilesystemRoot(localCodexHome, {
      symlinks: "reject",
      hardlinks: "reject",
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    await using opened = await home.open(path.relative(localCodexHome, rolloutPath));
    const {
      handle,
      stat: { size },
    } = opened;
    const length = Math.min(size, ROLLOUT_TAIL_BYTES + 1);
    const buffer = Buffer.alloc(length);
    if ((await readFileWindowFully(handle, buffer, size - length)) !== length) {
      return [];
    }
    const header = length === size ? buffer : Buffer.alloc(1024 * 1024);
    if (header !== buffer && (await readFileWindowFully(handle, header, 0)) !== header.length) {
      return [];
    }
    const newline = header.indexOf(10);
    if (newline < 0) {
      return [];
    }
    const meta: unknown = JSON.parse(header.toString("utf8", 0, newline));
    if (
      !isRecord(meta) ||
      meta.type !== "session_meta" ||
      !isRecord(meta.payload) ||
      meta.payload.id !== threadId
    ) {
      return [];
    }
    const lines = buffer.toString("utf8").split("\n");
    lines.shift();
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
    return [];
  }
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
