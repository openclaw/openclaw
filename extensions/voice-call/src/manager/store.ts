import { randomUUID } from "node:crypto";
import type {
  PluginStateEntry,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalVoiceCallStateRuntime, type VoiceCallStateRuntime } from "../runtime-state.js";
import { CallRecordSchema, TerminalStates, type CallId, type CallRecord } from "../types.js";
import {
  MAX_CALL_REPLAY_KEYS,
  rememberManagerReplayKey,
  trimCallReplayKeys,
} from "./replay-keys.js";

const CALL_RECORD_EVENTS_NAMESPACE = "call-record-events";
const CALL_RECORD_EVENT_CHUNKS_NAMESPACE = "call-record-event-chunks";
export const MAX_CALL_RECORD_EVENTS = 1000;
/** Extra metadata entries retained so pruning can safely trim oldest rows. */
const CALL_RECORD_EVENT_META_MAX_ENTRIES = MAX_CALL_RECORD_EVENTS + 100;
const MAX_CHUNKS_PER_CALL_RECORD_EVENT = 48;
const CALL_RECORD_CHUNK_MAX_ENTRIES =
  MAX_CALL_RECORD_EVENTS * MAX_CHUNKS_PER_CALL_RECORD_EVENT + MAX_CHUNKS_PER_CALL_RECORD_EVENT;
/** Raw UTF-8 bytes stored per call record chunk before base64 encoding. */
const RAW_CALL_RECORD_CHUNK_BYTES = 47 * 1024;
const CALL_RECORD_READ_BATCH_KEYS = 128;
let callRecordEventSequence = 0;
/**
 * Newest ordering stamp this process has produced or read. Host clocks can step backward (seen on
 * WSL2), so raw wall-clock stamps would let a later snapshot sort before an earlier one.
 */
let lastCallRecordPersistedAt = 0;

type CallRecordEventMeta = {
  chunkCount: number;
  byteLength: number;
  persistedAt?: number;
  sequence?: number;
};

type CallRecordEventChunk = {
  index: number;
  dataBase64: string;
};

type CallRecordEventRow = PluginStateEntry<CallRecordEventMeta>;

type CallRecordStateStores = {
  events: PluginStateKeyedStore<CallRecordEventMeta, 2>;
  chunks: PluginStateKeyedStore<CallRecordEventChunk, 2>;
};

type CallRecordChunkResults = Awaited<ReturnType<CallRecordStateStores["chunks"]["lookupMany"]>>;

function createCallRecordStateStores(
  storePath: string,
  stateRuntime?: VoiceCallStateRuntime["state"],
): CallRecordStateStores {
  const state = stateRuntime ?? getOptionalVoiceCallStateRuntime()?.state;
  if (!state) {
    throw new Error("Voice Call state runtime not initialized");
  }
  const env = { ...process.env, OPENCLAW_STATE_DIR: storePath };
  return {
    events: state.openKeyedStoreV2<CallRecordEventMeta>({
      namespace: CALL_RECORD_EVENTS_NAMESPACE,
      maxEntries: CALL_RECORD_EVENT_META_MAX_ENTRIES,
      env,
    }),
    chunks: state.openKeyedStoreV2<CallRecordEventChunk>({
      namespace: CALL_RECORD_EVENT_CHUNKS_NAMESPACE,
      maxEntries: CALL_RECORD_CHUNK_MAX_ENTRIES,
      env,
    }),
  };
}

/** Open call stores and log failures instead of breaking restore paths. */
function tryCreateCallRecordStateStores(
  storePath: string,
  stateRuntime?: VoiceCallStateRuntime["state"],
): CallRecordStateStores | null {
  try {
    return createCallRecordStateStores(storePath, stateRuntime);
  } catch (err) {
    console.error("[voice-call] Failed to open SQLite call record store:", err);
    return null;
  }
}

function buildChunkKey(eventKey: string, index: number): string {
  return `${eventKey}:chunk:${String(index).padStart(4, "0")}`;
}

/**
 * Allocate monotonic ordering metadata for newly persisted call records.
 *
 * `persistedAt` must advance on every write even when the host clock steps backward, so restore
 * order keeps matching write order and an ended call cannot be resurrected by an older snapshot.
 */
function nextCallRecordOrder(): { persistedAt: number; sequence: number } {
  const sequence = callRecordEventSequence;
  callRecordEventSequence = (callRecordEventSequence + 1) % 1_000_000;
  lastCallRecordPersistedAt = Math.max(Date.now(), lastCallRecordPersistedAt + 1);
  return { persistedAt: lastCallRecordPersistedAt, sequence };
}

function parseEventKeySequence(key: string): number {
  const match = /^event:[^:]+:(\d+):/.exec(key);
  const sequence = match?.[1];
  return sequence ? Number.parseInt(sequence, 10) : 0;
}

function callRecordPersistedAt(row: CallRecordEventRow): number {
  return row.value?.persistedAt ?? row.createdAt;
}

/** Eviction must drop the same prefix that history and restore replay, including legacy rows. */
function compareCallRecordOrder(a: CallRecordEventRow, b: CallRecordEventRow): number {
  return (
    callRecordPersistedAt(a) - callRecordPersistedAt(b) ||
    (a.value?.sequence ?? parseEventKeySequence(a.key)) -
      (b.value?.sequence ?? parseEventKeySequence(b.key)) ||
    a.key.localeCompare(b.key)
  );
}

/** Truncate oversized call records to fit the bounded plugin state chunk budget. */
function prepareVoiceCallRecordForStorage(call: CallRecord): string {
  let boundedCall = call;
  if (call.processedEventIds.length > MAX_CALL_REPLAY_KEYS) {
    boundedCall = {
      ...call,
      processedEventIds: [...call.processedEventIds],
    };
    trimCallReplayKeys(boundedCall.processedEventIds);
  }
  const serialized = JSON.stringify(boundedCall);
  const maxBytes = RAW_CALL_RECORD_CHUNK_BYTES * MAX_CHUNKS_PER_CALL_RECORD_EVENT;
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return serialized;
  }
  const transcriptEntries = boundedCall.transcript.length;
  const metadata = {
    ...boundedCall.metadata,
    voiceCallPersistence: {
      transcriptTruncated: true,
      originalTranscriptEntries: transcriptEntries,
    },
  };
  const candidateInputs = [
    { transcript: call.transcript.slice(-20), metadata },
    { transcript: [], metadata },
    {
      transcript: [],
      metadata: {
        voiceCallPersistence: {
          transcriptTruncated: true,
          originalTranscriptEntries: transcriptEntries,
          metadataTruncated: true,
        },
      },
    },
  ];
  for (const candidateInput of candidateInputs) {
    const candidate = CallRecordSchema.parse({
      ...boundedCall,
      ...candidateInput,
    });
    const candidateJson = JSON.stringify(candidate);
    if (Buffer.byteLength(candidateJson, "utf8") <= maxBytes) {
      return candidateJson;
    }
  }
  return serialized;
}

/** Encode one bounded record; chunks are produced only when requested by the writer. */
function encodeCallRecordEvent(call: CallRecord) {
  const serialized = prepareVoiceCallRecordForStorage(call);
  const buffer = Buffer.from(serialized, "utf8");
  const chunkCount = Math.max(1, Math.ceil(buffer.byteLength / RAW_CALL_RECORD_CHUNK_BYTES));
  if (chunkCount > MAX_CHUNKS_PER_CALL_RECORD_EVENT) {
    throw new Error(
      `voice-call record exceeds SQLite chunk limit (${chunkCount}/${MAX_CHUNKS_PER_CALL_RECORD_EVENT})`,
    );
  }
  return {
    meta: { chunkCount, byteLength: buffer.byteLength },
    chunk(index: number): CallRecordEventChunk {
      const chunk = buffer.subarray(
        index * RAW_CALL_RECORD_CHUNK_BYTES,
        (index + 1) * RAW_CALL_RECORD_CHUNK_BYTES,
      );
      return { index, dataBase64: chunk.toString("base64") };
    },
  };
}

async function pruneCallRecordEvents(
  stores: CallRecordStateStores,
  incomingEntries = 0,
): Promise<void> {
  const retainedLimit = Math.max(0, MAX_CALL_RECORD_EVENTS - incomingEntries);
  if ((await stores.events.count()) <= retainedLimit) {
    return;
  }
  const rows = await stores.events.entries();
  if (rows.length <= retainedLimit) {
    return;
  }
  const sorted = rows.toSorted(compareCallRecordOrder);
  for (const row of sorted.slice(0, rows.length - retainedLimit)) {
    await stores.events.delete(row.key);
    for (let index = 0; index < row.value?.chunkCount; index += 1) {
      await stores.chunks.delete(buildChunkKey(row.key, index));
    }
  }
}

function isValidCallRecordChunkCount(chunkCount: number): boolean {
  return (
    Number.isSafeInteger(chunkCount) &&
    chunkCount >= 1 &&
    chunkCount <= MAX_CHUNKS_PER_CALL_RECORD_EVENT
  );
}

function readCallRecordEvent(
  meta: CallRecordEventMeta,
  records: CallRecordChunkResults,
): CallRecord | null {
  if (!isValidCallRecordChunkCount(meta.chunkCount)) {
    return null;
  }
  const chunks: Buffer[] = [];
  for (let index = 0; index < meta.chunkCount; index += 1) {
    const result = records[index];
    if (result && !result.ok) {
      throw result.error;
    }
    const chunk = result?.value;
    if (!chunk || chunk.index !== index) {
      return null;
    }
    chunks.push(Buffer.from(chunk.dataBase64, "base64"));
  }
  const serialized = Buffer.concat(chunks, meta.byteLength).toString("utf8");
  try {
    return CallRecordSchema.parse(JSON.parse(serialized));
  } catch {
    return null;
  }
}

/** Read all persisted call records in stable persisted order. */
async function readCallRecordEvents(stores: CallRecordStateStores): Promise<CallRecord[]> {
  // Keep storage error precedence while decoding chunks; replay order applies to complete records.
  const entries = (await stores.events.entries()).toSorted(
    (a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key),
  );
  const sqliteCalls: { call: CallRecord; entry: CallRecordEventRow }[] = [];
  let batchEnd = 0;
  let chunkOffset = 0;
  let chunkRecords: CallRecordChunkResults | undefined;
  for (const [entryIndex, entry] of entries.entries()) {
    if (entryIndex >= batchEnd) {
      const keys: string[] = [];
      for (let next = entryIndex; ; next++) {
        const row = entries[next];
        if (!row) {
          break;
        }
        const chunkCount = row.value?.chunkCount;
        // Stop before malformed metadata so it cannot overtake an earlier chunk error.
        if (
          !isValidCallRecordChunkCount(chunkCount) ||
          keys.length + chunkCount > CALL_RECORD_READ_BATCH_KEYS
        ) {
          break;
        }
        for (let index = 0; index < chunkCount; index++) {
          keys.push(buildChunkKey(row.key, index));
        }
        batchEnd = next + 1;
      }
      chunkRecords = keys.length > 0 ? await stores.chunks.lookupMany(keys) : undefined;
      chunkOffset = 0;
    }
    const records = chunkRecords?.slice(chunkOffset, chunkOffset + entry.value.chunkCount) ?? [];
    const call = readCallRecordEvent(entry.value, records);
    if (chunkRecords) {
      chunkOffset += entry.value.chunkCount;
    }
    if (call) {
      sqliteCalls.push({ call, entry });
    }
  }
  return sqliteCalls
    .toSorted((a, b) => compareCallRecordOrder(a.entry, b.entry))
    .map(({ call, entry }) => {
      // Seed the monotonic stamp so a clock that stepped back before this restart still cannot
      // persist a snapshot older than the newest one already on disk.
      lastCallRecordPersistedAt = Math.max(lastCallRecordPersistedAt, callRecordPersistedAt(entry));
      return call;
    });
}

export async function persistCallRecord(
  storePath: string,
  call: CallRecord,
  stateRuntime?: VoiceCallStateRuntime["state"],
  options?: { assertCurrent?: () => void },
): Promise<void> {
  try {
    const stores = createCallRecordStateStores(storePath, stateRuntime);
    const order = nextCallRecordOrder();
    const eventKey = `event:${order.persistedAt.toString(36)}:${String(order.sequence).padStart(6, "0")}:${randomUUID()}`;
    // Capture the snapshot before chunk writes yield to later call mutations.
    const encoded = encodeCallRecordEvent(call);
    for (let index = 0; index < encoded.meta.chunkCount; index += 1) {
      await stores.chunks.register(buildChunkKey(eventKey, index), encoded.chunk(index));
    }
    if (options?.assertCurrent) {
      // Keep guarded registration as the final await. Its caller can install the same snapshot in
      // memory without an authority gap after durable write admission.
      await pruneCallRecordEvents(stores, 1);
      await stores.events.register(eventKey, { ...encoded.meta, ...order }, options);
    } else {
      // Existing callers publish before pruning and surface pruning failures with that snapshot
      // still readable. Preserve that recovery contract for ordinary call-state writes.
      await stores.events.register(eventKey, { ...encoded.meta, ...order });
      await pruneCallRecordEvents(stores);
    }
  } catch (err) {
    console.error("[voice-call] Failed to persist call record:", err);
    throw err;
  }
}

/** Restore active calls, interrupted deliveries, and event indexes from persisted records. */
export async function loadActiveCallsFromStore(
  storePath: string,
  stateRuntime?: VoiceCallStateRuntime["state"],
) {
  const stores = tryCreateCallRecordStateStores(storePath, stateRuntime);
  let calls: CallRecord[] = [];
  try {
    calls = stores ? await readCallRecordEvents(stores) : [];
  } catch (err) {
    console.error("[voice-call] Failed to read SQLite call records:", err);
  }
  const callMap = new Map<CallId, CallRecord>();
  for (const call of calls) {
    // Reinsert so iteration follows the latest retained snapshot for each call.
    callMap.delete(call.callId);
    callMap.set(call.callId, call);
  }

  const activeCalls = new Map<CallId, CallRecord>();
  const interruptedDeliveries: CallRecord[] = [];
  const processedEventIds = new Set<string>();

  for (const [callId, call] of callMap) {
    trimCallReplayKeys(call.processedEventIds);
    for (const eventId of call.processedEventIds) {
      rememberManagerReplayKey(processedEventIds, eventId);
    }
    if (
      [call.metadata?.callReport, call.metadata?.liveTranscriptDelivery].some(
        (status) =>
          status !== null &&
          typeof status === "object" &&
          "status" in status &&
          status.status === "pending",
      )
    ) {
      interruptedDeliveries.push(call);
    }
    if (TerminalStates.has(call.state)) {
      continue;
    }
    activeCalls.set(callId, call);
  }

  return { activeCalls, interruptedDeliveries, processedEventIds };
}

/** Resolve an internal ID or retained provider alias to its newest logical call snapshot. */
export async function findCallInStore(
  storePath: string,
  callId: string,
  stateRuntime?: VoiceCallStateRuntime["state"],
): Promise<CallRecord | undefined> {
  // Admission and status must distinguish unavailable history from an absent call.
  const calls = await readCallRecordEvents(createCallRecordStateStores(storePath, stateRuntime));
  const match =
    calls.findLast((call) => call.callId === callId) ??
    calls.findLast((call) => call.providerCallId === callId);
  return match ? calls.findLast((call) => call.callId === match.callId) : undefined;
}

export async function getCallHistoryFromStore(
  storePath: string,
  limit = 50,
  stateRuntime?: VoiceCallStateRuntime["state"],
): Promise<CallRecord[]> {
  if (limit <= 0) {
    return [];
  }
  const stores = tryCreateCallRecordStateStores(storePath, stateRuntime);
  if (stores) {
    try {
      return (await readCallRecordEvents(stores)).slice(-limit);
    } catch (err) {
      console.error("[voice-call] Failed to read SQLite call history:", err);
    }
  }
  return [];
}
