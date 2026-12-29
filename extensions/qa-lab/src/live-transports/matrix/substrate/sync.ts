import { addSafeTimeoutDelayGraceMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  findMatrixQaObservedEventMatch,
  inheritMatrixQaReplacementRelation,
  normalizeMatrixQaObservedEvent,
  type MatrixQaObservedEvent,
  type MatrixQaRoomEvent,
} from "./events.js";
import { requestMatrixJson } from "./request.js";

type MatrixQaSyncResponse = {
  next_batch?: string;
  rooms?: {
    join?: Record<
      string,
      {
        timeline?: {
          events?: MatrixQaRoomEvent[];
        };
      }
    >;
  };
};

export type MatrixQaRoomEventWaitResult =
  | {
      event: MatrixQaObservedEvent;
      matched: true;
      since?: string;
    }
  | {
      matched: false;
      since?: string;
    };

type MatrixQaSyncParams = {
  accessToken?: string;
  baseUrl: string;
};

export type MatrixQaRoomObserver = {
  prime(): Promise<string | undefined>;
  waitForOptionalRoomEvent(params: {
    predicate: (event: MatrixQaObservedEvent) => boolean;
    roomId: string;
    timeoutMs: number;
  }): Promise<MatrixQaRoomEventWaitResult>;
  waitForRoomEvent(params: {
    predicate: (event: MatrixQaObservedEvent) => boolean;
    roomId: string;
    timeoutMs: number;
  }): Promise<{
    event: MatrixQaObservedEvent;
    since?: string;
  }>;
};

type MatrixQaRoomObserverState = {
  cursorIndexes: Map<string, number>;
  eventsById: Map<string, MatrixQaObservedEvent>;
  events: MatrixQaObservedEvent[];
  pollPromise?: Promise<void>;
  since?: string;
};

export async function primeMatrixQaRoom(params: MatrixQaSyncParams) {
  const response = await requestMatrixJson<MatrixQaSyncResponse>({
    accessToken: params.accessToken,
    baseUrl: params.baseUrl,
    endpoint: "/_matrix/client/v3/sync",
    method: "GET",
    query: { timeout: 0 },
  });
  return response.body.next_batch?.trim() || undefined;
}

async function pollMatrixQaRoomObserver(
  params: MatrixQaSyncParams & {
    observedEvents: MatrixQaObservedEvent[];
    roomObserver: MatrixQaRoomObserverState;
    timeoutMs: number;
  },
) {
  if (params.roomObserver.pollPromise) {
    await params.roomObserver.pollPromise;
    return;
  }

  params.roomObserver.pollPromise = (async () => {
    const responseGraceMs = resolveTimeoutMs("plugin.qa-lab.matrix.sync.response-grace", 5_000);
    const pollTimeoutMs = Math.min(
      resolveTimeoutMs("plugin.qa-lab.matrix.sync.long-poll", 10_000),
      Math.max(Math.floor(params.timeoutMs / 2), params.timeoutMs - responseGraceMs),
    );
    const deadlineSignal = AbortSignal.timeout(
      Math.min(params.timeoutMs, addSafeTimeoutDelayGraceMs(pollTimeoutMs, responseGraceMs)),
    );
    let response;
    try {
      response = await requestMatrixJson<MatrixQaSyncResponse>({
        accessToken: params.accessToken,
        baseUrl: params.baseUrl,
        endpoint: "/_matrix/client/v3/sync",
        method: "GET",
        query: {
          ...(params.roomObserver.since ? { since: params.roomObserver.since } : {}),
          timeout: pollTimeoutMs,
        },
        signal: deadlineSignal,
      });
    } catch (error) {
      if (deadlineSignal.aborted && error === deadlineSignal.reason) {
        return;
      }
      throw error;
    }
    params.roomObserver.since = response.body.next_batch?.trim() || params.roomObserver.since;
    for (const [roomId, joinedRoom] of Object.entries(response.body.rooms?.join ?? {})) {
      for (const event of joinedRoom.timeline?.events ?? []) {
        const normalized = normalizeMatrixQaObservedEvent(roomId, event);
        if (!normalized) {
          continue;
        }
        const observed = inheritMatrixQaReplacementRelation({
          event: normalized,
          replacedEvent: normalized.replacesEventId
            ? params.roomObserver.eventsById.get(normalized.replacesEventId)
            : undefined,
        });
        params.roomObserver.eventsById.set(observed.eventId, observed);
        params.observedEvents.push(observed);
        params.roomObserver.events.push(observed);
      }
    }
  })();

  try {
    await params.roomObserver.pollPromise;
  } finally {
    params.roomObserver.pollPromise = undefined;
  }
}

export function createMatrixQaRoomObserver(
  params: MatrixQaSyncParams & {
    observedEvents: MatrixQaObservedEvent[];
    since?: string;
  },
): MatrixQaRoomObserver {
  const roomObserver: MatrixQaRoomObserverState = {
    cursorIndexes: new Map(),
    eventsById: new Map(),
    events: [],
    since: params.since,
  };

  return {
    async prime() {
      if (roomObserver.since) {
        return roomObserver.since;
      }
      roomObserver.since = await primeMatrixQaRoom(params);
      return roomObserver.since;
    },
    async waitForOptionalRoomEvent(waitParams) {
      const startSince = await this.prime();
      const startedAt = Date.now();
      let cursorIndex = roomObserver.cursorIndexes.get(waitParams.roomId) ?? 0;
      let didPoll = false;
      while (true) {
        const matched = findMatrixQaObservedEventMatch({
          cursorIndex,
          events: roomObserver.events,
          predicate: waitParams.predicate,
          roomId: waitParams.roomId,
        });
        if (matched) {
          roomObserver.cursorIndexes.set(
            waitParams.roomId,
            Math.max(
              roomObserver.cursorIndexes.get(waitParams.roomId) ?? 0,
              matched.nextCursorIndex,
            ),
          );
          return {
            event: matched.event,
            matched: true,
            since: roomObserver.since ?? startSince,
          };
        }

        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= waitParams.timeoutMs && (didPoll || waitParams.timeoutMs <= 0)) {
          roomObserver.cursorIndexes.set(
            waitParams.roomId,
            Math.max(roomObserver.cursorIndexes.get(waitParams.roomId) ?? 0, cursorIndex),
          );
          return {
            matched: false,
            since: roomObserver.since ?? startSince,
          };
        }

        cursorIndex = roomObserver.events.length;
        const remainingMs = Math.max(1, waitParams.timeoutMs - elapsedMs);
        await pollMatrixQaRoomObserver({
          ...params,
          roomObserver,
          timeoutMs: remainingMs,
        });
        didPoll = true;
      }
    },
    async waitForRoomEvent(waitParams) {
      const result = await this.waitForOptionalRoomEvent(waitParams);
      if (result.matched) {
        return {
          event: result.event,
          since: result.since,
        };
      }
      throw new Error(`timed out after ${waitParams.timeoutMs}ms waiting for Matrix room event`);
    },
  };
}
