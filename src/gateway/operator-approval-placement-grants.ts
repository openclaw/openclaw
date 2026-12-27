import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { PluginApprovalRequestPayload } from "../infra/plugin-approvals.js";
import { readSqliteDatabaseRowTokenForPath } from "../infra/sqlite-database-admission.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import { resolveDatabasePath } from "../state/openclaw-state-db.paths.js";
import type { OnDispatchContention } from "./node-invoke.types.js";
import type {
  PlacementGrantReadInput,
  PlacementGrantRows,
} from "./operator-approval-placement-grants.read.worker.js";
import { readPlacementStandingGrant } from "./operator-approval-store.js";
import { fromRow } from "./worker-environments/placement-row-codec.js";

const PLACEMENT_GRANT_TTL_MS = 30 * 24 * 60 * 60_000;
export type PlacementStandingGrantMintSpec = NonNullable<
  PluginApprovalRequestPayload["placementGrant"]
>;
type PlacementStandingGrantRecord = PlacementStandingGrantMintSpec & {
  mintedByApprovalId: string;
  expiresAtMs: number;
};
type ConsumePlacementStandingGrantResult =
  | { outcome: "consumed"; grant: PlacementStandingGrantRecord }
  | {
      outcome:
        | "no-grant"
        | "expired"
        | "approval-missing"
        | "approval-not-allow-always"
        | "placement-missing"
        | "placement-changed"
        | "node-changed"
        | "pairing-changed";
    };
type PlacementGrantResolutionInput = Pick<
  PlacementStandingGrantMintSpec,
  | "pluginId"
  | "command"
  | "approvalScope"
  | "agentId"
  | "sessionKey"
  | "nodeId"
  | "pairingGeneration"
>;
type RetainPlacementGrantInput = PlacementStandingGrantMintSpec & {
  approvalId: string;
  nowMs: number;
  expiresAtMs: number | null;
};
export type PlacementStandingGrantRuntime = {
  /** @deprecated Released SDK compatibility; use resolveBindingAsync. */
  resolveBinding: (input: PlacementGrantResolutionInput) => PlacementStandingGrantMintSpec | null;
  /** @deprecated Released SDK compatibility; use retainAsync. */
  retain: (grant: RetainPlacementGrantInput) => boolean;
  /** @deprecated Released SDK compatibility; use validateAsync. */
  validate: (binding: PlacementStandingGrantMintSpec) => ConsumePlacementStandingGrantResult;
  consume: (binding: PlacementStandingGrantMintSpec) => ConsumePlacementStandingGrantResult;
  /** Like consume, but reports transient write contention so dispatch can revalidate first. */
  consumeOrDefer?: (
    binding: PlacementStandingGrantMintSpec,
    onContention: OnDispatchContention,
  ) => ConsumePlacementStandingGrantResult;
  resolveBindingAsync?: (
    input: PlacementGrantResolutionInput,
  ) => Promise<PlacementStandingGrantMintSpec | null>;
  resolveAsync?: (input: PlacementGrantResolutionInput) => Promise<{
    binding: PlacementStandingGrantMintSpec | null;
    approvalId?: string;
  }>;
  retainAsync?: (grant: RetainPlacementGrantInput) => Promise<boolean>;
  consumeAsync?: (
    binding: PlacementStandingGrantMintSpec,
  ) => Promise<ConsumePlacementStandingGrantResult>;
  validateAsync?: (
    binding: PlacementStandingGrantMintSpec,
  ) => Promise<ConsumePlacementStandingGrantResult>;
};

function validResolutionInput(input: PlacementGrantResolutionInput): boolean {
  return [
    input.pluginId,
    input.command,
    input.approvalScope,
    input.agentId,
    input.sessionKey,
    input.nodeId,
    input.pairingGeneration,
  ].every((value) => value.trim());
}

function resolveBinding(
  input: PlacementGrantResolutionInput,
  rows: PlacementGrantRows,
): PlacementStandingGrantMintSpec | null {
  if (rows.length !== 1) {
    return null;
  }
  const row = rows[0]!;
  fromRow(row);
  const attached = safeParseJson(row.attached_session_ids_json ?? "null");
  if (
    row.agent_id !== input.agentId ||
    row.session_key !== input.sessionKey ||
    row.state !== "active" ||
    row.execution_mode !== "remote-exec" ||
    !row.environment_id ||
    !row.active_owner_epoch ||
    !row.remote_workspace_dir ||
    row.environment_state !== "attached" ||
    row.node_device_id !== input.nodeId ||
    row.owner_epoch !== row.active_owner_epoch ||
    !Array.isArray(attached) ||
    attached.length !== 1 ||
    attached[0] !== row.session_id
  ) {
    return null;
  }
  return {
    pluginId: input.pluginId,
    command: input.command,
    approvalScope: input.approvalScope,
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    nodeId: input.nodeId,
    pairingGeneration: input.pairingGeneration,
    sessionId: row.session_id,
    environmentId: row.environment_id,
    ownerEpoch: row.active_owner_epoch,
    placementGeneration: row.transition_generation,
    cwd: row.remote_workspace_dir,
  };
}

function placementGrantKey(binding: PlacementStandingGrantMintSpec): string {
  return JSON.stringify([
    binding.pluginId,
    binding.command,
    binding.approvalScope,
    binding.agentId,
    binding.sessionId,
  ]);
}

function matchesGrantOperation(
  candidate: PlacementStandingGrantMintSpec,
  input: PlacementGrantResolutionInput,
): boolean {
  return (
    candidate.pluginId === input.pluginId &&
    candidate.command === input.command &&
    candidate.approvalScope === input.approvalScope &&
    candidate.agentId === input.agentId &&
    candidate.sessionKey === input.sessionKey
  );
}

function samePlacement(
  left: PlacementStandingGrantMintSpec,
  right: PlacementStandingGrantMintSpec,
): boolean {
  return (
    left.sessionKey === right.sessionKey &&
    left.sessionId === right.sessionId &&
    left.environmentId === right.environmentId &&
    left.ownerEpoch === right.ownerEpoch &&
    left.placementGeneration === right.placementGeneration &&
    left.cwd === right.cwd
  );
}

function prepareRetainedGrant(
  input: RetainPlacementGrantInput,
): PlacementStandingGrantRecord | null {
  const expiresAtMs = Math.min(input.expiresAtMs ?? Infinity, input.nowMs + PLACEMENT_GRANT_TTL_MS);
  if (expiresAtMs <= input.nowMs) {
    return null;
  }
  const { approvalId, nowMs: _nowMs, expiresAtMs: _expiresAtMs, ...binding } = input;
  return { ...binding, mintedByApprovalId: approvalId, expiresAtMs };
}

export function createPlacementStandingGrantRuntime(params: {
  runtimeEpoch: string;
  databaseOptions?: OpenClawStateDatabaseOptions;
}): Required<PlacementStandingGrantRuntime> {
  const grants = new Map<string, PlacementStandingGrantRecord>();
  const databasePath = resolveDatabasePath(params.databaseOptions);
  const validatedReceipts = new WeakMap<PlacementStandingGrantRecord, string>();
  const readReceipt = (grant: PlacementStandingGrantRecord) =>
    readSqliteDatabaseRowTokenForPath(databasePath, [
      ["operator_approvals", grant.mintedByApprovalId],
      ["worker_session_placements", grant.sessionId],
      ["worker_environments", grant.environmentId],
    ]);
  const readAsync = (input: PlacementGrantReadInput) =>
    readPlacementStandingGrant(input, {
      databaseOptions: params.databaseOptions,
    });
  const checkLocal = (
    binding: PlacementStandingGrantMintSpec,
  ): ConsumePlacementStandingGrantResult => {
    const key = placementGrantKey(binding);
    const grant = grants.get(key);
    if (!grant) {
      return { outcome: "no-grant" };
    }
    const outcome =
      grant.expiresAtMs <= Date.now()
        ? "expired"
        : grant.nodeId !== binding.nodeId
          ? "node-changed"
          : grant.pairingGeneration !== binding.pairingGeneration
            ? "pairing-changed"
            : undefined;
    if (outcome) {
      grants.delete(key);
      return { outcome };
    }
    return { outcome: "consumed", grant };
  };
  const checkRows = (
    binding: PlacementStandingGrantMintSpec,
    grant: PlacementStandingGrantRecord,
    rows: PlacementGrantRows,
    invalidate = true,
  ): ConsumePlacementStandingGrantResult => {
    const current = resolveBinding(binding, rows);
    const row = rows[0];
    const outcome =
      !current || !samePlacement(current, binding) || !samePlacement(grant, binding)
        ? row
          ? "placement-changed"
          : "placement-missing"
        : !row?.approval_id
          ? "approval-missing"
          : row.runtime_epoch !== params.runtimeEpoch ||
              row.approval_status !== "allowed" ||
              row.decision !== "allow-always"
            ? "approval-not-allow-always"
            : undefined;
    if (outcome) {
      if (invalidate) {
        grants.delete(placementGrantKey(binding));
      }
      return { outcome };
    }
    return { outcome: "consumed", grant };
  };
  const consumeOrDefer = (
    binding: PlacementStandingGrantMintSpec,
    onContention?: OnDispatchContention,
  ): ConsumePlacementStandingGrantResult => {
    const result = checkLocal(binding);
    if (result.outcome !== "consumed") {
      return result;
    }
    if (!samePlacement(result.grant, binding)) {
      return { outcome: "placement-changed" };
    }
    const receipt = validatedReceipts.get(result.grant);
    const current = receipt && readReceipt(result.grant);
    if (receipt && typeof current === "object" && onContention) {
      const captured = { ...binding };
      onContention(async () => {
        try {
          const validated = await validateAsync(captured, result.grant, receipt);
          return validated.outcome === "consumed";
        } catch {
          return false;
        }
      });
    }
    return receipt && receipt === current ? result : { outcome: "no-grant" };
  };
  const validateAsync = async (
    input: PlacementStandingGrantMintSpec,
    expectedGrant?: PlacementStandingGrantRecord,
    expectedReceipt?: string,
  ): Promise<ConsumePlacementStandingGrantResult> => {
    const binding = { ...input };
    const before = checkLocal(binding);
    if (before.outcome !== "consumed") {
      return before;
    }
    const grant = before.grant;
    if (expectedGrant && expectedGrant !== grant) {
      return { outcome: "no-grant" };
    }
    const deadline =
      performance.now() +
      resolveTimeoutMs("gateway.operator-approval-placement-grants.validate-async", 1_000);
    let requiredReceipt = expectedReceipt;
    let receipt = readReceipt(grant);
    for (;;) {
      if (typeof receipt === "object") {
        const remaining = deadline - performance.now();
        if (remaining <= 0 || !(await receipt.wait(remaining)) || performance.now() >= deadline) {
          return { outcome: "no-grant" };
        }
        receipt = readReceipt(grant);
        continue;
      }
      if (!receipt || (requiredReceipt && receipt !== requiredReceipt)) {
        return { outcome: "no-grant" };
      }
      const rows = await readAsync({ ...binding, approvalId: grant.mintedByApprovalId });
      const current = checkLocal(binding);
      if (current.outcome !== "consumed") {
        return current;
      }
      if (current.grant !== grant) {
        return { outcome: "no-grant" };
      }
      const result = checkRows(binding, grant, rows);
      if (result.outcome !== "consumed") {
        return result;
      }
      const after = readReceipt(grant);
      if (typeof after === "object") {
        requiredReceipt = receipt;
        receipt = after;
        continue;
      }
      if (after !== receipt) {
        return { outcome: "no-grant" };
      }
      validatedReceipts.set(grant, receipt);
      return result;
    }
  };
  const retain = (grant: PlacementStandingGrantRecord, rows: PlacementGrantRows): boolean => {
    if (checkRows(grant, grant, rows, false).outcome !== "consumed") {
      return false;
    }
    grants.set(placementGrantKey(grant), grant);
    return true;
  };
  return {
    resolveBinding: () => {
      throw new Error("Placement grant resolveBinding is asynchronous; use resolveBindingAsync.");
    },
    resolveBindingAsync: async (input) => {
      const captured = { ...input };
      return validResolutionInput(captured)
        ? resolveBinding(captured, await readAsync(captured))
        : null;
    },
    resolveAsync: async (value) => {
      const input = { ...value };
      if (!validResolutionInput(input)) {
        return { binding: null };
      }
      const candidates = new Map(
        [...grants.values()]
          .filter((candidate) => matchesGrantOperation(candidate, input))
          .map((grant) => [grant.sessionId, grant]),
      );
      const rows = await readAsync({
        ...input,
        approvalIdsBySessionId: Object.fromEntries(
          [...candidates].map(([sessionId, grant]) => [sessionId, grant.mintedByApprovalId]),
        ),
      });
      const binding = resolveBinding(input, rows);
      const grant = binding ? candidates.get(binding.sessionId) : undefined;
      if (!binding || !grant) {
        return { binding };
      }
      const local = checkLocal(binding);
      const valid =
        local.outcome === "consumed" &&
        local.grant === grant &&
        checkRows(binding, grant, rows).outcome === "consumed";
      return { binding, ...(valid ? { approvalId: grant.mintedByApprovalId } : {}) };
    },
    retain: () => {
      throw new Error("Placement grant retain is asynchronous; use retainAsync.");
    },
    retainAsync: async (input) => {
      const grant = prepareRetainedGrant(input);
      if (!grant) {
        return false;
      }
      try {
        return retain(grant, await readAsync({ ...grant, approvalId: grant.mintedByApprovalId }));
      } catch {
        return false;
      }
    },
    validate: () => {
      throw new Error("Placement grant validate is asynchronous; use validateAsync.");
    },
    validateAsync,
    consumeAsync: validateAsync,
    consume: (binding) => consumeOrDefer(binding),
    consumeOrDefer,
  };
}
