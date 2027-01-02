import {
  getSessionActorStorageBinding,
  type captureSessionActorStorageOwner,
} from "../config/sessions/session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "../config/sessions/session-actor-storage-result.js";
import { IncognitoSessionMissingError } from "../state/incognito-session-error.js";
import type { TrajectoryRuntimeRetentionPolicy } from "./runtime-retention.contract.js";
import type {
  SerializedTrajectoryEvent,
  SqliteTrajectoryRuntimeAppend,
} from "./runtime-store.contract.js";
import type { TrajectoryEvent } from "./types.js";

function emptyBatch() {
  return {
    events: new Map<SerializedTrajectoryEvent, number>(),
    bytes: 0,
    discardPrevious: false,
  };
}

export class PendingTrajectoryQueue {
  private batch = emptyBatch();

  constructor(
    private readonly maxBytes: number,
    private readonly onFirstEviction?: (queuedBytes: number) => void,
  ) {}

  get size() {
    return this.batch.events.size;
  }

  get bytes() {
    return this.batch.bytes;
  }

  get discardPrevious() {
    return this.batch.discardPrevious;
  }

  enqueue(event: SerializedTrajectoryEvent, lineBytes: number) {
    const bytes = lineBytes + 1;
    this.batch.events.set(event, bytes);
    this.batch.bytes += bytes;
    if (this.batch.bytes > this.maxBytes) {
      this.trim();
    }
  }

  take() {
    const batch = this.batch;
    this.batch = emptyBatch();
    return batch;
  }

  restore(batch: ReturnType<typeof emptyBatch>) {
    if (this.batch.discardPrevious) {
      return;
    }
    for (const [event, bytes] of this.batch.events) {
      batch.events.set(event, bytes);
    }
    batch.bytes += this.batch.bytes;
    this.batch = batch;
    this.trim();
  }

  private trim() {
    const batch = this.batch;
    if (!batch.discardPrevious && batch.bytes > this.maxBytes && batch.events.size > 1) {
      this.onFirstEviction?.(batch.bytes);
    }
    while (batch.bytes > this.maxBytes && batch.events.size > 1) {
      const [oldest, bytes] = batch.events.entries().next().value!;
      batch.events.delete(oldest);
      batch.bytes -= bytes;
      batch.discardPrevious = true;
    }
  }
}

export function createMemoryTrajectoryRuntimeSink(
  source: NonNullable<ReturnType<typeof captureSessionActorStorageOwner>>,
  params: {
    sessionId: string;
    sessionKey?: string;
    maxRuntimeFileBytes: number;
    readRetentionPolicy?: () => TrajectoryRuntimeRetentionPolicy;
    assertCommitAllowed?: () => void;
  },
) {
  const { authority } = source;
  const sessionKey =
    params.sessionKey ??
    source.owner?.readSessionById(params.sessionId, authority)?.sessionKey ??
    source.binding?.actor.target.sessionKey;
  const selected = () => {
    const binding = getSessionActorStorageBinding({}) ?? source.binding;
    return binding?.agentId === source.agentId &&
      binding.path === source.path &&
      binding.actor.target.sessionKey === sessionKey
      ? binding
      : undefined;
  };
  const bound = selected();
  const current = bound
    ? bound.actor.snapshot(authority)
    : sessionKey
      ? source.owner?.readSession(sessionKey, authority)
      : undefined;
  if (current?.entry?.sessionId !== params.sessionId) {
    return null;
  }
  const append = async (input: SqliteTrajectoryRuntimeAppend) => {
    const binding = selected();
    const actor =
      binding?.actor ??
      (sessionKey
        ? await source.owner?.acquireExisting(sessionKey, {
            assertCurrent: () => authority.assertCurrent(),
            assertReadable: () => authority.assertCurrent(),
          })
        : undefined);
    if (!actor) {
      throw new IncognitoSessionMissingError();
    }
    try {
      return await actor.storage!.mutate(
        {
          type: "session.trajectory.append",
          input: {
            ...input,
            maxGlobalRuntimeBytes: params.readRetentionPolicy?.().maxGlobalRuntimeBytes,
          },
        },
        authority,
      );
    } finally {
      if (!binding) {
        await actor.release();
      }
    }
  };
  const pending = new PendingTrajectoryQueue(params.maxRuntimeFileBytes);
  let flushing: Promise<void> | undefined;
  let backgroundFailed = false;
  const flush = (): Promise<void> => {
    if (flushing) {
      return flushing.then(flush);
    }
    if (pending.size === 0) {
      return Promise.resolve();
    }
    const batch = pending.take();
    let committed = false;
    flushing = append({
      sessionId: params.sessionId,
      events: [...batch.events.keys()],
      discardPrevious: batch.discardPrevious,
      maxRuntimeBytes: params.maxRuntimeFileBytes,
    })
      .then((result) => {
        committed = result.kind === "committed";
        readSessionActorStorageResult(result);
      })
      .catch((error: unknown) => {
        if (!committed) {
          pending.restore(batch);
        }
        throw error;
      })
      .finally(() => {
        flushing = undefined;
      });
    return flushing;
  };
  return {
    describeFlushState: () =>
      pending.size || flushing
        ? `pendingRows=${pending.size} queuedBytes=${pending.bytes} activeOperation=memory-append`
        : undefined,
    flush: async () => {
      backgroundFailed = false;
      await flush();
    },
    write(event: TrajectoryEvent, line: string, lineBytes = Buffer.byteLength(line)) {
      pending.enqueue({ runId: event.runId, ts: event.ts, line }, lineBytes);
      if (!flushing && !backgroundFailed && (pending.size >= 32 || pending.bytes >= 256 * 1024)) {
        void flush().catch(() => {
          backgroundFailed = true;
        });
      }
    },
  };
}
