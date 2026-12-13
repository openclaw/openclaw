// Presentation-free by contract: confirmations and secret reveals belong to the owning
// page, because native window.confirm/window.prompt silently answer in webviews with no
// dialog bridge and would end the action with no outcome and no recorded reason.
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type {
  ExecApprovalsNodeSnapshot as GatewayExecApprovalsNodeSnapshot,
  ExecApprovalsSnapshot as GatewayExecApprovalsSnapshot,
} from "../../../../packages/gateway-protocol/src/schema/exec-approvals.js";
import type { DevicePairingList } from "../../../../src/gateway/device-pairing-list.types.js";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";
import { copyWithPathPatch, pruneEmptyConfigForm } from "../config-form-utils.ts";
import { formatUiError } from "../format-error.ts";
import { clearDeviceAuthToken, loadOrCreateDeviceIdentity, storeDeviceAuthToken } from "./index.ts";

type GatewayRequestClient = {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
};

type WireExecApprovalsFile = GatewayExecApprovalsSnapshot["file"];
type WireExecApprovalsAgent = NonNullable<WireExecApprovalsFile["agents"]>[string];

export type ExecApprovalsResolvedDefaults = NonNullable<
  GatewayExecApprovalsSnapshot["resolvedDefaults"]
>;
export type ExecSecurity = ExecApprovalsResolvedDefaults["security"];
export type ExecAsk = ExecApprovalsResolvedDefaults["ask"];
// Editor choices stay closed even though the wire accepts policy strings for host normalization.
type ExecApprovalsDefaults = Partial<ExecApprovalsResolvedDefaults>;

export type ExecApprovalsFile = {
  version?: number;
  socket?: Pick<NonNullable<WireExecApprovalsFile["socket"]>, "path">;
  defaults?: ExecApprovalsDefaults;
  agents?: Record<string, ExecApprovalsDefaults & Pick<WireExecApprovalsAgent, "allowlist">>;
};

type FileExecApprovalsSnapshot = Omit<GatewayExecApprovalsSnapshot, "file"> & {
  file: ExecApprovalsFile;
};

type NativeExecApprovalRule = NonNullable<GatewayExecApprovalsNodeSnapshot["rules"]>[number];

export type NativeExecApprovalsSnapshot =
  | {
      enabled: true;
      hash: string;
      baseHash?: string;
      defaultAction: NativeExecApprovalRule["action"];
      rules: NativeExecApprovalRule[];
      constraints?: Record<string, boolean>;
    }
  | { enabled: false; message?: string };

export type ExecApprovalsSnapshot = FileExecApprovalsSnapshot | NativeExecApprovalsSnapshot;

export type ExecApprovalsTarget = { kind: "gateway" } | { kind: "node"; nodeId: string };

type NodesRequestState = {
  client: GatewayRequestClient | null;
  connected: boolean;
  // Auto-reconnect keeps the same client; the page advances this generation
  // whenever requests from the previous connection must become inert.
  requestGeneration: number;
};

type QueuedRefresh = "none" | "quiet" | "visible";

type InventoryState = NodesRequestState & {
  nodesLoading: boolean;
  nodesQueuedRefresh: QueuedRefresh;
  nodes: NodeListNode[];
  lastError: string | null;
  devicesLoading: boolean;
  devicesQueuedRefresh: QueuedRefresh;
  devicesError: string | null;
  devicesList: DevicePairingList | null;
  // Device and node pairing requestIds with an approve or reject in flight.
  devicesDeciding: readonly { requestId: string }[];
};

type ExecApprovalsState = NodesRequestState & {
  execApprovalsLoading: boolean;
  execApprovalsSaving: boolean;
  execApprovalsDirty: boolean;
  execApprovalsSnapshot: ExecApprovalsSnapshot | null;
  gatewayHostDefaults: ExecApprovalsResolvedDefaults | null;
  execApprovalsForm: ExecApprovalsFile | null;
  execApprovalsError: string | null;
  execApprovalsSavedNotice: boolean;
  lastError: string | null;
};

export type DevicesPageDataState = InventoryState & ExecApprovalsState;

export function createInitialDevicesState(
  snapshot: Partial<{ client: GatewayRequestClient | null; connected: boolean }> = {},
): DevicesPageDataState {
  return {
    client: snapshot.client ?? null,
    connected: snapshot.connected ?? false,
    requestGeneration: 0,
    nodesLoading: false,
    nodesQueuedRefresh: "none",
    nodes: [],
    lastError: null,
    devicesLoading: false,
    devicesQueuedRefresh: "none",
    devicesError: null,
    devicesList: null,
    devicesDeciding: [],
    execApprovalsLoading: false,
    execApprovalsSaving: false,
    execApprovalsDirty: false,
    execApprovalsSnapshot: null,
    gatewayHostDefaults: null,
    execApprovalsForm: null,
    execApprovalsError: null,
    execApprovalsSavedNotice: false,
  };
}

function isCurrentNodesRequest(
  state: NodesRequestState,
  client: GatewayRequestClient,
  generation: number,
): boolean {
  return state.connected && state.client === client && state.requestGeneration === generation;
}

export function loadNodes(state: InventoryState, opts?: { quiet?: boolean }) {
  return loadInventory(state, "nodes", opts);
}

export function loadDevices(state: InventoryState, opts?: { quiet?: boolean }) {
  return loadInventory(state, "devices", opts);
}

async function loadInventory(
  state: InventoryState,
  kind: "nodes" | "devices",
  opts?: { quiet?: boolean },
) {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  const loading = `${kind}Loading` as const;
  const queuedRefresh = `${kind}QueuedRefresh` as const;
  const error = kind === "nodes" ? "lastError" : "devicesError";
  if (state[loading]) {
    state[queuedRefresh] =
      state[queuedRefresh] === "visible" || opts?.quiet !== true ? "visible" : "quiet";
    return;
  }
  state[loading] = true;
  if (!opts?.quiet) {
    state[error] = null;
  }
  const generation = state.requestGeneration;
  try {
    if (kind === "nodes") {
      const res = await client.request<{ nodes: NodeListNode[] }>("node.list", {});
      if (isCurrentNodesRequest(state, client, generation)) {
        state.nodes = res.nodes;
      }
    } else {
      const res = await client.request<DevicePairingList>("device.pair.list", {});
      if (isCurrentNodesRequest(state, client, generation)) {
        state.devicesList = res;
      }
    }
  } catch (err) {
    if (!opts?.quiet && isCurrentNodesRequest(state, client, generation)) {
      state[error] = formatUiError(err);
    }
  } finally {
    if (isCurrentNodesRequest(state, client, generation)) {
      state[loading] = false;
      const queued = state[queuedRefresh];
      state[queuedRefresh] = "none";
      if (queued !== "none") {
        await loadInventory(state, kind, { quiet: queued === "quiet" });
      }
    }
  }
}

// Persist accepted mutations before fencing their captured connection's view refresh.
async function runDeviceMutation<T>(
  state: InventoryState,
  mutate: (client: GatewayRequestClient) => Promise<T>,
): Promise<T | null> {
  const client = state.client;
  if (!client || !state.connected) {
    return null;
  }
  const generation = state.requestGeneration;
  try {
    const result = await mutate(client);
    if (isCurrentNodesRequest(state, client, generation)) {
      await loadDevices(state);
    }
    return result;
  } catch (err) {
    if (isCurrentNodesRequest(state, client, generation)) {
      state.devicesError = formatUiError(err);
    }
    return null;
  }
}

// One decision per request: the Gateway answers a repeat with "unknown requestId",
// which would replace the accepted outcome with an error.
async function decidePairing(
  state: InventoryState,
  requestId: string,
  decide: () => Promise<unknown>,
) {
  if (state.devicesDeciding.some((decision) => decision.requestId === requestId)) {
    return;
  }
  const decision = { requestId };
  state.devicesDeciding = [...state.devicesDeciding, decision];
  try {
    await decide();
  } finally {
    // A retired decision must not release a replacement for the same request.
    state.devicesDeciding = state.devicesDeciding.filter((pending) => pending !== decision);
  }
}

export async function approveDevicePairing(state: InventoryState, requestId: string) {
  await decidePairing(state, requestId, () =>
    runDeviceMutation(state, (client) => client.request("device.pair.approve", { requestId })),
  );
}

export async function rejectDevicePairing(state: InventoryState, requestId: string) {
  await decidePairing(state, requestId, () =>
    runDeviceMutation(state, (client) => client.request("device.pair.reject", { requestId })),
  );
}

export type InventoryRemovalRequest = {
  id: string;
  name: string;
  removeNode: boolean;
  removeDevice: boolean;
};

async function removeInventoryEntryRpc(
  client: GatewayRequestClient,
  entry: InventoryRemovalRequest,
) {
  // Node removal first: it revokes the node role (deleting node-only device rows)
  // and clears any legacy node pairing under the same id. A mixed-role record
  // then loses its remaining roles via the device-level removal.
  if (entry.removeNode) {
    await client.request("node.pair.remove", { nodeId: entry.id });
  }
  if (entry.removeDevice) {
    await client.request("device.pair.remove", { deviceId: entry.id });
  }
}

// Reload quietly and assign the failure afterwards: a non-quiet loadDevices
// clears devicesError first, which would erase the message before it renders.
async function reloadInventory(state: InventoryState, opts?: { error?: string }) {
  const quiet = opts?.error !== undefined;
  await Promise.all([loadDevices(state, { quiet }), loadNodes(state, { quiet })]);
  if (opts?.error !== undefined) {
    state.devicesError = opts.error;
  }
}

// Inventory mutations refresh the current connection, including after failed partial removals.
async function runInventoryMutation(
  state: InventoryState,
  mutate: (client: GatewayRequestClient) => Promise<unknown>,
) {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  try {
    await mutate(client);
    await reloadInventory(state);
  } catch (err) {
    await reloadInventory(state, { error: formatUiError(err) });
  }
}

export function removeInventoryEntry(state: InventoryState, entry: InventoryRemovalRequest) {
  return runInventoryMutation(state, (client) => removeInventoryEntryRpc(client, entry));
}

export async function removeStaleInventoryEntries(
  state: InventoryState,
  entries: InventoryRemovalRequest[],
) {
  const client = state.client;
  if (!client || !state.connected || entries.length === 0) {
    return;
  }
  const failures: string[] = [];
  for (const entry of entries) {
    try {
      await removeInventoryEntryRpc(client, entry);
    } catch (err) {
      failures.push(`${entry.name}: ${formatUiError(err)}`);
    }
  }
  await reloadInventory(
    state,
    failures.length > 0
      ? {
          error: `Couldn’t remove ${failures.length} entr${failures.length === 1 ? "y" : "ies"}. Review the remaining entries before trying again. Details: ${failures[0]}`,
        }
      : undefined,
  );
}

/** Null closes the rename dialog; an error leaves the attempted alias retryable. */
export async function renameDevice(
  state: InventoryState,
  params: { deviceId: string; label: string },
): Promise<string | null> {
  const client = state.client;
  if (!client || !state.connected) {
    const message = formatUiError(new Error("The Gateway connection is not available."));
    state.devicesError = message;
    return message;
  }
  const generation = state.requestGeneration;
  try {
    await client.request("device.pair.rename", params);
    if (isCurrentNodesRequest(state, client, generation)) {
      await loadDevices(state);
    }
    return null;
  } catch (err) {
    const message = formatUiError(err);
    if (isCurrentNodesRequest(state, client, generation)) {
      state.devicesError = message;
    }
    return message;
  }
}

export function approveNodePairingRequest(state: InventoryState, requestId: string) {
  return decidePairing(state, requestId, () =>
    runInventoryMutation(state, (client) => client.request("node.pair.approve", { requestId })),
  );
}

export function rejectNodePairingRequest(state: InventoryState, requestId: string) {
  return decidePairing(state, requestId, () =>
    runInventoryMutation(state, (client) => client.request("node.pair.reject", { requestId })),
  );
}

/**
 * How a rotation ended, for the owning page to report. The Gateway echoes the bearer
 * token only to a device rotating its own token, so a cross-device rotation is a real
 * outcome with no secret to show rather than a failure.
 */
export type RotatedDeviceTokenOutcome =
  | { delivery: "in-band"; token: string }
  | { delivery: "withheld-cross-device" };

/**
 * The Gateway echoes back the raw request `deviceId` and the stored `role`, so a returned
 * grant is compared on the same trim normalization the device-auth store applies
 * (`normalizeDeviceAuthRole`) rather than by raw equality.
 */
function matchesRequestedGrant(value: unknown, requested: string): boolean {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === requested.trim();
}

// Browser RPC responses are unvalidated. Require the requested grant and a matching
// delivery/secret pair before presenting either outcome: the old token is already dead.
function classifyRotationOutcome(
  payload: unknown,
  requested: { deviceId: string; role: string },
): RotatedDeviceTokenOutcome {
  const result = asOptionalRecord(payload);
  const scopes = result?.scopes;
  const rotatedAtMs = result?.rotatedAtMs;
  const identified =
    matchesRequestedGrant(result?.deviceId, requested.deviceId) &&
    matchesRequestedGrant(result?.role, requested.role) &&
    Array.isArray(scopes) &&
    scopes.every((scope: unknown) => typeof scope === "string" && scope.length > 0) &&
    typeof rotatedAtMs === "number" &&
    Number.isInteger(rotatedAtMs) &&
    rotatedAtMs >= 0;
  // An empty token is malformed, not a withheld secret.
  const rawToken = result?.token;
  const token = typeof rawToken === "string" && rawToken.length > 0 ? rawToken : undefined;
  const tokenAbsent = rawToken === undefined;
  const delivery = result?.tokenDelivery;
  if (identified) {
    if (token && (delivery === undefined || delivery === "in-band")) {
      return { delivery: "in-band", token };
    }
    if (tokenAbsent && (delivery === undefined || delivery === "withheld-cross-device")) {
      return { delivery: "withheld-cross-device" };
    }
  }
  throw new Error(
    `Rotation returned an unusable result (tokenDelivery=${JSON.stringify(delivery)}, token ${token ? "present" : tokenAbsent ? "absent" : "malformed"}). The previous token no longer works; pair the device again if it does not reconnect.`,
  );
}

export async function rotateDeviceToken(
  state: InventoryState,
  params: { deviceId: string; gatewayUrl: string; role: string; scopes?: string[] },
): Promise<RotatedDeviceTokenOutcome | null> {
  return runDeviceMutation(state, async (client) => {
    const { gatewayUrl, ...requestParams } = params;
    const res = await client.request<{
      token?: string;
      role?: string;
      deviceId?: string;
      scopes?: Array<string>;
      tokenDelivery?: string;
    }>("device.token.rotate", requestParams);
    const outcome = classifyRotationOutcome(res, requestParams);
    if (outcome.delivery === "in-band") {
      const identity = await loadOrCreateDeviceIdentity();
      // RPC success retires the old bearer and may immediately reconnect the page.
      // Commit the exact captured credential scope before fencing render projections.
      if (res.deviceId === identity.deviceId || requestParams.deviceId === identity.deviceId) {
        storeDeviceAuthToken({
          deviceId: identity.deviceId,
          gatewayUrl,
          role: requestParams.role,
          token: outcome.token,
          scopes: res.scopes ?? requestParams.scopes ?? [],
        });
      }
    }
    return outcome;
  });
}

export async function revokeDeviceToken(
  state: InventoryState,
  params: { deviceId: string; gatewayUrl: string; role: string },
) {
  await runDeviceMutation(state, async (client) => {
    const { gatewayUrl, ...requestParams } = params;
    await client.request("device.token.revoke", requestParams);
    const identity = await loadOrCreateDeviceIdentity();
    // Clearing the successfully revoked credential belongs to this captured scope,
    // not to the page generation invalidated by the resulting reconnect.
    if (requestParams.deviceId === identity.deviceId) {
      clearDeviceAuthToken({
        deviceId: identity.deviceId,
        gatewayUrl,
        role: requestParams.role,
      });
    }
  });
}

function resolveExecApprovalsRpc(
  target: ExecApprovalsTarget | null | undefined,
  write?: { file: ExecApprovalsFile; baseHash: string },
): { method: string; params: Record<string, unknown> } | null {
  const operation = write ? "set" : "get";
  const params = write ?? {};
  if (!target || target.kind === "gateway") {
    return { method: `exec.approvals.${operation}`, params };
  }
  const nodeId = target.nodeId.trim();
  return nodeId
    ? { method: `exec.approvals.node.${operation}`, params: { ...params, nodeId } }
    : null;
}

export async function loadExecApprovals(
  state: ExecApprovalsState,
  target?: ExecApprovalsTarget | null,
) {
  const client = state.client;
  if (!client || !state.connected || state.execApprovalsLoading) {
    return;
  }
  state.execApprovalsLoading = true;
  state.execApprovalsError = null;
  const generation = state.requestGeneration;
  try {
    const rpc = resolveExecApprovalsRpc(target);
    if (!rpc) {
      state.execApprovalsError = "Select a device before loading exec approvals.";
      return;
    }
    const res = await client.request<ExecApprovalsSnapshot>(rpc.method, rpc.params);
    if (isCurrentNodesRequest(state, client, generation)) {
      // A fresh read can inform the display without rebasing an open host draft.
      state.gatewayHostDefaults =
        target?.kind !== "node" && !isNativeExecApprovalsSnapshot(res)
          ? (res.resolvedDefaults ?? null)
          : null;
      applyExecApprovalsSnapshot(state, res);
    }
  } catch (err) {
    if (isCurrentNodesRequest(state, client, generation)) {
      state.gatewayHostDefaults = null;
      state.execApprovalsError = formatUiError(err);
    }
  } finally {
    if (isCurrentNodesRequest(state, client, generation)) {
      state.execApprovalsLoading = false;
    }
  }
}

function applyExecApprovalsSnapshot(state: ExecApprovalsState, snapshot: ExecApprovalsSnapshot) {
  // A refresh must not rebase an authored security policy onto another writer's hash.
  if (state.execApprovalsDirty) {
    return;
  }
  state.execApprovalsSnapshot = snapshot;
  if (isNativeExecApprovalsSnapshot(snapshot)) {
    state.execApprovalsForm = null;
    state.execApprovalsDirty = false;
    return;
  }
  // Edits copy their path, so the saved receipt can stay shared until the first edit.
  state.execApprovalsForm = snapshot.file;
}

export function isNativeExecApprovalsSnapshot(
  snapshot: ExecApprovalsSnapshot | null | undefined,
): snapshot is NativeExecApprovalsSnapshot {
  return Boolean(snapshot && "enabled" in snapshot);
}

export async function saveExecApprovals(
  state: ExecApprovalsState,
  target?: ExecApprovalsTarget | null,
) {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  state.execApprovalsSaving = true;
  state.execApprovalsSavedNotice = false;
  state.execApprovalsError = null;
  const generation = state.requestGeneration;
  try {
    if (isNativeExecApprovalsSnapshot(state.execApprovalsSnapshot)) {
      state.execApprovalsError =
        "Device approvals are read-only here. Use the companion app or approvals set --node.";
      return;
    }
    const baseHash = state.execApprovalsSnapshot?.hash;
    if (!baseHash) {
      state.execApprovalsError = "Exec approvals hash missing; reload and retry.";
      return;
    }
    const file = state.execApprovalsForm ?? state.execApprovalsSnapshot?.file ?? {};
    const rpc = resolveExecApprovalsRpc(target, { file, baseHash });
    if (!rpc) {
      state.execApprovalsError = "Select a device before saving exec approvals.";
      return;
    }
    await client.request(rpc.method, rpc.params);
    if (!isCurrentNodesRequest(state, client, generation)) {
      return;
    }
    // Set together, so the row holding the Save a person just pressed stays mounted.
    state.execApprovalsDirty = false;
    state.execApprovalsSavedNotice = true;
    state.gatewayHostDefaults = null;
    await loadExecApprovals(state, target);
  } catch (err) {
    if (isCurrentNodesRequest(state, client, generation)) {
      state.gatewayHostDefaults = null;
      state.execApprovalsError = formatUiError(err);
    }
  } finally {
    if (isCurrentNodesRequest(state, client, generation)) {
      state.execApprovalsSaving = false;
    }
  }
}

function mutateExecApprovalsForm(
  state: ExecApprovalsState,
  path: Array<string | number>,
  value: unknown,
  mode: "copy-set" | "copy-remove",
) {
  if (isNativeExecApprovalsSnapshot(state.execApprovalsSnapshot)) {
    state.execApprovalsError =
      "Device approvals are read-only here. Use the companion app or approvals set --node.";
    return;
  }
  const original = state.execApprovalsSnapshot?.file ?? {};
  const base = state.execApprovalsForm ?? original;
  const next = copyWithPathPatch(base, path, value, mode);
  state.execApprovalsForm = (next.ok ? asOptionalRecord(next.value) : undefined) ?? base;
  state.execApprovalsDirty =
    stableStringify(pruneEmptyConfigForm(state.execApprovalsForm, original)) !==
    stableStringify(original);
  state.execApprovalsSavedNotice = false;
}

export function updateExecApprovalsFormValue(
  state: ExecApprovalsState,
  path: Array<string | number>,
  value: unknown,
) {
  mutateExecApprovalsForm(state, path, value, "copy-set");
}

export function removeExecApprovalsFormValue(
  state: ExecApprovalsState,
  path: Array<string | number>,
) {
  mutateExecApprovalsForm(state, path, undefined, "copy-remove");
}
