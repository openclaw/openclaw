import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { readConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import {
  captureOpenClawStateReadContext,
  captureOpenClawStateWorkerContext,
} from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import {
  executeOpenClawStateWorker,
  runOpenClawStateWorkerOperation,
} from "../state/openclaw-state-worker-store.js";
import { normalizeWebPushDevicePreferences } from "./push-web-preferences.js";
import { boundWebPushSubscriptionsAdmission } from "./push-web-store.cache.js";
import {
  WEB_PUSH_VAPID_STATE_KEY,
  WebPushSubscriptionBindingError,
  sameWebPushSubscriptionOwner,
  type BoundWebPushSubscription,
  type VapidKeyPair,
  type WebPushMutationGuard,
} from "./push-web-store.records.js";
import {
  readWebPushEventBindings,
  runWebPushStoreMutation,
  useWebPushStoreSnapshot,
  type WebPushSnapshotAction,
} from "./push-web-store.scope.js";
import type { WebPushWorkerOperations } from "./push-web-store.worker-contract.js";
import { peekSqliteDatabaseAdmissionForPath } from "./sqlite-database-admission.js";
import { createSqliteWorkerOperationAdmission } from "./sqlite-worker-operation-admission.js";
export type { WebPushEventBindings } from "./push-web-store.scope.js";
export {
  WebPushSubscriptionBindingError,
  hashWebPushEndpoint,
  isValidWebPushEndpoint,
  isValidWebPushKey,
  DEFAULT_WEB_PUSH_VAPID_SUBJECT,
  type WebPushSubscription,
  type BoundWebPushSubscription,
  type VapidKeyPair,
  type WebPushMutationGuard,
} from "./push-web-store.records.js";

function databaseOptions(stateDir?: string) {
  const env = cloneEnvWithPlatformSemantics(process.env);
  if (stateDir) {
    env.OPENCLAW_STATE_DIR = stateDir;
  }
  return { env };
}

function context(stateDir?: string) {
  return captureOpenClawStateWorkerContext(databaseOptions(stateDir));
}

function executeWebPushCommand<Type extends keyof WebPushWorkerOperations>(
  type: Type,
  input: WebPushWorkerOperations[Type]["input"],
  target: string | OpenClawStateWorkerContext | undefined,
) {
  const captured = target && typeof target === "object" ? target : context(target);
  return executeOpenClawStateWorker(captured, { type, input });
}

function executeWorkerWebPushMutation<
  Type extends
    | "webPush.setWebPushSubscriptionPreferences"
    | "webPush.upsertWebPushSubscription"
    | "webPush.deleteBoundWebPushSubscription",
>(
  type: Type,
  input: WebPushWorkerOperations[Type]["input"],
  captured: OpenClawStateWorkerContext,
  guard: WebPushMutationGuard | undefined,
) {
  return runOpenClawStateWorkerOperation(
    captured,
    (scope) =>
      scope.execute({
        type,
        input: { ...input, requestProfiles: guard?.profiles },
      }),
    {
      createAdmission: () => ({
        nativeLocations: [captured.admission.databasePath],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          if (request.stage !== "transaction") {
            throw new Error("Web Push mutation requires transaction admission");
          }
          captured.admission.assertCurrent();
          guard?.assertCurrent();
          if (guard) {
            const facts = request.facts;
            if (
              !isRecord(facts) ||
              (facts.profileId !== null && typeof facts.profileId !== "string") ||
              typeof facts.bindingCurrent !== "boolean"
            ) {
              throw new Error("Web Push mutation profile facts are invalid");
            }
            guard.assertProfiles({
              profileId: facts.profileId,
              bindingCurrent: facts.bindingCurrent,
            });
          }
          grant();
        }),
      }),
    },
  );
}

export function withBoundWebPushSubscriptionByEndpoint<T>(
  params: WebPushWorkerOperations["webPush.findBoundWebPushSubscriptionByEndpoint"]["input"] & {
    stateDir?: string;
  },
  prepare: (
    subscription: WebPushWorkerOperations["webPush.findBoundWebPushSubscriptionByEndpoint"]["output"],
  ) => WebPushSnapshotAction<T> | undefined | Promise<WebPushSnapshotAction<T> | undefined>,
) {
  const { stateDir, ...input } = params;
  const captured = context(stateDir);
  return useWebPushStoreSnapshot(
    captured,
    input,
    () => executeWebPushCommand("webPush.findBoundWebPushSubscriptionByEndpoint", input, captured),
    prepare,
  );
}

export function withBoundWebPushSubscriptions<T>(
  stateDir: string | undefined,
  prepare: (
    subscriptions: WebPushWorkerOperations["webPush.listBoundWebPushSubscriptions"]["output"],
    assertCurrent: () => void,
  ) => WebPushSnapshotAction<T> | undefined | Promise<WebPushSnapshotAction<T> | undefined>,
) {
  const captured = context(stateDir);
  return useWebPushStoreSnapshot(
    captured,
    undefined,
    () => executeWebPushCommand("webPush.listBoundWebPushSubscriptions", undefined, captured),
    prepare,
  );
}

export function getWebPushEventBindings(
  mayNotify: (subscription: BoundWebPushSubscription) => boolean,
) {
  return readWebPushEventBindings(
    captureOpenClawStateReadContext().admission,
    context,
    (captured) =>
      executeWebPushCommand("webPush.listBoundWebPushSubscriptions", undefined, captured),
    mayNotify,
  );
}

export function withWebPushSubscriptions<T>(
  stateDir: string | undefined,
  prepare: (
    subscriptions: WebPushWorkerOperations["webPush.listWebPushSubscriptions"]["output"],
  ) => WebPushSnapshotAction<T> | undefined,
) {
  const captured = context(stateDir);
  return useWebPushStoreSnapshot(
    captured,
    undefined,
    () => executeWebPushCommand("webPush.listWebPushSubscriptions", undefined, captured),
    prepare,
  );
}

export function setWebPushSubscriptionPreferences(
  params: WebPushWorkerOperations["webPush.setWebPushSubscriptionPreferences"]["input"] & {
    stateDir?: string;
    guard?: WebPushMutationGuard;
  },
) {
  const { stateDir, guard, ...request } = params;
  const input = { ...request, preferences: structuredClone(request.preferences) };
  const captured = context(stateDir);
  return runWebPushStoreMutation(
    captured,
    input,
    input.endpoint,
    () =>
      executeWorkerWebPushMutation(
        "webPush.setWebPushSubscriptionPreferences",
        input,
        captured,
        guard,
      ),
    (previous, changed) =>
      previous && changed
        ? { ...previous, devicePreferences: normalizeWebPushDevicePreferences(input.preferences) }
        : previous,
  );
}

export function listWebPushSubscriptions(stateDir?: string) {
  return executeWebPushCommand("webPush.listWebPushSubscriptions", undefined, stateDir);
}

export function hasBoundWebPushSubscriptions(stateDir?: string) {
  const captured = context(stateDir);
  captured.admission.assertCurrent();
  const admitted = peekSqliteDatabaseAdmissionForPath(
    captured.admission.databasePath,
    boundWebPushSubscriptionsAdmission,
  );
  return admitted === undefined
    ? executeWebPushCommand("webPush.hasBoundWebPushSubscriptions", undefined, captured)
    : Promise.resolve(admitted);
}

export function prepareWebPushApprovalDeliveries(
  params: WebPushWorkerOperations["webPush.prepareWebPushApprovalDeliveries"]["input"] & {
    stateDir?: string;
  },
) {
  if (params.subscriptions.length === 0) {
    return Promise.resolve<string[]>([]);
  }
  const { stateDir, ...input } = params;
  return executeWebPushCommand("webPush.prepareWebPushApprovalDeliveries", input, stateDir);
}

export function listWebPushApprovalDeliveryTargets(
  params: WebPushWorkerOperations["webPush.listWebPushApprovalDeliveryTargets"]["input"] & {
    stateDir?: string;
  },
) {
  const { stateDir, ...input } = params;
  return executeWebPushCommand("webPush.listWebPushApprovalDeliveryTargets", input, stateDir);
}

export function deleteWebPushApprovalDeliveryTargets(
  params: WebPushWorkerOperations["webPush.deleteWebPushApprovalDeliveryTargets"]["input"] & {
    stateDir?: string;
  },
) {
  if (params.subscriptionIds.length === 0) {
    return Promise.resolve();
  }
  const { stateDir, ...input } = params;
  return executeWebPushCommand("webPush.deleteWebPushApprovalDeliveryTargets", input, stateDir);
}

export function listTerminalWebPushApprovalDeliveryIds(
  params: WebPushWorkerOperations["webPush.listTerminalWebPushApprovalDeliveryIds"]["input"] & {
    stateDir?: string;
  },
) {
  const { stateDir, ...input } = params;
  return executeWebPushCommand("webPush.listTerminalWebPushApprovalDeliveryIds", input, stateDir);
}

export async function upsertWebPushSubscription(
  params: WebPushWorkerOperations["webPush.upsertWebPushSubscription"]["input"] & {
    stateDir?: string;
    guard?: WebPushMutationGuard;
  },
) {
  const { stateDir, guard, binding, keys, ...request } = params;
  const input = { ...request, binding: binding && { ...binding }, keys: { ...keys } };
  const captured = context(stateDir);
  const result = await runWebPushStoreMutation(
    captured,
    input,
    input.endpoint,
    () => executeWorkerWebPushMutation("webPush.upsertWebPushSubscription", input, captured, guard),
    (previous, stored, complete) => {
      const owner = input.binding;
      if (stored.bindingError !== undefined) {
        return previous;
      }
      if (!owner || !stored.subscription || (!previous && !complete)) {
        return undefined;
      }
      const sameOwner = previous !== undefined && sameWebPushSubscriptionOwner(owner, previous);
      return {
        ...stored.subscription,
        ...owner,
        devicePreferences: sameOwner
          ? previous.devicePreferences
          : normalizeWebPushDevicePreferences(undefined),
      };
    },
  );
  if (result.bindingError !== undefined) {
    throw new WebPushSubscriptionBindingError(result.bindingError);
  }
  return result.subscription;
}

export function deleteBoundWebPushSubscription(
  params: WebPushWorkerOperations["webPush.deleteBoundWebPushSubscription"]["input"] & {
    stateDir?: string;
    guard?: WebPushMutationGuard;
  },
) {
  const { stateDir, guard, ...input } = params;
  const captured = context(stateDir);
  return runWebPushStoreMutation(
    captured,
    input,
    input.endpoint,
    () =>
      executeWorkerWebPushMutation(
        "webPush.deleteBoundWebPushSubscription",
        input,
        captured,
        guard,
      ),
    (previous, deleted) => (deleted ? undefined : previous),
  );
}

export function deleteWebPushSubscriptionIfCurrent(
  params: WebPushWorkerOperations["webPush.deleteWebPushSubscriptionIfCurrent"]["input"] & {
    stateDir?: string;
  },
) {
  const { stateDir, ...input } = params;
  const captured = context(stateDir);
  return runWebPushStoreMutation(
    captured,
    input,
    input.subscription.endpoint,
    () => executeWebPushCommand("webPush.deleteWebPushSubscriptionIfCurrent", input, captured),
    (previous, deleted) => (deleted ? undefined : previous),
  );
}

export async function readPersistedVapidKeyPair(stateDir?: string) {
  return (
    (await readConfigMachineStateAsync<VapidKeyPair>(
      WEB_PUSH_VAPID_STATE_KEY,
      databaseOptions(stateDir),
    )) ?? null
  );
}

export function insertVapidKeyPairIfAbsent(
  params: WebPushWorkerOperations["webPush.insertVapidKeyPairIfAbsent"]["input"] & {
    stateDir?: string;
  },
) {
  const { stateDir, ...input } = params;
  return executeWebPushCommand("webPush.insertVapidKeyPairIfAbsent", input, stateDir);
}
