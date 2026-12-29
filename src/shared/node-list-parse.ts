import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { NodeListNode, PairedNode, PairingList, PendingRequest } from "./node-list-types.js";

function normalizePendingRequest(row: PendingRequest): PendingRequest | null {
  const requestId = normalizeOptionalString(row?.requestId);
  const nodeId = normalizeOptionalString(row?.nodeId);
  if (requestId === undefined || nodeId === undefined) {
    return null;
  }
  return {
    ...row,
    requestId,
    nodeId,
    displayName: normalizeOptionalString(row.displayName),
    platform: normalizeOptionalString(row.platform),
    version: normalizeOptionalString(row.version),
    coreVersion: normalizeOptionalString(row.coreVersion),
    uiVersion: normalizeOptionalString(row.uiVersion),
    remoteIp: normalizeOptionalString(row.remoteIp),
  };
}

function normalizePairedNode(row: PairedNode): PairedNode | null {
  const nodeId = normalizeOptionalString(row?.nodeId);
  if (nodeId === undefined) {
    return null;
  }
  return {
    ...row,
    nodeId,
    displayName: normalizeOptionalString(row.displayName),
    platform: normalizeOptionalString(row.platform),
    version: normalizeOptionalString(row.version),
    coreVersion: normalizeOptionalString(row.coreVersion),
    uiVersion: normalizeOptionalString(row.uiVersion),
    remoteIp: normalizeOptionalString(row.remoteIp),
    lastSeenReason: normalizeOptionalString(row.lastSeenReason),
  };
}

export function parsePairingList(value: unknown): PairingList {
  const obj = asRecord(value);
  const pending = Array.isArray(obj.pending)
    ? (obj.pending as PendingRequest[])
        .map(normalizePendingRequest)
        .filter((row): row is PendingRequest => row !== null)
    : [];
  const paired = Array.isArray(obj.paired)
    ? (obj.paired as PairedNode[])
        .map(normalizePairedNode)
        .filter((row): row is PairedNode => row !== null)
    : [];
  return { pending, paired };
}

export function parseNodeList(value: unknown): NodeListNode[] {
  const obj = asRecord(value);
  return Array.isArray(obj.nodes) ? (obj.nodes as NodeListNode[]) : [];
}
