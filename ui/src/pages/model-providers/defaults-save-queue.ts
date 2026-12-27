import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { asNullableRecord as asConfigRecord } from "@openclaw/normalization-core/record-coerce";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { attachConfigPatchLifecycle } from "../../lib/config/config-gateway-operations.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import {
  applyDefaultsPatches,
  buildModelProviderDefaultsMutation,
  modelProviderConfigBusy,
  modelProviderConfigMutationBlockedReason,
  modelProviderErrorMessage,
  readModelBehaviorConfig,
  type DefaultsEdit,
  type ModelDefaultsSaveField,
  type ModelProviderRowMessage,
} from "./config-mutation.ts";
import { readModelProviderConfig, type DefaultsDraft } from "./data.ts";

export type ModelDefaultsQueueSnapshot = {
  saving: boolean;
  savingField: ModelDefaultsSaveField | null;
  message: ModelProviderRowMessage | null;
  hasActiveOrPending: boolean;
};

export type ModelDefaultsSaveQueue = {
  stage: (edit: DefaultsEdit, field?: ModelDefaultsSaveField) => void;
  clearMessage: () => void;
  getDraft: (confirmedDefaults: DefaultsDraft) => DefaultsDraft | null;
  snapshot: () => ModelDefaultsQueueSnapshot;
  subscribe: (listener: () => void) => () => void;
};

const queues = new WeakMap<RuntimeConfigCapability, ModelDefaultsSaveQueue>();

function gatewayIdentityKey(context: ApplicationContext): string | null {
  const client = context.gateway.snapshot.client;
  if (!client) {
    return null;
  }
  const url = client.gatewayUrl ?? "";
  return url ? gatewayCredentialScope(url) : "local-client";
}

function readConfirmedDefaultsFromContext(context: ApplicationContext): DefaultsDraft | null {
  const configObject = currentConfigObject(context.runtimeConfig.state);
  if (!configObject) {
    return null;
  }
  const { defaults } = readModelProviderConfig(configObject);
  const behavior = readModelBehaviorConfig(
    asConfigRecord(asConfigRecord(configObject.agents)?.defaults),
  );
  return { ...defaults, ...behavior };
}

function canStartDefaultsSave(context: ApplicationContext): boolean {
  return (
    modelProviderConfigMutationBlockedReason(context) === null &&
    !modelProviderConfigBusy(context) &&
    context.runtimeConfig.state.configRecoveryError === null
  );
}

export function getModelDefaultsSaveQueue(context: ApplicationContext): ModelDefaultsSaveQueue {
  const existing = queues.get(context.runtimeConfig);
  if (existing) {
    return existing;
  }
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  let ownerGatewayKey: string | null = gatewayIdentityKey(context);
  let loopActive = false;
  let saving = false;
  let savingField: ModelDefaultsSaveField | null = null;
  let pendingField: ModelDefaultsSaveField = "defaults";
  let inFlightEdits: DefaultsEdit[] = [];
  let inFlightDraft: DefaultsDraft | null = null;
  let pendingEdits: DefaultsEdit[] = [];
  let autoResumeOnReconnect = false;
  let message: ModelProviderRowMessage | null = null;
  let settledSavedBase: DefaultsDraft | null = null;
  let settledSavedPayload: string | null = null;
  let settledSavedSnapshotHash: string | null = null;
  let hadRecoveryError = context.runtimeConfig.state.configRecoveryError !== null;
  let observedSaveReceipts = context.runtimeConfig.state.configSaveReceipts;

  const clearSettledBase = () => {
    settledSavedBase = null;
    settledSavedPayload = null;
    settledSavedSnapshotHash = null;
  };

  const resetAll = () => {
    inFlightEdits = [];
    inFlightDraft = null;
    pendingEdits = [];
    autoResumeOnReconnect = false;
    saving = false;
    savingField = null;
    message = null;
    clearSettledBase();
  };

  const syncGatewayIdentity = () => {
    const nextKey = gatewayIdentityKey(context);
    if (nextKey && ownerGatewayKey && nextKey !== ownerGatewayKey) {
      resetAll();
      ownerGatewayKey = nextKey;
      notify();
      return false;
    }
    if (nextKey) {
      ownerGatewayKey = nextKey;
    }
    return true;
  };

  const maybeResume = () => {
    if (!syncGatewayIdentity()) {
      return;
    }
    if (
      autoResumeOnReconnect &&
      !loopActive &&
      pendingEdits.length > 0 &&
      canStartDefaultsSave(context)
    ) {
      void drain();
    }
  };

  context.gateway.subscribe(() => {
    maybeResume();
  });
  context.runtimeConfig.subscribe(() => {
    const runtimeState = context.runtimeConfig.state;
    const currentRecoveryError = runtimeState.configRecoveryError !== null;
    if (hadRecoveryError && !currentRecoveryError) {
      // Operator cleared recovery via Discard changes (#146856): discard queued edits too.
      hadRecoveryError = false;
      resetAll();
      notify();
      return;
    }
    hadRecoveryError = currentRecoveryError;

    const receiptsChanged = runtimeState.configSaveReceipts !== observedSaveReceipts;
    observedSaveReceipts = runtimeState.configSaveReceipts;
    if (
      message !== null &&
      !saving &&
      (receiptsChanged ||
        (runtimeState.configAutoSaveStatus === "saved" && runtimeState.lastError === null))
    ) {
      message = null;
      notify();
    }

    if (
      settledSavedSnapshotHash !== null &&
      runtimeState.configSnapshot?.hash !== settledSavedSnapshotHash
    ) {
      clearSettledBase();
    }
    maybeResume();
  });

  async function drain(): Promise<void> {
    if (loopActive) {
      return;
    }
    loopActive = true;
    let stoppedForRetry = false;
    try {
      while (pendingEdits.length > 0) {
        if (!syncGatewayIdentity() || !canStartDefaultsSave(context)) {
          stoppedForRetry = true;
          break;
        }
        const confirmed = readConfirmedDefaultsFromContext(context);
        if (!confirmed) {
          stoppedForRetry = true;
          clearSettledBase();
          break;
        }
        const currentSnapshotHash = context.runtimeConfig.state.configSnapshot?.hash ?? null;
        if (settledSavedSnapshotHash !== currentSnapshotHash) {
          clearSettledBase();
        }
        const batchEdits = pendingEdits.splice(0);
        const base = settledSavedBase ?? confirmed;
        const defaults = applyDefaultsPatches(base, batchEdits);
        const mutation = buildModelProviderDefaultsMutation(defaults);
        const payload = JSON.stringify(mutation);
        if (settledSavedPayload !== null && payload === settledSavedPayload) {
          if (pendingEdits.length === 0) {
            clearSettledBase();
            notify();
          }
          continue;
        }

        const startGatewayKey = gatewayIdentityKey(context);
        const startClient = context.gateway.snapshot.client;
        inFlightEdits = batchEdits;
        inFlightDraft = defaults;
        saving = true;
        savingField = pendingField;
        message = null;
        notify();

        let dispatched = false;
        let thrownError: unknown = null;
        let threw = false;
        let patched = false;

        try {
          await context.runtimeConfig.ensureLoaded();
          if (
            context.gateway.snapshot.client !== startClient ||
            context.gateway.snapshot.phase !== "connected" ||
            context.runtimeConfig.state.configRecoveryError !== null
          ) {
            // Definitively not dispatched to the Gateway.
            if (gatewayIdentityKey(context) === startGatewayKey) {
              pendingEdits.unshift(...batchEdits);
            }
            clearSettledBase();
            stoppedForRetry = true;
            break;
          }
          const patchOptions = attachConfigPatchLifecycle(
            {
              raw: mutation.raw,
              note: mutation.note,
              ...(mutation.replacePaths ? { replacePaths: mutation.replacePaths } : {}),
            },
            {
              onDispatched: () => {
                dispatched = true;
              },
              isSuperseded: () => pendingEdits.length > 0,
            },
          );
          patched = await context.runtimeConfig.patch(patchOptions);
        } catch (error) {
          threw = true;
          thrownError = error;
        } finally {
          inFlightEdits = [];
          inFlightDraft = null;
          saving = false;
          savingField = null;
        }

        const sameGateway = gatewayIdentityKey(context) === startGatewayKey;
        if (!sameGateway) {
          resetAll();
          notify();
          break;
        }

        const recoveryBlocked = context.runtimeConfig.state.configRecoveryError !== null;
        const disconnected = context.gateway.snapshot.phase !== "connected";
        const runtimeError = context.runtimeConfig.state.lastError;
        // A mocked runtimeConfig.patch in unit tests never invokes patchConfig's onDispatched hook,
        // so treat a resolved `true`, a thrown error, or a connected `false` with an error as dispatched.
        const wasDispatched =
          dispatched ||
          patched ||
          threw ||
          (!disconnected && !recoveryBlocked && runtimeError !== null);

        if (!wasDispatched) {
          // Definitively unsent (e.g. disconnected before dispatch or refused during recovery):
          // retain on the same Gateway and clear any stale pre-outage base so resume rebases
          // on the fresh Gateway snapshot.
          pendingEdits.unshift(...batchEdits);
          clearSettledBase();
          if (recoveryBlocked && runtimeError) {
            message = { kind: "error", text: runtimeError };
          }
          stoppedForRetry = true;
          notify();
          break;
        }

        if (recoveryBlocked) {
          // Partial publication or recovery error: surface recovery message and pause without
          // dropping any newer queued edits in `pendingEdits` until recovery or Discard changes.
          clearSettledBase();
          message = {
            kind: "error",
            text: runtimeError ?? t("modelProviders.configUnavailable"),
          };
          stoppedForRetry = true;
          notify();
          break;
        }

        if (disconnected) {
          // Write was dispatched before disconnect; do NOT re-queue `batchEdits` (reconciliation
          // owns it). Keep any newer `pendingEdits` for after reconnect on the fresh snapshot.
          clearSettledBase();
          stoppedForRetry = true;
          notify();
          break;
        }

        if (patched) {
          if (pendingEdits.length > 0) {
            const { runtimeEdits: _savedRuntimeEdits, ...savedBase } = defaults;
            settledSavedBase = savedBase;
            settledSavedPayload = payload;
            settledSavedSnapshotHash = context.runtimeConfig.state.configSnapshot?.hash ?? null;
            notify();
            continue;
          }
          clearSettledBase();
          notify();
          break;
        }

        // Write was dispatched and rejected/failed.
        clearSettledBase();
        if (pendingEdits.length > 0) {
          // Rebuild follow-up from the confirmed snapshot without flashing the superseded error.
          notify();
          continue;
        }
        message = {
          kind: "error",
          text: threw
            ? modelProviderErrorMessage(thrownError)
            : (runtimeError ?? t("modelProviders.configUnavailable")),
        };
        notify();
        break;
      }
    } finally {
      loopActive = false;
      inFlightEdits = [];
      inFlightDraft = null;
      saving = false;
      savingField = null;
      if (pendingEdits.length === 0) {
        autoResumeOnReconnect = false;
        clearSettledBase();
      }
      notify();
      if (!stoppedForRetry && pendingEdits.length > 0 && canStartDefaultsSave(context)) {
        void drain();
      }
    }
  }

  const queue: ModelDefaultsSaveQueue = {
    stage(edit, field = "defaults") {
      syncGatewayIdentity();
      if (context.gateway.snapshot.phase === "connected") {
        autoResumeOnReconnect = true;
      }
      pendingEdits.push(edit);
      pendingField = field;
      message = null;
      notify();
      void drain();
    },
    clearMessage() {
      if (message !== null) {
        message = null;
        notify();
      }
    },
    getDraft(confirmedDefaults) {
      if (!inFlightDraft && pendingEdits.length === 0 && inFlightEdits.length === 0) {
        return null;
      }
      const base = inFlightDraft ?? settledSavedBase ?? confirmedDefaults;
      return pendingEdits.length > 0 ? applyDefaultsPatches(base, pendingEdits) : base;
    },
    snapshot() {
      return {
        saving,
        savingField,
        message,
        hasActiveOrPending: saving || pendingEdits.length > 0,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  queues.set(context.runtimeConfig, queue);
  return queue;
}
