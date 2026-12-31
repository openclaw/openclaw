import { createHash, randomUUID } from "node:crypto";
import { resolveAgentIdFromSessionKey } from "openclaw/plugin-sdk/routing";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";

type TaskReceipt = {
  peerScope: string;
  taskId: string;
  contextId: string;
  sessionKey: string;
  agentId: string;
  createdAt: number;
};

const receipts = new Map<string, TaskReceipt>();
const pendingReports = new Map<string, Set<Promise<void>>>();
const MAX_RECEIPTS = 500;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEER_ID_BYTES = 512;
let generation: symbol | undefined;

function isExpired(receipt: TaskReceipt): boolean {
  return Date.now() - receipt.createdAt >= RECEIPT_TTL_MS;
}

export function isStorablePeerId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_PEER_ID_BYTES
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

export function startTaskReceipts(): void {
  receipts.clear();
  generation = Symbol("a2a-task-receipts");
}

export function stopTaskReceipts(): void {
  receipts.clear();
  generation = undefined;
}

export function currentReceiptGeneration(): symbol | undefined {
  return generation;
}

export function getTaskReceipt(readId: string): TaskReceipt | undefined {
  const receipt = receipts.get(readId);
  return receipt && !isExpired(receipt) ? receipt : undefined;
}

export function revokeTaskReceipts(peerScope: string, taskId: string): void {
  for (const [readId, receipt] of receipts) {
    if (receipt.peerScope === peerScope && receipt.taskId === taskId) {
      receipts.delete(readId);
    }
  }
}

export function revokePeerReceipts(peerScope: string): void {
  for (const [readId, receipt] of receipts) {
    if (receipt.peerScope === peerScope) {
      receipts.delete(readId);
    }
  }
}

/** Holds back reads from a peer until its rejected send is checked for a reassigned task. */
export function trackPeerReport(peerScope: string, report: Promise<void>): void {
  const reports = pendingReports.get(peerScope) ?? new Set();
  pendingReports.set(peerScope, reports.add(report));
  void report.finally(() => {
    reports.delete(report);
    if (reports.size === 0) {
      pendingReports.delete(peerScope);
    }
  });
}

export async function settlePeerReports(peerScope: string, signal: AbortSignal): Promise<void> {
  const reports = pendingReports.get(peerScope);
  if (reports) {
    await racePromiseWithAbortSignal(Promise.all(reports), signal);
  }
}

export function issueTaskReadId(input: {
  peerScope: string;
  taskId: string;
  contextId: string;
  sessionKey: string | undefined;
  generation: symbol | undefined;
}): string | undefined {
  const { peerScope, taskId, contextId, sessionKey } = input;
  for (const [readId, receipt] of receipts) {
    if (isExpired(receipt)) {
      receipts.delete(readId);
    }
  }
  const reported = [...receipts.values()].filter(
    (receipt) => receipt.peerScope === peerScope && receipt.taskId === taskId,
  );
  if (!sessionKey || reported.some((receipt) => receipt.sessionKey !== sessionKey)) {
    revokeTaskReceipts(peerScope, taskId);
    return undefined;
  }
  if (!generation || input.generation !== generation) {
    return undefined;
  }
  const readId = `read-${randomUUID()}`;
  receipts.set(readId, {
    peerScope,
    taskId,
    contextId,
    sessionKey,
    agentId: resolveAgentIdFromSessionKey(sessionKey),
    createdAt: Date.now(),
  });
  for (const oldest of receipts.keys()) {
    if (receipts.size <= MAX_RECEIPTS) {
      break;
    }
    receipts.delete(oldest);
  }
  return readId;
}
