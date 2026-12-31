import { createHash, randomUUID } from "node:crypto";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";

type TaskOwner = { readonly agentId: string; readonly sessionId: string };
type PendingSend = { readonly owner: TaskOwner; readonly createdAt: number; started: boolean };

type TaskReceipt = {
  peerScope: string;
  taskId: string;
  contextId: string;
  owner: TaskOwner;
  createdAt: number;
};

const receipts = new Map<string, TaskReceipt>();
const pendingSends = new Map<string, PendingSend>();
const pendingReports = new Map<string, Set<Promise<void>>>();
const MAX_RECEIPTS = 500;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEER_ID_BYTES = 512;
let generation: symbol | undefined;

function isExpired({ createdAt }: { createdAt: number }): boolean {
  return Date.now() - createdAt >= RECEIPT_TTL_MS;
}

function dropExpired(entries: Map<string, { createdAt: number }>): void {
  for (const [id, entry] of entries) {
    if (isExpired(entry)) {
      entries.delete(id);
    }
  }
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
  pendingSends.clear();
  generation = Symbol("a2a-task-receipts");
}

export function stopTaskReceipts(): void {
  receipts.clear();
  pendingSends.clear();
  generation = undefined;
}

export function currentReceiptGeneration(): symbol | undefined {
  return generation;
}

type SessionIdentity = Pick<ChannelMessageActionContext, "agentId" | "sessionId">;

function resolveTaskOwner({ agentId, sessionId }: SessionIdentity): TaskOwner | undefined {
  return agentId && sessionId ? { agentId: normalizeAgentId(agentId), sessionId } : undefined;
}

export function isTaskOwner(owner: TaskOwner, session: SessionIdentity): boolean {
  const current = resolveTaskOwner(session);
  return owner.sessionId === current?.sessionId && owner.agentId === current.agentId;
}

export function prepareTaskSend(session: SessionIdentity): string | undefined {
  const owner = resolveTaskOwner(session);
  if (!generation || !owner) {
    return undefined;
  }
  dropExpired(pendingSends);
  const sendId = randomUUID();
  pendingSends.set(sendId, { owner, createdAt: Date.now(), started: false });
  return sendId;
}

export function startTaskSend(sendId: unknown): string | undefined {
  if (typeof sendId !== "string") {
    return undefined;
  }
  const send = pendingSends.get(sendId);
  if (!send || send.started) {
    return undefined;
  }
  send.started = true;
  return sendId;
}

export function finishTaskSend(startedSendId: string | undefined): TaskOwner | undefined {
  if (!startedSendId) {
    return undefined;
  }
  const owner = pendingSends.get(startedSendId)?.owner;
  pendingSends.delete(startedSendId);
  return owner;
}

export function endSessionTasks(sessionId: string): void {
  for (const entries of [receipts, pendingSends]) {
    for (const [id, { owner }] of entries) {
      if (owner.sessionId === sessionId) {
        entries.delete(id);
      }
    }
  }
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
  owner: TaskOwner | undefined;
  generation: symbol | undefined;
}): string | undefined {
  const { peerScope, taskId, contextId, owner } = input;
  dropExpired(receipts);
  const reported = [...receipts.values()].filter(
    (receipt) => receipt.peerScope === peerScope && receipt.taskId === taskId,
  );
  if (!owner || reported.some((receipt) => !isTaskOwner(receipt.owner, owner))) {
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
    owner,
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
