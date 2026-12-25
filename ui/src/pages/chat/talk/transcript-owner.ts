import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { createAbortError, sleepWithAbort } from "@openclaw/retry";
import type { BoundedSerialQueue } from "../../../../../src/shared/bounded-serial-queue.js";
import { createDeferredCore } from "../../../../../src/shared/deferred.js";
import { getOrCreateWeakOwnerMap } from "../../../../../src/shared/weak-owner-map.js";
import {
  normalizeVoiceTranscriptText,
  VOICE_TRANSCRIPT_QUEUE_POLICY,
  voiceTranscriptEventId,
} from "../../../../../src/talk/voice-transcript.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type {
  RealtimeTalkTranscript,
  RealtimeTalkTranscriptItem,
  RealtimeTalkTranscriptOrder,
} from "./shared.ts";

type ReservedTranscript = {
  previousItemId: string | null | undefined;
  order?: number;
  role: "user" | "assistant" | null;
  settled: boolean;
  written?: boolean;
  text?: string;
  delegationItemId?: string;
};

const MAX_TRANSCRIPT_ITEM_IDENTITIES = 1_024;
const MAX_TRANSCRIPT_ITEM_ID_CHARS = 1_024;

export class ClientVoiceTranscriptQueue {
  private sequence = 0;
  private nextWriteOrder = 1;
  private lastItemId: string | undefined;
  private readonly items = new Map<string, ReservedTranscript>();
  private changed = createDeferredCore();

  constructor(
    readonly queue: BoundedSerialQueue,
    private readonly voiceSessionId: string,
    private readonly write: (
      entryId: string,
      role: "user" | "assistant",
      text: string,
      delegationItemId?: string,
    ) => Promise<void>,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  observe(item: RealtimeTalkTranscriptItem): RealtimeTalkTranscriptOrder[] {
    if (item.type === "settled") {
      this.settle(this.requireItem(item.itemId));
      return [];
    }
    if (this.items.has(item.itemId)) {
      return [];
    }
    if (
      this.items.size >= MAX_TRANSCRIPT_ITEM_IDENTITIES ||
      item.itemId.length > MAX_TRANSCRIPT_ITEM_ID_CHARS ||
      (item.previousItemId?.length ?? 0) > MAX_TRANSCRIPT_ITEM_ID_CHARS
    ) {
      throw new Error("Realtime transcript item identity limit exceeded");
    }
    const reservation: ReservedTranscript = {
      previousItemId: item.previousItemId === undefined ? this.lastItemId : item.previousItemId,
      role: item.role,
      settled: item.role === null,
    };
    if (item.role !== null) {
      this.enqueue(
        () => this.writeThrough(reservation),
        VOICE_TRANSCRIPT_QUEUE_POLICY.maxEntryChars,
        () => undefined,
      );
    }
    this.items.set(item.itemId, reservation);
    return this.assignOrders();
  }

  publish(entry: RealtimeTalkTranscript): RealtimeTalkTranscript | undefined {
    // A Gateway-owned final already has a write identity. It only updates Chat.
    if (entry.transcriptId) {
      return entry;
    }
    if (entry.itemId !== undefined) {
      const reservation = this.requireItem(entry.itemId);
      if (reservation.role !== entry.role) {
        throw new Error("Realtime transcript item changed roles");
      }
      if (reservation.settled) {
        return undefined;
      }
      if (entry.final) {
        reservation.delegationItemId = entry.delegationItemId;
        this.settle(reservation, normalizeVoiceTranscriptText(entry.text) || undefined);
      }
      return {
        ...entry,
        order: reservation.order,
        ...(entry.final && reservation.order !== undefined
          ? { transcriptId: voiceTranscriptEventId(this.voiceSessionId, String(reservation.order)) }
          : {}),
      };
    }
    if (entry.final) {
      const text = normalizeVoiceTranscriptText(entry.text);
      if (text) {
        const entryId = String(++this.sequence);
        this.enqueue(
          () => this.write(entryId, entry.role, text, entry.delegationItemId),
          text.length,
        );
        return { ...entry, transcriptId: voiceTranscriptEventId(this.voiceSessionId, entryId) };
      }
    }
    return entry;
  }

  close() {
    const missing = new Set<string>();
    for (const [itemId, reservation] of this.items) {
      if (reservation.order === undefined) {
        missing.add(itemId);
      }
      if (!reservation.settled) {
        missing.add(itemId);
        this.settle(reservation);
      }
      if (reservation.previousItemId && !this.items.has(reservation.previousItemId)) {
        missing.add(reservation.previousItemId);
      }
    }
    return { missingCount: missing.size, orders: this.assignOrders(true) };
  }

  private assignOrders(closing = false): RealtimeTalkTranscriptOrder[] {
    const orders: RealtimeTalkTranscriptOrder[] = [];
    while (true) {
      const pending = [...this.items].filter(([, item]) => item.order === undefined);
      const next =
        pending.find(([, item]) =>
          item.previousItemId == null
            ? this.lastItemId === undefined
            : item.previousItemId === this.lastItemId,
        ) ??
        (closing
          ? (pending.find(
              ([, item]) =>
                item.previousItemId == null ||
                !this.items.has(item.previousItemId) ||
                this.items.get(item.previousItemId)?.order !== undefined,
            ) ?? pending[0])
          : undefined);
      if (!next) {
        break;
      }
      const [itemId, item] = next;
      item.order = item.role === null ? this.sequence : ++this.sequence;
      this.lastItemId = itemId;
      if (item.role !== null) {
        // A final that arrived before its order is saved under that order, so its
        // caption learns the saved message ID here.
        orders.push({
          itemId,
          order: item.order,
          ...(item.text !== undefined
            ? { transcriptId: voiceTranscriptEventId(this.voiceSessionId, String(item.order)) }
            : {}),
        });
      }
    }
    this.notify();
    return orders;
  }

  private async writeThrough(target: ReservedTranscript): Promise<void> {
    let failure: { error: unknown } | undefined;
    while (!target.written) {
      const next = [...this.items.values()].find(
        (item) => item.role !== null && item.order === this.nextWriteOrder,
      );
      if (!next?.settled) {
        await this.changed.promise;
        continue;
      }
      next.written = true;
      this.nextWriteOrder += 1;
      const text = next.text;
      next.text = undefined;
      if (text && next.role !== null) {
        try {
          await this.write(String(next.order), next.role, text, next.delegationItemId);
        } catch (error) {
          failure ??= { error };
          this.onFailure(error);
        }
      }
    }
    if (failure) {
      throw failure.error;
    }
  }

  private settle(reservation: ReservedTranscript, text?: string): void {
    if (!reservation.settled) {
      reservation.settled = true;
      reservation.text = text;
      this.notify();
    }
  }

  private notify(): void {
    this.changed.resolve();
    this.changed = createDeferredCore();
  }

  private requireItem(itemId: string): ReservedTranscript {
    const reservation = this.items.get(itemId);
    if (!reservation || reservation.role === null) {
      throw new Error("Realtime transcript refers to an unknown speech item");
    }
    return reservation;
  }

  private enqueue(
    run: () => Promise<void>,
    weight: number,
    onFailure: (error: unknown) => void = this.onFailure,
  ): void {
    const admission = this.queue.enqueue(run, { weight });
    if (!admission.accepted) {
      throw new Error(VOICE_TRANSCRIPT_QUEUE_POLICY.overflowMessage);
    }
    void admission.completion.catch(onFailure);
  }
}

export type ClientVoiceSessionOwner = {
  signal: AbortSignal;
  closeSignal: AbortSignal;
  beginDrain: () => void;
  release: () => void;
};

export type DetachedVoiceSession = {
  items?: ClientVoiceTranscriptQueue;
  voiceSessionId: string;
  generation?: number;
  transcriptQueue: BoundedSerialQueue;
  owner: ClientVoiceSessionOwner;
};

const MAX_CLIENT_VOICE_SESSION_OWNERS_PER_SESSION = 2;
const MAX_CLIENT_VOICE_SESSION_OWNERS_PER_CLIENT = 16;
const CLIENT_VOICE_TRANSCRIPT_DRAIN_TIMEOUT_MS = DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
const CLIENT_VOICE_SESSION_CLOSE_TIMEOUT_MS =
  CLIENT_VOICE_TRANSCRIPT_DRAIN_TIMEOUT_MS + DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;

const clientVoiceSessionOwnerCounts = new WeakMap<GatewayBrowserClient, Map<string, number>>();

export function reserveClientVoiceSessionOwner(
  client: GatewayBrowserClient,
  sessionKey: string,
): ClientVoiceSessionOwner {
  const counts = getOrCreateWeakOwnerMap(clientVoiceSessionOwnerCounts, client);
  const sessionCount = counts.get(sessionKey) ?? 0;
  const clientCount = [...counts.values()].reduce((total, count) => total + count, 0);
  if (
    sessionCount >= MAX_CLIENT_VOICE_SESSION_OWNERS_PER_SESSION ||
    clientCount >= MAX_CLIENT_VOICE_SESSION_OWNERS_PER_CLIENT
  ) {
    throw new Error("Too many active or closing realtime Talk voice sessions");
  }
  counts.set(sessionKey, sessionCount + 1);
  const ownerCounts = counts;
  const transcriptController = new AbortController();
  const closeController = new AbortController();
  let released = false;
  let timers: Array<ReturnType<typeof setTimeout>> | undefined;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    for (const timer of timers ?? []) {
      clearTimeout(timer);
    }
    timers = undefined;
    const nextSessionCount = (ownerCounts.get(sessionKey) ?? 1) - 1;
    if (nextSessionCount > 0) {
      ownerCounts.set(sessionKey, nextSessionCount);
    } else {
      ownerCounts.delete(sessionKey);
    }
  };
  return {
    signal: transcriptController.signal,
    closeSignal: closeController.signal,
    beginDrain: () => {
      if (released || timers) {
        return;
      }
      timers = [
        setTimeout(() => {
          transcriptController.abort();
        }, CLIENT_VOICE_TRANSCRIPT_DRAIN_TIMEOUT_MS),
        setTimeout(() => {
          transcriptController.abort();
          closeController.abort();
          release();
        }, CLIENT_VOICE_SESSION_CLOSE_TIMEOUT_MS),
      ];
    },
    release,
  };
}

export async function retryVoiceTranscriptPersistence(
  signal: AbortSignal,
  operation: () => Promise<unknown>,
  failureMessage: string,
): Promise<void> {
  let lastError: unknown;
  for (const delayMs of [0, 500, 2_000]) {
    if (signal.aborted) {
      throw createAbortError("voice transcript persistence aborted");
    }
    try {
      if (delayMs > 0) {
        await sleepWithAbort(delayMs, signal);
      }
      await operation();
      return;
    } catch (error) {
      if (signal.aborted) {
        throw createAbortError("voice transcript persistence aborted");
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(failureMessage, { cause: lastError });
}
