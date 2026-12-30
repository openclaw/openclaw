import type { ChannelIngressQueue } from "openclaw/plugin-sdk/channel-outbound";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  eventIdFor,
  laneKeyFor,
  legacyEventIdFor,
  LINE_WEBHOOK_SPOOL_INVALID_EVENT_REASON,
  LINE_WEBHOOK_SPOOL_INVALID_PAYLOAD_MESSAGE,
  LINE_WEBHOOK_SPOOL_VERSION,
  LineWebhookPayloadError,
  type LineWebhookSpoolPayload,
} from "./webhook-spool-contract.js";

function parseLegacySpoolPayload(payload: unknown): { destination: string; event: unknown } | null {
  if (!isRecord(payload) || "rawEvent" in payload) {
    return null;
  }
  if (typeof payload.destination !== "string") {
    return null;
  }
  if (!isRecord(payload.event)) {
    return null;
  }
  return { destination: payload.destination, event: payload.event };
}

type LineLegacySpoolMigrationResult = {
  migrated: number;
  reconciled: number;
  deadLettered: number;
  recovered: number;
  failures: string[];
};

function isLegacyDecodeDeadLetter(row: {
  payload?: unknown;
  reason: string;
  message?: string;
}): boolean {
  return (
    row.reason === LINE_WEBHOOK_SPOOL_INVALID_EVENT_REASON &&
    row.message === LINE_WEBHOOK_SPOOL_INVALID_PAYLOAD_MESSAGE &&
    parseLegacySpoolPayload(row.payload) !== null
  );
}

type LineSpoolInspectionQueue = Pick<
  ChannelIngressQueue<LineWebhookSpoolPayload>,
  "listPending" | "listClaims" | "listFailed"
>;

export async function countLegacySpoolRows(queue: LineSpoolInspectionQueue): Promise<number> {
  const pending = await queue.listPending({ limit: "all" });
  const claims = await queue.listClaims();
  const failed = (await queue.listFailed?.({ limit: "all" })) ?? [];
  return (
    pending.filter((record) => parseLegacySpoolPayload(record.payload) !== null).length +
    claims.filter((claim) => parseLegacySpoolPayload(claim.payload) !== null).length +
    failed.filter((row) => isLegacyDecodeDeadLetter(row)).length
  );
}

export async function migrateLineLegacySpoolRows(
  queue: ChannelIngressQueue<LineWebhookSpoolPayload>,
): Promise<LineLegacySpoolMigrationResult> {
  const result: LineLegacySpoolMigrationResult = {
    migrated: 0,
    reconciled: 0,
    deadLettered: 0,
    recovered: 0,
    failures: [],
  };
  await queue.recoverStaleClaims({
    staleMs: 0,
    shouldRecover: (claim) => parseLegacySpoolPayload(claim.payload) !== null,
  });
  const failed = (await queue.listFailed?.({ limit: "all" })) ?? [];
  for (const row of failed) {
    if (!isLegacyDecodeDeadLetter(row)) {
      continue;
    }
    try {
      const resubmitted = await queue.resubmit?.(row.id, { resubmittedAt: row.receivedAt });
      if (resubmitted?.kind === "resubmitted") {
        result.recovered += 1;
      }
    } catch (error) {
      result.failures.push(`row ${row.id}: ${coerceErrorMessage(error)}`);
    }
  }
  const pending = await queue.listPending({ limit: "all", orderBy: "received" });
  for (const record of pending) {
    const legacy = parseLegacySpoolPayload(record.payload);
    if (!legacy) {
      continue;
    }
    let eventId: string;
    try {
      if (record.id !== legacyEventIdFor(legacy.event)) {
        throw new LineWebhookPayloadError(
          "LINE webhook event identity changed after durable admission.",
        );
      }
      eventId = eventIdFor(legacy.event);
    } catch (error) {
      await queue.fail(record.id, {
        reason: LINE_WEBHOOK_SPOOL_INVALID_EVENT_REASON,
        message: coerceErrorMessage(error),
      });
      result.deadLettered += 1;
      continue;
    }
    try {
      const admitted = await queue.enqueue(
        eventId,
        {
          version: LINE_WEBHOOK_SPOOL_VERSION,
          rawEvent: JSON.stringify(legacy.event),
          destination: legacy.destination,
        },
        { receivedAt: record.receivedAt, laneKey: laneKeyFor(legacy.event, eventId) },
      );
      await queue.complete(record.id);
      if (admitted.kind === "completed" || admitted.kind === "failed") {
        result.reconciled += 1;
      } else {
        result.migrated += 1;
      }
    } catch (error) {
      result.failures.push(`row ${record.id}: ${coerceErrorMessage(error)}`);
    }
  }
  return result;
}
