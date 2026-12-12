import { performance } from "node:perf_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import pLimit from "p-limit";
import { getRuntimeConfig } from "../config/io.js";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import type { InternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createPendingPromiseTracker } from "../shared/pending-promises.js";
import { resolveSessionEventAgentScope } from "./session-request-agent.js";
import { createSessionRosterEventPacing } from "./session-roster-event-pacing.js";
import {
  type SessionRowPreparationOptions,
  type SessionRowReadView,
  withReadySessionRows,
} from "./session-row-prepared-read.js";
import type { Lookup, MaterializedRow } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const PUBLICATIONS_PER_TURN = 8;
const PUBLICATION_BUDGET_MS = 6;
const publicationOwners = new WeakMap<
  SessionRowProjection,
  ReturnType<typeof createPublicationOwner>
>();

function createPublicationOwner(projection: SessionRowProjection) {
  const roster = createSessionRosterEventPacing();
  // A lifecycle burst can fill exact-read admission before the first worker batch returns.
  const limitLifecycle = pLimit(MAX_SESSION_ROW_FACTS_KEYS);
  const pending = new Set<Promise<unknown>>();
  const deferred = Symbol("publication-deferred");
  let started = 0;
  let startedAt = 0;
  let reset: ReturnType<typeof setImmediate> | undefined;
  let wake: ReturnType<typeof setImmediate> | undefined;
  const waiting = new Set<() => void>();
  const track = createPendingPromiseTracker(pending);
  function wakeNext() {
    wake ??= setImmediate(() => {
      wake = undefined;
      clearImmediate(reset);
      reset = undefined;
      const resume = waiting.values().next().value;
      if (resume) {
        waiting.delete(resume);
        resume();
      }
      if (waiting.size > 0) {
        wakeNext();
      }
    });
  }
  function claimTurn(resumed: boolean) {
    const now = performance.now();
    if (!reset) {
      started = 0;
      startedAt = now;
      reset = setImmediate(() => {
        reset = undefined;
      });
      reset.unref?.();
    }
    if (
      (!resumed && (wake || waiting.size > 0)) ||
      started >= PUBLICATIONS_PER_TURN ||
      now - startedAt >= PUBLICATION_BUDGET_MS
    ) {
      // Grant one retry per turn; waking every prepared row repeats their work quadratically.
      return new Promise<void>((resolve) => {
        waiting.add(resolve);
        wakeNext();
      });
    }
    started++;
    return undefined;
  }
  const rows: Pick<SessionRowProjection, "withPreparedExactRows"> = {
    withPreparedExactRows(queries, consume, options) {
      return track(
        (async () => {
          let resumed = false;
          for (;;) {
            let yieldUntil: Promise<void> | undefined;
            const prepared = await projection.withPreparedExactRows(
              queries,
              (read) => {
                yieldUntil = claimTurn(resumed);
                return yieldUntil ? deferred : consume(read);
              },
              options,
            );
            if (prepared !== deferred) {
              return prepared;
            }
            // Prepared views expire synchronously; reacquire facts and authority after yielding.
            await yieldUntil;
            resumed = true;
          }
        })(),
      );
    },
  };
  return {
    rows: {
      ...rows,
      roster,
      track,
      prepareLifecycle<T>(prepare: () => Promise<T>) {
        return track(limitLifecycle(prepare));
      },
      withReadyRows<T>(
        queries: (config: SessionRowReadView["state"]["cfg"]) => readonly Lookup[],
        consume: (read: SessionRowReadView) => T,
        options?: SessionRowPreparationOptions,
      ) {
        return track(withReadySessionRows(rows, queries, consume, options));
      },
    },
    async drain() {
      while (pending.size > 0) {
        await Promise.allSettled(pending);
      }
      clearImmediate(reset);
      reset = undefined;
    },
  };
}

/** Independent prepared publishers share a budget without serializing row preparation. */
export function sessionEventPublicationRows(projection: SessionRowProjection) {
  let owner = publicationOwners.get(projection);
  if (!owner) {
    owner = createPublicationOwner(projection);
    publicationOwners.set(projection, owner);
  }
  return owner.rows;
}

export async function drainSessionEventPublications(projection: SessionRowProjection) {
  await publicationOwners.get(projection)?.drain();
}

export function closeSessionRosterPublications(projection: SessionRowProjection | undefined) {
  if (projection) {
    return sessionEventPublicationRows(projection).roster.close();
  }
  return undefined;
}

export async function withPreparedEventRow(
  projection: SessionRowProjection | undefined,
  query: { key: string; agentId: string; storePath?: string } | undefined,
  publish: (
    read?: SessionRowReadView,
    ancestors?: ReturnType<SessionRowProjection["ancestorRows"]>,
    record?: MaterializedRow,
  ) => void,
) {
  if (!projection || !query) {
    publish();
    return;
  }
  await runWithMainThreadTask("gateway:session-event", () =>
    sessionEventPublicationRows(projection).withReadyRows(
      () => [query],
      (read) => {
        const record = read.describe(query);
        const ancestors = record ? projection.ancestorRows(record, read) : undefined;
        const rows = record ? [record, ...(ancestors ?? [])] : [];
        const children = new Set<string>();
        for (const row of rows) {
          for (const group of row.materialized.row.swarm?.groups ?? []) {
            for (const child of group.children ?? []) {
              children.add(child.sessionKey);
            }
          }
        }
        // Resolve child metadata before the transport catches serialization errors.
        // Pending worker facts must reach the preparation owner's existing retry.
        for (const key of children) {
          read.selectEntries({ key });
        }
        publish(read, ancestors, record);
      },
      { includeAncestors: true },
    ),
  );
}

export async function withPreparedSessionEventRow(
  projection: SessionRowProjection | undefined,
  sessionKey: string,
  eventAgentId: string | undefined,
  publish: Parameters<typeof withPreparedEventRow>[2],
) {
  if (!projection) {
    publish();
    return;
  }
  const routingAgentId = resolveSessionEventAgentScope(
    getRuntimeConfig(),
    sessionKey,
    eventAgentId,
  )?.[1];
  if (routingAgentId) {
    await withPreparedEventRow(projection, { key: sessionKey, agentId: routingAgentId }, publish);
    return;
  }
  do {
    await projection.ensureMaterialized();
  } while (projection.needsMaterialization);
  publish();
}

export function readTranscriptUpdateLifecycleOwner(
  update: InternalSessionTranscriptUpdate,
  projection: SessionRowProjection | undefined,
): { sessionId: string; lifecycleRevision?: string } | undefined {
  const marker = parseSqliteSessionFileMarker(update.sessionFile);
  const sessionKey =
    normalizeOptionalString(update.target?.sessionKey) ??
    normalizeOptionalString(update.sessionKey) ??
    (marker ? projection?.findBySessionId(marker)[0]?.key : undefined);
  if (!sessionKey) {
    return undefined;
  }
  const agentId =
    normalizeOptionalString(update.target?.agentId) ??
    normalizeOptionalString(update.agentId) ??
    marker?.agentId;
  const sessionId =
    normalizeOptionalString(update.target?.sessionId) ??
    normalizeOptionalString(update.sessionId) ??
    marker?.sessionId;
  const storePath = normalizeOptionalString(update.target?.storePath) ?? marker?.storePath;
  const ownerAgentId =
    agentId ?? resolveSessionEventAgentScope(getRuntimeConfig(), sessionKey)?.[1];
  const entry = ownerAgentId
    ? projection?.capture({ agentId: ownerAgentId, key: sessionKey, storePath })?.entry
    : undefined;
  if (!entry || (sessionId && entry.sessionId !== sessionId)) {
    return undefined;
  }
  const lifecycleRevision = normalizeOptionalString(entry.lifecycleRevision);
  return { sessionId: entry.sessionId, ...(lifecycleRevision ? { lifecycleRevision } : {}) };
}
