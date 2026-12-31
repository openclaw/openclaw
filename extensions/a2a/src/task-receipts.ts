import { createHash, randomUUID } from "node:crypto";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";

type TaskOwner = { readonly agentId: string; readonly sessionId: string };

type TaskReceipt = {
  readonly peerScope: string;
  readonly taskId: string;
  readonly contextId: string;
  readonly earlierOwners: readonly TaskOwner[];
  readonly createdAt: number;
  owner?: TaskOwner;
};

type UnsettledPeer = {
  readonly reports: Set<Promise<void>>;
  readonly closedTasks: Set<string>;
  closed: boolean;
};

const receipts = new Map<string, TaskReceipt>();
const preparedSends = new Map<string, { readonly owner: TaskOwner; readonly createdAt: number }>();
const pendingReads = new Map<TaskReceipt, number>();
const unclaimedReadIds = new WeakMap<object, string>();
const unsettledPeers = new Map<string, UnsettledPeer>();
const MAX_ENTRIES = 500;
const MAX_PREPARED_SENDS = 5_000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PEER_ID_BYTES = 512;
let generation: symbol | undefined;

function isExpired({ createdAt }: { createdAt: number }): boolean {
  return Date.now() - createdAt >= RECEIPT_TTL_MS;
}

function dropReceipt(readId: string, { peerScope, taskId }: TaskReceipt): void {
  receipts.delete(readId);
  closeTask(peerScope, taskId);
}

function dropOldest(claimed: boolean): void {
  const entries = [...receipts].filter(([, { owner }]) => (owner !== undefined) === claimed);
  for (const [readId, receipt] of entries.slice(0, Math.max(0, entries.length - MAX_ENTRIES))) {
    dropReceipt(readId, receipt);
  }
}

function closeTask(peerScope: string, taskId: string): void {
  const peer = unsettledPeers.get(peerScope);
  if (!peer || peer.closed || !isStorablePeerId(taskId)) {
    return;
  }
  peer.closedTasks.add(taskId);
  if (peer.closedTasks.size > MAX_ENTRIES) {
    peer.closedTasks.clear();
    peer.closed = true;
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
  preparedSends.clear();
  generation = Symbol("a2a-task-receipts");
}

export function stopTaskReceipts(): void {
  receipts.clear();
  preparedSends.clear();
  generation = undefined;
}

export function currentReceiptGeneration(): symbol | undefined {
  return generation;
}

type SessionIdentity = Pick<
  ChannelMessageActionContext,
  "agentId" | "sessionId" | "gatewayClientScopes" | "conversationReadOrigin"
>;

function resolveTaskOwner(session: SessionIdentity): TaskOwner | undefined {
  const { agentId, sessionId, gatewayClientScopes, conversationReadOrigin } = session;
  if (gatewayClientScopes !== undefined || conversationReadOrigin === "direct-operator") {
    return undefined;
  }
  return agentId && sessionId ? { agentId: normalizeAgentId(agentId), sessionId } : undefined;
}

export function isTaskOwner(owner: TaskOwner | undefined, session: SessionIdentity): boolean {
  const current = resolveTaskOwner(session);
  return (
    owner !== undefined &&
    owner.sessionId === current?.sessionId &&
    owner.agentId === current.agentId
  );
}

export function prepareTaskSend(session: SessionIdentity): string | undefined {
  const owner = resolveTaskOwner(session);
  if (!generation || !owner) {
    return undefined;
  }
  const sendId = randomUUID();
  preparedSends.set(sendId, { owner, createdAt: Date.now() });
  for (const oldest of preparedSends.keys()) {
    if (preparedSends.size <= MAX_PREPARED_SENDS) {
      break;
    }
    preparedSends.delete(oldest);
  }
  return sendId;
}

type SentTaskMeta = Record<string, unknown>;

export function withUnclaimedReadId(meta: SentTaskMeta, readId: string | undefined): SentTaskMeta {
  if (readId) {
    unclaimedReadIds.set(meta, readId);
  }
  return meta;
}

export function claimTaskReceipts(
  sendId: unknown,
  sentTasks: readonly (SentTaskMeta | undefined)[],
): void {
  const send = typeof sendId === "string" ? preparedSends.get(sendId) : undefined;
  if (typeof sendId === "string") {
    preparedSends.delete(sendId);
  }
  for (const meta of sentTasks) {
    const readId = meta && unclaimedReadIds.get(meta);
    const receipt = readId ? receipts.get(readId) : undefined;
    if (!meta || !readId || !receipt || receipt.owner) {
      continue;
    }
    if (
      send &&
      !isExpired(send) &&
      receipt.earlierOwners.every((earlier) => isTaskOwner(earlier, send.owner))
    ) {
      receipt.owner = send.owner;
      receipts.delete(readId);
      receipts.set(readId, receipt);
      dropOldest(true);
      meta.readId = readId;
    } else {
      dropReceipt(readId, receipt);
    }
  }
}

export function endSessionTasks(sessionId: string): void {
  for (const [readId, receipt] of receipts) {
    if (receipt.owner?.sessionId === sessionId) {
      dropReceipt(readId, receipt);
    }
  }
  for (const [sendId, { owner }] of preparedSends) {
    if (owner.sessionId === sessionId) {
      preparedSends.delete(sendId);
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
      dropReceipt(readId, receipt);
    }
  }
  closeTask(peerScope, taskId);
}

export function revokePeerReceipts(peerScope: string): void {
  for (const [readId, receipt] of receipts) {
    if (receipt.peerScope === peerScope) {
      dropReceipt(readId, receipt);
    }
  }
  const peer = unsettledPeers.get(peerScope);
  if (peer) {
    peer.closed = true;
  }
}

export function trackPeerReport(peerScope: string, report: Promise<void>): void {
  const peer = unsettledPeers.get(peerScope) ?? {
    reports: new Set(),
    closedTasks: new Set(),
    closed: false,
  };
  unsettledPeers.set(peerScope, peer);
  peer.reports.add(report);
  void report.finally(() => {
    peer.reports.delete(report);
    if (peer.reports.size === 0) {
      unsettledPeers.delete(peerScope);
    }
  });
}

export function holdReceipt(receipt: TaskReceipt): () => void {
  pendingReads.set(receipt, (pendingReads.get(receipt) ?? 0) + 1);
  return () => {
    const others = (pendingReads.get(receipt) ?? 1) - 1;
    if (others > 0) {
      pendingReads.set(receipt, others);
    } else {
      pendingReads.delete(receipt);
    }
  };
}

export function isKeptReceipt(readId: string, receipt: TaskReceipt): boolean {
  return receipts.get(readId) === receipt;
}

export function isSettledReceipt(readId: string, receipt: TaskReceipt): boolean {
  return getTaskReceipt(readId) === receipt && !unsettledPeers.has(receipt.peerScope);
}

export async function settlePeerReports(peerScope: string, signal: AbortSignal): Promise<void> {
  let peer: UnsettledPeer | undefined;
  while ((peer = unsettledPeers.get(peerScope))) {
    await racePromiseWithAbortSignal(Promise.all(peer.reports), signal);
  }
}

export function issueTaskReadId(input: {
  peerScope: string;
  taskId: string;
  contextId: string;
  generation: symbol | undefined;
}): string | undefined {
  const { peerScope, taskId, contextId } = input;
  for (const [readId, receipt] of receipts) {
    if (isExpired(receipt) && !pendingReads.has(receipt)) {
      receipts.delete(readId);
    }
  }
  const earlier = [...receipts.values()].filter(
    (receipt) => receipt.peerScope === peerScope && receipt.taskId === taskId,
  );
  const earlierOwners = earlier.flatMap(({ owner }) => owner ?? []);
  const unsettled = unsettledPeers.get(peerScope);
  const disputed =
    earlierOwners.length < earlier.length ||
    unsettled?.closed ||
    unsettled?.closedTasks.has(taskId);
  if (earlier.length > 0 || disputed) {
    revokeTaskReceipts(peerScope, taskId);
  }
  if (disputed || !generation || input.generation !== generation) {
    return undefined;
  }
  const readId = `read-${randomUUID()}`;
  receipts.set(readId, { peerScope, taskId, contextId, earlierOwners, createdAt: Date.now() });
  dropOldest(false);
  return readId;
}
