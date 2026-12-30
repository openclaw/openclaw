import { createHash } from "node:crypto";

export function taskReceiptSource(source?: {
  agentId?: string | null;
  sessionKey?: string | null;
  sessionId?: string | null;
  sessionLifecycleRevision?: string | null;
}): string | undefined {
  if (
    !source?.agentId ||
    !source.sessionKey ||
    !source.sessionId ||
    source.sessionLifecycleRevision === undefined
  ) {
    return undefined;
  }
  return JSON.stringify([
    source.agentId,
    source.sessionKey,
    source.sessionId,
    source.sessionLifecycleRevision,
  ]);
}

export type TaskReceipt = {
  source: string;
  contextId: string;
  createdAt: number;
};

const receipts = new Map<string, TaskReceipt>();
const MAX_RECEIPTS = 500;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CONTEXT_ID_BYTES = 512;
let receiptGeneration = 0;

export function isStorableContextId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_CONTEXT_ID_BYTES &&
    /^[\x20-\x7e]+$/.test(value)
  );
}

export function a2aPeerScope(parts: {
  accountId: string;
  peerName: string;
  url: string;
  outboundToken: string | null | undefined;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([parts.accountId, parts.peerName, parts.url, parts.outboundToken ?? null]),
    )
    .digest("hex");
}

function taskReceiptKey(peerScope: string, taskId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([peerScope, taskId]))
    .digest("hex");
}

export function pruneTaskReceipts(): void {
  for (const [key, receipt] of receipts) {
    if (Date.now() - receipt.createdAt >= RECEIPT_TTL_MS || receipts.size > MAX_RECEIPTS) {
      receipts.delete(key);
    }
  }
}

export function clearA2aTaskReadReceipts(): void {
  receiptGeneration += 1;
  receipts.clear();
}

export function currentReceiptGeneration(): number {
  return receiptGeneration;
}

export function getTaskReceipt(peerScope: string, taskId: string): TaskReceipt | undefined {
  return receipts.get(taskReceiptKey(peerScope, taskId));
}

export function revokeTaskReceipt(peerScope: string, taskId: string): void {
  receipts.delete(taskReceiptKey(peerScope, taskId));
}

export function recordAcceptedSend(input: {
  peerScope: string;
  taskId: string | undefined;
  source: string | undefined;
  contextId: unknown;
  generation: number;
}): boolean {
  if (!input.taskId) {
    return false;
  }
  const key = taskReceiptKey(input.peerScope, input.taskId);
  pruneTaskReceipts();
  const previous = receipts.get(key);
  const source = input.source;
  const contextId = input.contextId;
  const collision = previous !== undefined && previous.source !== source;
  if (
    collision ||
    source === undefined ||
    input.generation !== receiptGeneration ||
    !isStorableContextId(contextId)
  ) {
    receipts.delete(key);
    return false;
  }
  receipts.set(key, {
    source,
    contextId,
    createdAt: Date.now(),
  });
  pruneTaskReceipts();
  return true;
}
