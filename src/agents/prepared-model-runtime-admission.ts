import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  currentPluginWorkPendingReplacements,
  currentPluginWorkHoldsPendingReplacement,
} from "../plugins/plugin-instance-scope.js";
import type { PluginInvocationInstance } from "../plugins/plugin-instance.types.js";
import {
  readPluginReplacementOperation,
  type PluginReplacementOperation,
} from "../plugins/plugin-replacement-operation.js";
import { PreparedModelRuntimeOwnerNotPublishedError } from "./prepared-model-runtime.errors.js";
import type { PreparedModelRuntimeOwner } from "./prepared-model-runtime.types.js";

type PreparedRuntimeSelfHold = Readonly<{
  held: readonly Readonly<{
    instance: Pick<PluginInvocationInstance, "pluginId">;
    pluginId: string;
    operation: PluginReplacementOperation;
  }>[];
}>;
const selfHolds = new WeakMap<object, PreparedRuntimeSelfHold>();

export function readPreparedRuntimeSelfHold(error: unknown) {
  for (const cause of collectNestedErrorCandidates(error)) {
    if (cause && typeof cause === "object") {
      const fact = selfHolds.get(cause);
      if (fact) {
        return { cause, ...fact };
      }
    }
  }
  return undefined;
}

export function assertPreparedModelRuntimeAdmissionCanWait(
  owner?: Pick<PreparedModelRuntimeOwner, "needsRefresh" | "snapshot" | "refreshError">,
): void {
  if (owner && ((!owner.snapshot && !owner.refreshError) || !owner.needsRefresh)) {
    return;
  }
  const heldInstances = new Set(currentPluginWorkPendingReplacements());
  if (heldInstances.size || currentPluginWorkHoldsPendingReplacement()) {
    const error = new PreparedModelRuntimeOwnerNotPublishedError(
      "This turn holds a plugin being replaced and cannot wait for its own reload. Do not resend while this turn holds the runtime; inspect the original operation after this turn ends.",
      { admissionBlocked: true },
    );
    const held: PreparedRuntimeSelfHold["held"][number][] = [];
    for (const instance of heldInstances) {
      const operation = readPluginReplacementOperation(instance);
      if (!operation) {
        throw error;
      }
      held.push({ instance, pluginId: instance.pluginId, operation });
    }
    if (held.length) {
      selfHolds.set(error, { held });
    }
    throw error;
  }
}

const rejectedReplacements = new WeakSet<Promise<unknown>>();

export function noteRejectedOwnerReplacement(pending: Promise<unknown>) {
  rejectedReplacements.add(pending);
}

export async function waitForPreparedOwner(
  pending: Promise<unknown>,
  signal?: AbortSignal,
  observe?: (pending: Promise<void>, signal?: AbortSignal) => Promise<void>,
) {
  try {
    await racePromiseWithAbortSignal(pending, signal);
  } catch (error) {
    if (observe && !signal?.aborted && rejectedReplacements.has(pending)) {
      await observe(
        pending.then(() => undefined),
        signal,
      );
    }
    throw error;
  }
}
