import { createHash } from "node:crypto";
import type {
  ChannelMessageUnknownSendContext,
  ChannelMessageUnknownSendReconciliationResult,
  MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { getMatrixRuntime } from "../runtime.js";
import { resolveMatrixReplyToEventId, resolveMatrixThreadRootId } from "./relations.js";
import type { MatrixClient } from "./sdk.js";
import type { MatrixMessageWireDispatch } from "./sdk/message-wire-dispatch.js";
import { withResolvedMatrixSendClient } from "./send/client.js";
import { createMatrixSendReceipt, type MatrixReceiptEvent } from "./send/receipt.js";
import { resolveMatrixRoomId } from "./send/targets.js";
import type { MatrixOutboundContent } from "./send/types.js";

const DELIVERY_PLAN_VERSION = 1;
const DELIVERY_PLAN_NAMESPACE = "outbound-delivery-plans";
const DELIVERY_PLAN_TTL_MS = 24 * 60 * 60 * 1000;

class MatrixDeliveryPlanInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatrixDeliveryPlanInvariantError";
  }
}

export type MatrixPreparedEvent = {
  transactionId: string;
  receiptKind: MessageReceiptPartKind;
  content: MatrixOutboundContent;
};

type MatrixDeliveryIdentity = {
  queueId: string;
  partIndex: number;
  partCount: number;
};

type MatrixDeliveryTarget = {
  identity: MatrixDeliveryIdentity;
  accountId?: string | null;
  roomId: string;
  transactionScopeId: string;
  wireEventType: "m.room.message" | "m.room.encrypted";
};

type MatrixDeliveryPlan = {
  version: typeof DELIVERY_PLAN_VERSION;
  queueId: string;
  accountId: string;
  roomId: string;
  wireEventType: "m.room.message" | "m.room.encrypted";
  endpointPrefix: string;
  transactionScopeId: string;
  partIndex: number;
  partCount: number;
  events: readonly MatrixPreparedEvent[];
  partialDelivery?: "missing-attachment";
};

export function isMatrixMissingAttachmentPlan(plan: {
  partialDelivery?: "missing-attachment";
}): boolean {
  return plan.partialDelivery === "missing-attachment";
}

function createDeliveryPlanStore() {
  return getMatrixRuntime().state.openBlobStore<Record<string, never>>({
    namespace: DELIVERY_PLAN_NAMESPACE,
    maxEntries: 10_000,
    maxBytesPerEntry: 8 * 1024 * 1024,
    maxBytesPerNamespace: 256 * 1024 * 1024,
    overflowPolicy: "reject-new",
    defaultTtlMs: DELIVERY_PLAN_TTL_MS,
  });
}

function requireIndex(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Matrix durable delivery ${label} must be a non-negative integer`);
  }
  return value;
}

function requirePartCount(value: number | undefined): number {
  if (!Number.isSafeInteger(value) || (value ?? 0) < 1) {
    throw new Error("Matrix durable delivery part count must be a positive integer");
  }
  return value!;
}

function queuePrefix(queueId: string): string {
  const normalized = queueId.trim();
  if (!normalized) {
    throw new Error("Matrix durable delivery requires a queue id");
  }
  return `${createHash("sha256").update(normalized).digest("hex")}.`;
}

function planKey(identity: MatrixDeliveryIdentity): string {
  return `${queuePrefix(identity.queueId)}${requireIndex(identity.partIndex, "part index")}`;
}

function transactionId(
  identity: MatrixDeliveryIdentity,
  eventIndex: number,
  variant?: string,
): string {
  const digest = createHash("sha256")
    .update(identity.queueId)
    .update("\0")
    .update(String(requireIndex(identity.partIndex, "part index")))
    .update("\0")
    .update(String(requireIndex(eventIndex, "event index")))
    .update(variant ? `\0${variant}` : "")
    .digest("base64url");
  return `oc_${digest}`;
}

const RECEIPT_KINDS = new Set<MessageReceiptPartKind>([
  "text",
  "media",
  "voice",
  "poll",
  "card",
  "preview",
  "unknown",
]);

function isPlan(value: unknown): value is MatrixDeliveryPlan {
  if (!value || typeof value !== "object") {
    return false;
  }
  const plan = value as Partial<MatrixDeliveryPlan>;
  return (
    plan.version === DELIVERY_PLAN_VERSION &&
    typeof plan.queueId === "string" &&
    Boolean(plan.queueId.trim()) &&
    typeof plan.accountId === "string" &&
    typeof plan.roomId === "string" &&
    Boolean(plan.roomId.trim()) &&
    (plan.wireEventType === "m.room.message" || plan.wireEventType === "m.room.encrypted") &&
    typeof plan.endpointPrefix === "string" &&
    Boolean(plan.endpointPrefix.trim()) &&
    typeof plan.transactionScopeId === "string" &&
    Boolean(plan.transactionScopeId.trim()) &&
    Number.isSafeInteger(plan.partIndex) &&
    (plan.partIndex ?? -1) >= 0 &&
    Number.isSafeInteger(plan.partCount) &&
    (plan.partCount ?? 0) > 0 &&
    (plan.partIndex ?? -1) < (plan.partCount ?? 0) &&
    (plan.partialDelivery === undefined || plan.partialDelivery === "missing-attachment") &&
    Array.isArray(plan.events) &&
    plan.events.length > 0 &&
    plan.events.every(
      (event) =>
        event &&
        typeof event === "object" &&
        typeof event.transactionId === "string" &&
        Boolean(event.transactionId.trim()) &&
        RECEIPT_KINDS.has(event.receiptKind) &&
        !("partialDelivery" in event) &&
        Boolean(event.content) &&
        typeof event.content === "object",
    )
  );
}

function decodePlan(bytes: Uint8Array): MatrixDeliveryPlan {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new MatrixDeliveryPlanInvariantError("Matrix durable delivery plan is invalid JSON");
  }
  if (!isPlan(value)) {
    throw new MatrixDeliveryPlanInvariantError("Matrix durable delivery plan is invalid");
  }
  return value;
}

function assertPlanIdentity(plan: MatrixDeliveryPlan, params: MatrixDeliveryTarget): void {
  if (
    plan.queueId !== params.identity.queueId ||
    plan.partIndex !== params.identity.partIndex ||
    plan.partCount !== params.identity.partCount ||
    plan.accountId !== (params.accountId ?? "") ||
    plan.roomId !== params.roomId ||
    plan.transactionScopeId !== params.transactionScopeId ||
    plan.wireEventType !== params.wireEventType
  ) {
    throw new MatrixDeliveryPlanInvariantError(
      "Matrix durable delivery plan no longer matches the active delivery target",
    );
  }
}

function endpointPrefix(dispatch: MatrixMessageWireDispatch): string {
  const encodedTransactionId = encodeURIComponent(dispatch.transactionId);
  if (!dispatch.requestPath.endsWith(encodedTransactionId)) {
    throw new MatrixDeliveryPlanInvariantError(
      "Matrix durable delivery transaction does not match its request path",
    );
  }
  return dispatch.requestPath.slice(0, -encodedTransactionId.length);
}

export function createMatrixPlannedEvents(params: {
  identity: MatrixDeliveryIdentity;
  events: readonly Omit<MatrixPreparedEvent, "transactionId">[];
}): MatrixPreparedEvent[] {
  return params.events.map((event, index) => ({
    ...event,
    transactionId: transactionId(params.identity, index),
  }));
}

function storedPlanMatches(existing: MatrixDeliveryPlan, plan: MatrixDeliveryPlan): boolean {
  if (plan.partialDelivery) {
    return (
      existing.partialDelivery === plan.partialDelivery &&
      existing.endpointPrefix === plan.endpointPrefix &&
      existing.events.length === plan.events.length &&
      existing.events.every(
        (event, index) => event.transactionId === plan.events[index]?.transactionId,
      )
    );
  }
  const canonical = (value: MatrixDeliveryPlan) =>
    JSON.stringify(value, (_key, nested: unknown) =>
      nested && typeof nested === "object" && !Array.isArray(nested)
        ? Object.fromEntries(
            Object.entries(nested).toSorted(([left], [right]) =>
              left < right ? -1 : left > right ? 1 : 0,
            ),
          )
        : nested,
    );
  return canonical(existing) === canonical(plan);
}

export function resolveMatrixDurableDeliveryIdentity(params: {
  queueId?: string;
  partIndex?: number;
  partCount?: number;
}): MatrixDeliveryIdentity | null {
  if (params.queueId === undefined) {
    return null;
  }
  if (params.partIndex === undefined || params.partCount === undefined) {
    throw new Error("Matrix durable delivery requires stable part topology");
  }
  const partIndex = requireIndex(params.partIndex, "part index");
  const partCount = requirePartCount(params.partCount);
  if (partIndex >= partCount) {
    throw new Error("Matrix durable delivery part index must be below the part count");
  }
  return {
    queueId: params.queueId,
    partIndex,
    partCount,
  };
}

export async function loadMatrixDeliveryPlan(
  params: MatrixDeliveryTarget,
): Promise<MatrixDeliveryPlan | null> {
  const entry = await createDeliveryPlanStore().lookup(planKey(params.identity));
  if (!entry) {
    return null;
  }
  const plan = decodePlan(entry.bytes);
  assertPlanIdentity(plan, params);
  return plan;
}

export async function persistMatrixDeliveryPlan(
  params: MatrixDeliveryTarget & {
    events: readonly MatrixPreparedEvent[];
    dispatch: MatrixMessageWireDispatch;
    partialDelivery?: MatrixDeliveryPlan["partialDelivery"];
  },
): Promise<{ plan: MatrixDeliveryPlan; discardIfUnsent?: () => Promise<boolean> }> {
  if (params.events.length === 0) {
    throw new Error("Matrix durable delivery plan must contain at least one event");
  }
  if (
    params.dispatch.roomId !== params.roomId ||
    params.dispatch.eventType !== params.wireEventType ||
    !params.events.some((event) => event.transactionId === params.dispatch.transactionId)
  ) {
    throw new MatrixDeliveryPlanInvariantError(
      "Matrix durable delivery was dispatched to an unexpected endpoint",
    );
  }
  requirePartCount(params.identity.partCount);
  for (const [index, event] of params.events.entries()) {
    if (
      event.transactionId !==
      transactionId(
        params.identity,
        index,
        params.partialDelivery === "missing-attachment" ? "missing-attachment" : undefined,
      )
    ) {
      throw new MatrixDeliveryPlanInvariantError(
        "Matrix durable delivery plan has an invalid transaction identifier",
      );
    }
  }
  const partIndex = requireIndex(params.identity.partIndex, "part index");
  const plan: MatrixDeliveryPlan = {
    version: DELIVERY_PLAN_VERSION,
    queueId: params.identity.queueId,
    accountId: params.accountId ?? "",
    roomId: params.roomId,
    wireEventType: params.wireEventType,
    endpointPrefix: endpointPrefix(params.dispatch),
    transactionScopeId: params.transactionScopeId,
    partIndex,
    partCount: params.identity.partCount,
    events: params.events,
    ...(params.partialDelivery ? { partialDelivery: params.partialDelivery } : {}),
  };
  if (plan.partialDelivery) {
    const existing = await loadMatrixDeliveryPlan(params);
    if (!existing) {
      return { plan };
    }
    if (!storedPlanMatches(existing, plan)) {
      throw new MatrixDeliveryPlanInvariantError(
        "Matrix durable delivery plan no longer matches the prepared event batch",
      );
    }
    return { plan: existing };
  }
  const bytes = new TextEncoder().encode(JSON.stringify(plan));
  const store = createDeliveryPlanStore();
  await store.deleteExpired();
  const key = planKey(params.identity);
  let registered = false;
  let registrationError: Error | undefined;
  try {
    registered = await store.registerIfAbsent(key, bytes, {});
  } catch (error) {
    registrationError = error instanceof Error ? error : new Error(String(error));
  }
  if (!registered) {
    const existing = await loadMatrixDeliveryPlan(params);
    if (!existing || !storedPlanMatches(existing, plan)) {
      if (registrationError && !existing) {
        throw registrationError;
      }
      throw new MatrixDeliveryPlanInvariantError(
        "Matrix durable delivery plan no longer matches the prepared event batch",
      );
    }
    return { plan: existing };
  }
  return {
    plan,
    discardIfUnsent:
      params.identity.partIndex === 0 &&
      params.events[0]?.transactionId === params.dispatch.transactionId
        ? () => store.delete(key)
        : undefined,
  };
}

async function loadQueuePlans(queueId: string): Promise<MatrixDeliveryPlan[]> {
  const store = createDeliveryPlanStore();
  const entries = await store.entries();
  const prefix = entries.length > 0 ? queuePrefix(queueId) : "";
  const keys = entries.filter((entry) => entry.key.startsWith(prefix)).map((entry) => entry.key);
  const plans: MatrixDeliveryPlan[] = [];
  for (const key of keys) {
    const entry = await store.lookup(key);
    if (!entry) {
      throw new MatrixDeliveryPlanInvariantError(
        "Matrix durable delivery plan disappeared during reconciliation",
      );
    }
    const plan = decodePlan(entry.bytes);
    if (key !== planKey(plan)) {
      throw new MatrixDeliveryPlanInvariantError("Matrix durable delivery plan key is invalid");
    }
    plans.push(plan);
  }
  return plans.toSorted((left, right) => left.partIndex - right.partIndex);
}

function assertCompletePartTopology(
  plans: readonly MatrixDeliveryPlan[],
  attachmentCount: number,
): void {
  if (plans.length === 0) {
    throw new MatrixDeliveryPlanInvariantError(
      "Matrix ambiguous delivery has no persisted event plan",
    );
  }
  const partCount = plans[0]!.partCount;
  const hasPartial = plans.some((plan) => isMatrixMissingAttachmentPlan(plan));
  const storedPrefix = plans.every(
    (plan, index) => plan.partIndex === index && plan.partCount === partCount,
  );
  const complete = plans.length === partCount;
  const partialPrefix = plans.length < partCount && hasPartial;
  const attachmentPartsValid =
    attachmentCount === 0
      ? !hasPartial
      : partCount === attachmentCount &&
        plans.every(
          (plan) =>
            isMatrixMissingAttachmentPlan(plan) ||
            plan.events.some(
              (event) => event.receiptKind === "media" || event.receiptKind === "voice",
            ),
        );
  if (!storedPrefix || !attachmentPartsValid || (!complete && !partialPrefix)) {
    throw new MatrixDeliveryPlanInvariantError(
      "Matrix ambiguous delivery has an incomplete event plan",
    );
  }
}

async function requireTransactionScope(client: MatrixClient): Promise<string> {
  const scope = (await client.getTransactionScopeId()).trim();
  if (!scope) {
    throw new MatrixDeliveryPlanInvariantError(
      "Matrix durable delivery requires a stable transaction scope",
    );
  }
  return scope;
}

export async function reconcileMatrixUnknownSend(
  ctx: ChannelMessageUnknownSendContext,
): Promise<ChannelMessageUnknownSendReconciliationResult> {
  try {
    if (ctx.payloads.length !== 1) {
      throw new MatrixDeliveryPlanInvariantError(
        "Matrix reconciliation requires exactly one prepared payload",
      );
    }
    const plans = await loadQueuePlans(ctx.queueId);
    assertCompletePartTopology(
      plans,
      resolveSendableOutboundReplyParts(ctx.payloads[0]!).mediaUrls.length,
    );
    return await withResolvedMatrixSendClient(
      { cfg: ctx.cfg, accountId: ctx.accountId },
      async (client) => {
        const transactionScopeId = await requireTransactionScope(client);
        const roomId = await resolveMatrixRoomId(client, ctx.to);
        const wireEventType = await client.getMessageWireEventType(roomId);
        const results = new Map<string, MatrixReceiptEvent>();
        for (const plan of plans) {
          assertPlanIdentity(plan, {
            identity: plan,
            accountId: ctx.accountId,
            roomId,
            transactionScopeId,
            wireEventType,
          });
          for (const event of plan.events) {
            const messageId = await client.sendMessage(
              roomId,
              event.content,
              event.transactionId,
              async (dispatch) => {
                await persistMatrixDeliveryPlan({
                  identity: plan,
                  accountId: ctx.accountId,
                  roomId,
                  transactionScopeId,
                  wireEventType,
                  events: plan.events,
                  dispatch,
                  ...(isMatrixMissingAttachmentPlan(plan)
                    ? { partialDelivery: "missing-attachment" as const }
                    : {}),
                });
              },
            );
            if (!results.has(messageId)) {
              const replyToId = resolveMatrixReplyToEventId(event.content);
              results.set(messageId, {
                messageId,
                kind: event.receiptKind,
                ...(replyToId ? { replyToId } : {}),
              });
            }
          }
        }
        const receipt = createMatrixSendReceipt({
          roomId,
          events: [...results.values()],
          threadId: resolveMatrixThreadRootId(plans[0]!.events[0]!.content),
        });
        if (plans.some((plan) => isMatrixMissingAttachmentPlan(plan))) {
          return {
            status: "unresolved",
            retryable: false,
            error: `Matrix attachment was not delivered (file not found); accepted events: ${receipt.platformMessageIds.join(", ")}`,
          };
        }
        return {
          status: "sent",
          messageId: receipt.platformMessageIds.at(-1),
          receipt,
        };
      },
    );
  } catch (error) {
    const retryable = !(error instanceof MatrixDeliveryPlanInvariantError);
    let cleanupError: unknown;
    if (!retryable) {
      try {
        await cleanupMatrixDeliveryPlans({ queueId: ctx.queueId });
      } catch (cleanupFailure) {
        cleanupError = cleanupFailure;
      }
    }
    const errorMessage = formatErrorMessage(
      error instanceof Error || typeof error === "string" ? error : "unknown error",
    );
    return {
      status: "unresolved",
      error:
        cleanupError === undefined
          ? errorMessage
          : `${errorMessage}; Matrix delivery-plan cleanup failed: ${formatErrorMessage(
              cleanupError instanceof Error || typeof cleanupError === "string"
                ? cleanupError
                : "unknown error",
            )}`,
      retryable,
    };
  }
}

export async function cleanupMatrixDeliveryPlans(ctx: { queueId: string }): Promise<void> {
  const store = createDeliveryPlanStore();
  await store.deleteExpired();
  const entries = await store.entries();
  const prefix = entries.length > 0 ? queuePrefix(ctx.queueId) : "";
  const keys = entries.filter((entry) => entry.key.startsWith(prefix)).map((entry) => entry.key);
  for (const key of keys) {
    await store.delete(key);
  }
}
