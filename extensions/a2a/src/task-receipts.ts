import { createHash, randomUUID } from "node:crypto";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";

type TaskOwner = { readonly agentId: string };

type TaskReceipt = {
  peerScope: string;
  taskId: string;
  contextId: string;
  owner: TaskOwner;
  createdAt: number;
};

const receipts = new Map<string, TaskReceipt>();
const owners = new Map<string, TaskOwner>();
const sendOwners = new Map<string, TaskOwner>();
const pendingReports = new Map<string, Set<Promise<void>>>();
const MAX_ENTRIES = 500;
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
  owners.clear();
  sendOwners.clear();
  generation = Symbol("a2a-task-receipts");
}

export function stopTaskReceipts(): void {
  receipts.clear();
  owners.clear();
  sendOwners.clear();
  generation = undefined;
}

export function currentReceiptGeneration(): symbol | undefined {
  return generation;
}

function dropOldest(entries: Map<string, unknown>): void {
  for (const oldest of entries.keys()) {
    if (entries.size <= MAX_ENTRIES) {
      break;
    }
    entries.delete(oldest);
  }
}

type SessionIdentity = Pick<ChannelMessageActionContext, "agentId" | "sessionId">;

export function findTaskOwner({ agentId, sessionId }: SessionIdentity): TaskOwner | undefined {
  const owner = sessionId ? owners.get(sessionId) : undefined;
  return agentId && owner?.agentId === normalizeAgentId(agentId) ? owner : undefined;
}

export function endTaskOwner(sessionId: string): void {
  owners.delete(sessionId);
}

export function registerSendOwner(session: SessionIdentity): string | undefined {
  const { agentId, sessionId } = session;
  if (!generation || !agentId || !sessionId) {
    return undefined;
  }
  const owner = findTaskOwner(session) ?? { agentId: normalizeAgentId(agentId) };
  owners.delete(sessionId);
  owners.set(sessionId, owner);
  dropOldest(owners);
  const sendId = randomUUID();
  sendOwners.set(sendId, owner);
  dropOldest(sendOwners);
  return sendId;
}

export function takeSendOwner(sendId: unknown): TaskOwner | undefined {
  if (typeof sendId !== "string") {
    return undefined;
  }
  const owner = sendOwners.get(sendId);
  sendOwners.delete(sendId);
  return owner;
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
  for (const [readId, receipt] of receipts) {
    if (isExpired(receipt)) {
      receipts.delete(readId);
    }
  }
  const reported = [...receipts.values()].filter(
    (receipt) => receipt.peerScope === peerScope && receipt.taskId === taskId,
  );
  if (!owner || reported.some((receipt) => receipt.owner !== owner)) {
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
  dropOldest(receipts);
  return readId;
}
