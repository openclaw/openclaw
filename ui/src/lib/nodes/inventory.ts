/// <reference lib="es2024.collection" />

import { asFiniteNumber as optionalNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeTrimmedStringList,
  normalizeUniqueTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";
import type { PresenceEntry } from "../../api/types.ts";
import type { PairedDevice } from "./index.ts";

export type DeviceInventoryEntry = {
  id: string;
  name: string;
  displayName?: string;
  clientId?: string;
  clientMode?: string;
  platform?: string;
  deviceFamily?: string;
  version?: string;
  modelIdentifier?: string;
  remoteIp?: string;
  roles: string[];
  scopes: string[];
  connected: boolean;
  autoApproved: boolean;
  lastSeenAtMs?: number;
  approvedAtMs?: number;
  presence?: PresenceEntry;
  device?: PairedDevice;
  node?: NodeListNode;
};

export type DeviceInventoryGroup = {
  key: string;
  name: string;
  primary: DeviceInventoryEntry;
  duplicates: DeviceInventoryEntry[];
};

function maxDefined(...values: Array<number | undefined>): number | undefined {
  let max: number | undefined;
  for (const value of values) {
    if (value !== undefined && (max === undefined || value > max)) {
      max = value;
    }
  }
  return max;
}

function buildEntry(
  id: string,
  device?: PairedDevice,
  node?: NodeListNode,
  presence?: PresenceEntry,
): DeviceInventoryEntry {
  const roles = device
    ? normalizeUniqueTrimmedStringList([...(device.roles ?? []), device.role])
    : [];
  if (node?.paired && !roles.includes("node")) {
    roles.push("node");
  }
  const operatorLabel = normalizeOptionalString(device?.operatorLabel);
  const displayName = normalizeOptionalString(device?.displayName) ?? node?.displayName;
  const clientId = normalizeOptionalString(device?.clientId) ?? node?.clientId;
  return {
    id,
    name: operatorLabel ?? displayName ?? clientId ?? id,
    displayName,
    clientId,
    clientMode: normalizeOptionalString(device?.clientMode) ?? node?.clientMode,
    platform:
      normalizeOptionalString(presence?.platform) ??
      normalizeOptionalString(device?.platform) ??
      node?.platform,
    deviceFamily:
      normalizeOptionalString(presence?.deviceFamily) ??
      normalizeOptionalString(device?.deviceFamily) ??
      node?.deviceFamily,
    version: normalizeOptionalString(presence?.version) ?? node?.version,
    modelIdentifier: normalizeOptionalString(presence?.modelIdentifier) ?? node?.modelIdentifier,
    remoteIp: normalizeOptionalString(device?.remoteIp) ?? node?.remoteIp,
    roles,
    scopes: normalizeTrimmedStringList(device?.scopes),
    connected: node?.connected === true || device?.connected === true,
    autoApproved:
      device?.approvedVia === "silent" ||
      device?.approvedVia === "trusted-cidr" ||
      device?.approvedVia === "ssh-verified",
    lastSeenAtMs: maxDefined(
      device?.lastSeenAtMs,
      node?.lastSeenAtMs,
      node?.connectedAtMs,
      optionalNumber(presence?.ts),
    ),
    approvedAtMs: maxDefined(device?.approvedAtMs, node?.approvedAtMs),
    presence,
    device,
    node,
  };
}

function groupKey(entry: DeviceInventoryEntry): string {
  if (entry.id.startsWith("ssh:")) {
    return entry.id;
  }
  const name = entry.displayName?.toLowerCase();
  if (name) {
    return `name:${name}`;
  }
  const clientId = entry.clientId?.toLowerCase();
  const clientMode = entry.clientMode?.toLowerCase();
  if (clientId || clientMode) {
    return `client:${clientId ?? ""}:${clientMode ?? ""}`;
  }
  return `id:${entry.id}`;
}

function entryRecency(entry: DeviceInventoryEntry): number {
  return entry.lastSeenAtMs ?? entry.approvedAtMs ?? 0;
}

function compareEntries(left: DeviceInventoryEntry, right: DeviceInventoryEntry): number {
  const order =
    Number(right.connected) - Number(left.connected) || entryRecency(right) - entryRecency(left);
  return order !== 0 ? order : left.id.localeCompare(right.id);
}

export function buildDeviceInventory(params: {
  paired: PairedDevice[];
  nodes: NodeListNode[];
  presence?: PresenceEntry[];
}): DeviceInventoryGroup[] {
  const nodesById = new Map(params.nodes.map((node) => [node.nodeId, node]));
  const presenceById = new Map<string, PresenceEntry>();
  for (const presence of params.presence ?? []) {
    for (const rawId of [presence.deviceId, presence.instanceId]) {
      const id = normalizeOptionalString(rawId)?.toLowerCase();
      if (id) {
        presenceById.set(id, presence);
      }
    }
  }
  const entries = new Map<string, DeviceInventoryEntry>();
  for (const device of params.paired) {
    const id = normalizeOptionalString(device.deviceId);
    if (!id || entries.has(id)) {
      continue;
    }
    entries.set(id, buildEntry(id, device, nodesById.get(id), presenceById.get(id.toLowerCase())));
  }
  for (const [id, node] of nodesById) {
    if (!entries.has(id)) {
      entries.set(id, buildEntry(id, undefined, node, presenceById.get(id.toLowerCase())));
    }
  }

  const groupsByKey = Map.groupBy(entries.values(), groupKey);

  const groups: DeviceInventoryGroup[] = [];
  for (const [key, bucket] of groupsByKey) {
    const [primary, ...others] = bucket.toSorted(compareEntries);
    if (!primary) {
      continue;
    }
    const duplicates: DeviceInventoryEntry[] = [];
    groups.push({ key, name: primary.name, primary, duplicates });
    for (const entry of others) {
      if (entry.connected) {
        groups.push({ key: `id:${entry.id}`, name: entry.name, primary: entry, duplicates: [] });
      } else {
        duplicates.push(entry);
      }
    }
  }
  return groups.toSorted((left, right) => {
    const order = compareEntries(left.primary, right.primary);
    return order !== 0 ? order : left.name.localeCompare(right.name);
  });
}

export function listStaleInventoryEntries(groups: DeviceInventoryGroup[]): DeviceInventoryEntry[] {
  return groups.flatMap((group) =>
    group.duplicates.filter(
      (entry) =>
        !entry.connected &&
        (entry.autoApproved ||
          (entry.device !== undefined && entry.device.approvedVia === undefined)),
    ),
  );
}

export function findGatewayPresence(presence: PresenceEntry[]): PresenceEntry | undefined {
  return presence.find((entry) => normalizeOptionalString(entry.mode)?.toLowerCase() === "gateway");
}

export function listUnpairedPresence(
  presence: PresenceEntry[],
  groups: DeviceInventoryGroup[],
): PresenceEntry[] {
  const knownIds = new Set<string>();
  for (const group of groups) {
    for (const entry of [group.primary, ...group.duplicates]) {
      knownIds.add(entry.id.toLowerCase());
    }
  }
  return presence.filter((entry) => {
    if (normalizeOptionalString(entry.mode)?.toLowerCase() === "gateway") {
      return false;
    }
    if (normalizeOptionalString(entry.reason)?.toLowerCase() === "disconnect") {
      return false;
    }
    const ids = [entry.deviceId, entry.instanceId]
      .map((id) => normalizeOptionalString(id)?.toLowerCase())
      .filter((id): id is string => id !== undefined);
    if (
      ids.length === 0 &&
      !normalizeOptionalString(entry.host) &&
      !normalizeOptionalString(entry.mode)
    ) {
      return false;
    }
    return !ids.some((id) => knownIds.has(id));
  });
}

export function resolveInventoryRemoval(entry: DeviceInventoryEntry): {
  removeNode: boolean;
  removeDevice: boolean;
} {
  const hasNodeRole = entry.roles.includes("node");
  const nonNodeRoles = entry.roles.filter((role) => role !== "node");
  return {
    removeNode: hasNodeRole || entry.node?.paired === true,
    removeDevice: Boolean(entry.device) && (nonNodeRoles.length > 0 || entry.roles.length === 0),
  };
}

export function presenceConnectivitySignature(entries: PresenceEntry[]): string {
  const states = new Map<string, "connected" | "offline">();
  for (const entry of entries) {
    const id = (entry.deviceId ?? entry.instanceId)?.trim().toLowerCase();
    if (!id || entry.mode?.trim().toLowerCase() === "gateway") {
      continue;
    }
    const key = entry.roles?.includes("node") ? `${id}:node` : id;
    states.set(key, entry.reason?.trim().toLowerCase() === "disconnect" ? "offline" : "connected");
  }
  return JSON.stringify([...states].toSorted(([left], [right]) => left.localeCompare(right)));
}
