import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { reserveWorkerEnvironmentNativePublication } from "../gateway/worker-environments/store-native-publication.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import { beginUserPreferenceMutation } from "../state/user-preferences-publication.js";
import type { WorkerOperations } from "../state/worker-operation-registry.js";
import { clearDeviceAuthToken } from "./device-auth-store.js";
import type { DeviceBootstrapOperations } from "./device-bootstrap.worker-kernel.js";
import type { DevicePairingAdmissionFacts } from "./device-pairing-admission.types.js";
import { invalidatePairedCardRendererCache } from "./device-pairing-card-renderer.js";
import type { devicePairingOperations } from "./device-pairing-core.worker.js";
import { withDevicePairingLock } from "./device-pairing-lock.js";
import type { nodePairingOperations } from "./device-pairing-node.worker.js";
import { captureDevicePairingPublication } from "./device-pairing-publication.js";
import type { DevicePairingCommitReceipt } from "./device-pairing-read.types.js";
import { listDevicePairingStoreRecordsReadOnly } from "./device-pairing-store-readonly.js";
import type { PairedDevice } from "./device-pairing.types.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationAdmission,
} from "./sqlite-worker-operation-admission.js";

type DevicePairingWorkerOperations = WorkerOperations<typeof devicePairingOperations> &
  WorkerOperations<typeof nodePairingOperations> &
  DeviceBootstrapOperations;

const pairingLog = createSubsystemLogger("gateway/device-pairing");

export const DevicePairingAuthorityRefusedError = resolveGlobalSingleton(
  Symbol.for("openclaw.devicePairingAuthorityRefusedError"),
  () =>
    class extends Error {
      constructor(message = "Device pairing ended. Reconnect to retry.") {
        super(message);
      }
    },
);

const setupChanges = resolveGlobalSingleton(
  Symbol.for("openclaw.devicePairSetupChanges"),
  () => new Set<(databasePath: string) => void>(),
);

export const onDevicePairSetupChange = (listener: (databasePath: string) => void) =>
  registerListener(setupChanges, listener);

type DevicePairingPreferenceChangeEvent = {
  databaseKey: string;
  changes: NonNullable<DevicePairingCommitReceipt["preferenceChanges"]>;
  removedDeviceIds: ReadonlySet<string>;
};

const preferenceChanges = resolveGlobalSingleton(
  Symbol.for("openclaw.devicePairPreferenceChanges"),
  () => new Set<(event: DevicePairingPreferenceChangeEvent) => void>(),
);

export const onDevicePairingPreferenceChanges = (
  listener: (event: DevicePairingPreferenceChangeEvent) => void,
) => registerListener(preferenceChanges, listener);

function admissionFacts(value: unknown): DevicePairingAdmissionFacts[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => isRecord(entry) && typeof entry.kind === "string")
  ) {
    throw new Error("Invalid pairing admission facts");
  }
  for (const entry of value) {
    if (
      (entry.kind === "bootstrap.cloudWorkerSetup" &&
        (typeof entry.environmentId !== "string" ||
          typeof entry.setupId !== "string" ||
          typeof entry.credentialDigest !== "string" ||
          typeof entry.provisionOperationId !== "string" ||
          typeof entry.ownerEpoch !== "number")) ||
      ((entry.kind === "bootstrap.consume" ||
        entry.kind === "bootstrap.token" ||
        entry.kind === "browser-pair.decision") &&
        typeof entry.expiresAtMs !== "number")
    ) {
      throw new Error("Invalid pairing admission facts");
    }
  }
  // SAFETY: This private broker port only accepts the admitted backend's typed pairing facts.
  return value as DevicePairingAdmissionFacts[];
}

function commitReceipt(value: unknown): DevicePairingCommitReceipt {
  if (!isRecord(value) || value.kind !== "devicePairing") {
    throw new Error("Invalid pairing commit receipt");
  }
  // SAFETY: The private mutation worker builds this typed receipt after native COMMIT.
  return value as DevicePairingCommitReceipt;
}

export function executeDevicePairingMutation<Key extends keyof DevicePairingWorkerOperations>(
  command: { type: Key; input: DevicePairingWorkerOperations[Key]["input"] },
  options: {
    baseDir?: string;
    context?: OpenClawStateWorkerContext;
    assertCurrent?: () => void;
    admit?: (facts: DevicePairingAdmissionFacts) => void;
    onTokensReplaced?: (deviceId: string, roles: readonly string[]) => void;
    onTokensRetired?: (tokens: NonNullable<DevicePairingCommitReceipt["retiredTokens"]>) => void;
    onNodeApproved?: (approval: NonNullable<DevicePairingCommitReceipt["nodeApproval"]>) => void;
    onAuthorityRefused?: () => DevicePairingWorkerOperations[Key]["output"];
  } = {},
): Promise<DevicePairingWorkerOperations[Key]["output"]> {
  const context =
    options.context ??
    captureOpenClawStateWorkerContext(
      options.baseDir ? { env: { ...process.env, OPENCLAW_STATE_DIR: options.baseDir } } : {},
    );
  const captured = structuredClone(command);
  const credentialEnvironment = { ...process.env, ...context.environment };
  const operation = withDevicePairingLock(async () => {
    context.admission.assertCurrent();
    options.assertCurrent?.();
    const publication =
      captured.type === "devicePairing.registerJoinCode" ||
      captured.type === "devicePairing.redeemJoinCode" ||
      captured.type === "devicePairing.startBrowserRequest" ||
      captured.type === "devicePairing.collectBrowserRequest" ||
      captured.type === "devicePairing.cancelBrowserRequest" ||
      captured.type === "devicePairing.inspectBrowserRequest" ||
      captured.type === "bootstrap.prune"
        ? undefined
        : captureDevicePairingPublication(context.admission);
    const mutation = publication?.beginMutation();
    let admission: SqliteWorkerOperationAdmission | undefined;
    let nativeStopped: Promise<void> | undefined;
    let published = false;
    let cacheCleanup: Promise<boolean> | undefined;
    let publishEnvironment: ReturnType<typeof reserveWorkerEnvironmentNativePublication>;
    let preferenceEvent: DevicePairingPreferenceChangeEvent | undefined;
    const install = () => {
      if (!mutation) {
        return;
      }
      const committed = admission?.committed;
      if (committed && !published) {
        const receipt = commitReceipt(committed.facts);
        if (receipt.preferenceChanges?.length) {
          preferenceEvent = {
            databaseKey: context.admission.identity.key,
            changes: receipt.preferenceChanges,
            removedDeviceIds: new Set(
              receipt.changed
                .filter(({ device }) => device === null)
                .map(({ deviceId }) => deviceId),
            ),
          };
        }
        if (receipt.retiredNodeToken) {
          cacheCleanup = clearDeviceAuthToken({
            ...receipt.retiredNodeToken,
            role: "node",
            env: credentialEnvironment,
          }).catch((error: unknown) => {
            pairingLog.warn(`Local retired node token cleanup failed: ${String(error)}`);
            return false;
          });
        }
        const environment = receipt.workerEnvironment;
        let environmentPublished = false;
        if (environment && publishEnvironment) {
          context.admission.assertCurrent();
          environmentPublished = publishEnvironment(environment.environmentId, {
            nodeDeviceId: environment.nodeDeviceId,
            updatedAtMs: environment.updatedAtMs,
          });
        }
        published = true;
        mutation.publish(receipt);
        if (receipt.retiredTokens?.length) {
          options.onTokensRetired?.(receipt.retiredTokens);
        }
        if (receipt.nodeApproval) {
          options.onNodeApproved?.(receipt.nodeApproval);
        }
        invalidatePairedCardRendererCache();
        if (environmentPublished) {
          sessionChanges.emit({ all: true, scope: "worker-environments" });
        }
        if (receipt.tokensReplaced) {
          options.onTokensReplaced?.(receipt.tokensReplaced.deviceId, receipt.tokensReplaced.roles);
        }
      }
    };
    const removeService = publication?.servicePending(install);
    let finishPreferenceMutation: (() => void) | undefined;
    try {
      finishPreferenceMutation =
        captured.type === "devicePairing.remove" ||
        captured.type === "devicePairing.removeRole" ||
        captured.type === "devicePairing.pruneSilent" ||
        captured.type === "devicePairing.removeOpenClawIdNodes"
          ? beginUserPreferenceMutation(context.admission, { profileId: "", keys: [] })
          : undefined;
      const result = await runOpenClawStateWorkerOperation(
        context,
        async (scope) => {
          try {
            return await scope.execute(captured);
          } finally {
            install();
          }
        },
        {
          assertCurrent: options.assertCurrent,
          createAdmission: (retained) => {
            nativeStopped = retained.nativeStopped;
            let committed = false;
            admission = createSqliteWorkerOperationAdmission((request, grant) => {
              if (committed || (request.stage !== "transaction" && request.stage !== "commit")) {
                throw new Error("Pairing admission requested out of order");
              }
              context.admission.assertCurrent();
              options.assertCurrent?.();
              for (const fact of admissionFacts(request.facts)) {
                options.admit?.(fact);
              }
              if (request.stage === "commit" && captured.type === "bootstrap.consume") {
                publishEnvironment = reserveWorkerEnvironmentNativePublication(
                  context.admission.identity,
                );
              }
              if (!grant()) {
                throw new DevicePairingAuthorityRefusedError();
              }
              committed = request.stage === "commit";
            });
            return { admission, nativeLocations: [context.admission.databasePath] };
          },
        },
      );
      await cacheCleanup;
      return result;
    } finally {
      try {
        install();
      } finally {
        finishPreferenceMutation?.();
        mutation?.finish(!admission || admission.settlement?.kind === "completed", nativeStopped);
        removeService?.();
        if (preferenceEvent) {
          notifyListeners(preferenceChanges, preferenceEvent);
        }
        if (
          captured.type === "bootstrap.consume" ||
          captured.type === "bootstrap.confirm" ||
          captured.type === "bootstrap.ensure" ||
          captured.type === "bootstrap.readCompletion"
        ) {
          notifyListeners(setupChanges, context.admission.databasePath);
        }
      }
    }
  }, captured.type);
  const onAuthorityRefused = options.onAuthorityRefused;
  return onAuthorityRefused
    ? operation.catch((error: unknown) => {
        if (error instanceof DevicePairingAuthorityRefusedError) {
          return onAuthorityRefused();
        }
        throw error;
      })
    : operation;
}

export async function withCurrentDevicePairingSnapshot<T>(
  baseDir: string | undefined,
  prepare: (paired: readonly PairedDevice[]) => { start: () => T | Promise<T> } | undefined,
  preparePublication?: () => Promise<void>,
  withPublication?: <Result>(start: () => Result) => Promise<Result>,
): Promise<T | undefined> {
  const begun = await withDevicePairingLock(async () => {
    const { paired } = await listDevicePairingStoreRecordsReadOnly(baseDir, true);
    if (preparePublication) {
      await preparePublication();
    }
    const start = () => ({ value: prepare(paired)?.start() });
    return withPublication ? await withPublication(start) : start();
  }, "devicePairing.list");
  return begun.value;
}
