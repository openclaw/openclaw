import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { generateSecureUuid } from "./secure-random.js";
import type { SystemEvent } from "./system-events.js";

const log = createSubsystemLogger("system-events");
const REPORT_INTERVAL_MS = 60_000;

type Pool = "wake" | "passive";
export type SystemEventDeparture = "adopted" | "drained" | "retired" | "cancelled" | "replaced";

type Saturation = {
  traceId: string;
  since: number;
  lastReport: number;
  accepted: number;
  duplicate: number;
  refused: number;
  pending: number;
  firstRefusedIdHash?: string;
  firstRefusedIdDeparture?: SystemEventDeparture;
  refusedSources: Record<string, number>;
  terminal: Record<SystemEventDeparture, number>;
};

export type SystemEventCapacity = Partial<Record<Pool, Saturation>>;

function capacitySource(contextKey?: string | null): string {
  return (
    contextKey?.match(
      /^(slack:(?:channel|interaction|member|message|pin|presence-active|reaction)|cron|exec|session-notify|session-state):/,
    )?.[1] ?? "unknown"
  );
}

function occurrenceHash(id: string) {
  return redactIdentifier(`event:${id}:`, { len: 32 });
}

function countSource(counts: Record<string, number>, source: string) {
  counts[source] = (counts[source] ?? 0) + 1;
}

// A full pool owns one trace until its last pending event leaves. Keep only
// aggregate counts, even if a caller retries the same notice indefinitely.
export function recordSystemEventRefusal(
  capacity: SystemEventCapacity,
  pool: Pool,
  queued: readonly SystemEvent[],
  request: {
    message: string;
    sessionKey: string;
    contextKey: string | null;
    occurrenceId?: string;
    deliveryKey?: string;
    replace: boolean;
    limit: number;
  },
): void {
  const now = Date.now();
  const trace: Saturation = (capacity[pool] ??= {
    traceId: generateSecureUuid(),
    since: now,
    lastReport: now,
    pending: queued.length,
    firstRefusedIdHash: request.occurrenceId ? occurrenceHash(request.occurrenceId) : undefined,
    accepted: queued.length,
    refused: 0,
    duplicate: 0,
    refusedSources: {},
    terminal: { adopted: 0, drained: 0, retired: 0, cancelled: 0, replaced: 0 },
  });
  const refusedSource = capacitySource(request.contextKey);
  countSource(trace.refusedSources, refusedSource);
  trace.refused++;
  if (trace.refused > 1 && now - trace.lastReport < REPORT_INTERVAL_MS) {
    return;
  }
  trace.lastReport = now;
  const queuedSources: Record<string, number> = {};
  let oldest = now;
  for (const event of queued) {
    countSource(queuedSources, capacitySource(event.contextKey));
    oldest = Math.min(oldest, event.ts);
  }
  log.warn(request.message, {
    traceId: trace.traceId,
    outcome: "refused_full",
    firstRefusedIdHash: trace.firstRefusedIdHash,
    accepted: trace.accepted,
    duplicate: trace.duplicate,
    terminal: { ...trace.terminal },
    pool,
    depth: queued.length,
    capacity: request.limit,
    oldestAgeMs: now - oldest,
    sessionKeyHash: redactIdentifier(request.sessionKey),
    contextKeyHash: redactIdentifier(request.contextKey ?? undefined),
    deliveryHash: redactIdentifier(request.deliveryKey),
    replace: request.replace,
    refusedSource,
    queuedSources,
    refused: trace.refused,
  });
}

export function recordSystemEventDeparture(
  capacity: SystemEventCapacity | undefined,
  events: readonly SystemEvent[],
  wakeEvents: WeakSet<SystemEvent>,
  reason: SystemEventDeparture,
): void {
  if (!capacity) {
    return;
  }
  for (const event of events) {
    const pool = wakeEvents.has(event) ? "wake" : "passive";
    const trace = capacity[pool];
    if (!trace) {
      continue;
    }
    // Only an explicit occurrence ID can link a later departure to a refusal.
    // Equal text or routes alone are not evidence of a retry.
    if (
      trace.firstRefusedIdHash &&
      !trace.firstRefusedIdDeparture &&
      event.id &&
      occurrenceHash(event.id) === trace.firstRefusedIdHash
    ) {
      trace.firstRefusedIdDeparture = reason;
    }
    trace.terminal[reason]++;
    trace.pending--;
    if (trace.pending === 0) {
      delete capacity[pool];
      log.info("Previously full system event pool emptied", {
        traceId: trace.traceId,
        pool,
        depth: 0,
        elapsedMs: Math.max(0, Date.now() - trace.since),
        accepted: trace.accepted,
        duplicate: trace.duplicate,
        refused: trace.refused,
        refusedSources: trace.refusedSources,
        firstRefusedIdHash: trace.firstRefusedIdHash,
        firstRefusedIdDeparture: trace.firstRefusedIdDeparture,
        terminal: trace.terminal,
      });
    }
  }
}
