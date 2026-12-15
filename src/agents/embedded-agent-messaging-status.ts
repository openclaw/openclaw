import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";

export function normalizeMessageDeliveryStatus(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

export const NON_DELIVERY_IDS: ReadonlySet<string> = new Set(["skipped", "suppressed"]);
const NON_DELIVERY_STATUSES = new Set(["failed", ...NON_DELIVERY_IDS]);

const PLUGIN_ENVELOPE_KEYS = [
  "details",
  "payload",
  "result",
  "results",
  "sendResult",
  "toolResult",
];

type PluginEnvelopePredicate = (
  record: Record<string, unknown>,
  status: string | undefined,
) => boolean;

export function visitPluginEnvelope(
  value: unknown,
  predicate: PluginEnvelopePredicate,
  source: "all" | "structured" = "all",
  depth = 0,
): boolean {
  if (depth > 4) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => visitPluginEnvelope(item, predicate, source, depth + 1));
  }
  if (!isRecord(value)) {
    return false;
  }
  const status =
    normalizeMessageDeliveryStatus(value.deliveryStatus) ??
    normalizeMessageDeliveryStatus(value.status);
  if (predicate(value, status)) {
    return true;
  }
  if (source === "all" && typeof value.text === "string") {
    const parsed = safeParseJsonRecord(value.text);
    if (parsed && visitPluginEnvelope(parsed, predicate, source, depth + 1)) {
      return true;
    }
  }
  if (
    source === "all" &&
    Array.isArray(value.content) &&
    value.content.some((item) => visitPluginEnvelope(item, predicate, source, depth + 1))
  ) {
    return true;
  }
  return PLUGIN_ENVELOPE_KEYS.some((key) =>
    visitPluginEnvelope(value[key], predicate, source, depth + 1),
  );
}

export function pluginDeliveryIds(record: Record<string, unknown>) {
  return [record.messageId, record.pollId, asOptionalRecord(record.message)?.id];
}

export const PLUGIN_SIGNALS = {
  dryRun: (record: Record<string, unknown>, status: string | undefined) =>
    record.dryRun === true ||
    status === "dry_run" ||
    normalizeMessageDeliveryStatus(record.status) === "dry_run",
  failure: (record: Record<string, unknown>) =>
    record.ok === false ||
    record.success === false ||
    record.isError === true ||
    record.delivered === false ||
    record.complete === false ||
    Boolean(record.error) ||
    [record.status, record.deliveryStatus].some((value) => {
      const status = normalizeMessageDeliveryStatus(value);
      return (
        status === "error" ||
        status === "incomplete" ||
        status === "partial_failed" ||
        status === "dry_run" ||
        (status !== undefined && NON_DELIVERY_STATUSES.has(status))
      );
    }),
  partial: (record: Record<string, unknown>, status: string | undefined) =>
    record.sentBeforeError === true ||
    record.visibleReplySent === true ||
    status === "partial_failed",
  conversation: (record: Record<string, unknown>) =>
    [
      record.topicId,
      record.threadId,
      record.messageThreadId,
      asOptionalRecord(record.thread)?.id,
    ].some((id) => hasNonEmptyString(id) || (typeof id === "number" && Number.isFinite(id))),
  nonDelivery: (record: Record<string, unknown>, status: string | undefined) => {
    const id = normalizeMessageDeliveryStatus(record.messageId);
    return (
      (id !== undefined && NON_DELIVERY_IDS.has(id)) ||
      (status !== undefined && NON_DELIVERY_STATUSES.has(status))
    );
  },
  noOp: (record: Record<string, unknown>, status: string | undefined) => {
    const removed = record.removed;
    return (
      removed === null ||
      removed === false ||
      removed === 0 ||
      (Array.isArray(removed) && removed.length === 0) ||
      record.applied === false ||
      record.changed === false ||
      record.created === false ||
      record.deleted === false ||
      record.sent === false ||
      record.updated === false ||
      status === "noop" ||
      status === "no_op" ||
      status === "not_found"
    );
  },
  delivery: (record: Record<string, unknown>, status: string | undefined): boolean =>
    PLUGIN_SIGNALS.deliveryId(record) ||
    status === "sent" ||
    normalizeMessageDeliveryStatus(record.text) === "sent",
  deliveryId: (record: Record<string, unknown>) =>
    pluginDeliveryIds(record)
      .map(normalizeMessageDeliveryStatus)
      .some((id) => Boolean(id && !NON_DELIVERY_IDS.has(id))),
  ok: (record: Record<string, unknown>) =>
    record.ok === true || normalizeMessageDeliveryStatus(record.text) === "ok",
} satisfies Record<string, PluginEnvelopePredicate>;
