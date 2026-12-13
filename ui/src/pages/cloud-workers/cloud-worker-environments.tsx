import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  createStore,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  Show,
  onSettled,
} from "solid-js";
import type {
  EnvironmentSummary,
  EnvironmentsListResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { GatewayRequestError, resolveGatewayErrorDetailCode } from "../../api/gateway.ts";
import { showConfirmDialog, type ConfirmDialogOptions } from "../../components/confirm-dialog.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsDisclosure } from "../../components/solid/settings-disclosure.tsx";
import {
  DocsLink,
  SettingsEmpty,
  SettingsPage,
  SettingsSection,
  SettingsRow,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { i18n } from "../../i18n/index.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { resolveEditableSnapshotConfig } from "../../lib/config/config-state-model.ts";
import { formatUiError, UserFacingError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { showToast } from "../../lib/toast.ts";
import { CloudEnvironmentsAdminRequired } from "./cloud-worker-admin-required.tsx";
import {
  cloudEnvironments,
  isUnassignedPreparation,
  showPreparationRow,
  type SnapshotImage,
  type SnapshotPinPreview,
  type SnapshotPinTarget,
  type SnapshotsResult,
} from "./cloud-worker-environment-model.ts";
import { CloudWorkerMachinePool } from "./cloud-worker-machine-pool.tsx";
import { readCloudWorkerRepositories } from "./cloud-worker-repositories-config.ts";
import { CloudWorkerRepositoryList } from "./cloud-worker-repository-list.tsx";
import { CloudWorkerSnapshotPolicy } from "./cloud-worker-snapshot-policy.tsx";
import "./cloud-worker-environments.css";
import {
  CloudWorkerBuildRow,
  CloudWorkerEnvironmentSheet,
  CloudWorkerSnapshotRow,
} from "./cloud-worker-snapshot-rows.tsx";

registerEnglishCatalog(registerSettingsEnglish);

type MutationKind = "preparing" | "mutating" | "recovering" | "destroying";
type MutationSlot = "preparing" | "image" | "destroying";
type PinReceipt = SnapshotPinTarget & { pinned: SnapshotImage["pinned"] };
type InventoryRead = { images?: { pinReceipt?: PinReceipt } };
const preparationErrors = new Map([
  ["capacity", "capacity"],
  ["invalid_project", "invalidProject"],
  ["invalid_profile", "invalidProfile"],
  ["profile_not_found", "invalidProfile"],
]);

function isUnreadableEnvironment(environment: EnvironmentSummary) {
  return environment.type === "worker" && environment.status === "error" && !environment.worker;
}

function applyPinReceipt(result: SnapshotsResult | null, receipt: PinReceipt) {
  const image = result?.images.find((candidate) => candidate.profileKey === receipt.profileKey);
  const checkpoint = receipt.previous ? image?.previous : image;
  if (checkpoint?.checkpointId === receipt.checkpointId) {
    checkpoint.pinned = receipt.pinned;
  }
}

export function CloudWorkerEnvironments(props: { machines: () => JSX.Element }) {
  const context = useApplication();
  const runtime = projectRuntimeConfig(context.runtimeConfig);
  const [selected, setSelected] = createSignal<string | null>(null, { ownedWrite: true });
  const [view, setView] = createStore<{
    result: SnapshotsResult | null;
    inventory: EnvironmentsListResult | null;
    initialInventorySettled: boolean;
  }>({
    result: null,
    inventory: null,
    initialInventorySettled: false,
  });
  const [loadRequest, setLoadRequest] = createSignal<{ promise: Promise<void> }>();
  const readPending = createMemo<boolean>(() => loadRequest()?.promise.then(() => false) ?? false, {
    loadingValue: true,
  });
  // Keep accepted inventory visible while optional image details are still loading.
  const loading = () => isPending(readPending) || latest(readPending);
  const [notice, setNotice] = createSignal<string | null>(null);
  const operations: Partial<Record<MutationSlot, GatewayConnectionScope>> = {};
  let presentationLifetime = Promise.withResolvers<void>();
  const [feedback, setFeedback] = createSignal<Promise<void> | null>(null);
  const completion = createMemo(() => feedback()?.then(() => null) ?? null);

  function showFeedback(promise: Promise<void>) {
    void setFeedback(() => promise);
    // The error boundary may retire before its admitted work settles.
    void promise.catch(() => {});
  }

  const dismissed = new Set<string>();

  let refreshAgain = false;
  let activeLoad: InventoryRead | undefined;

  const polling = createTimeout(() => void load(), 10_000);
  let previousInputs: readonly [string | null | undefined, boolean] | undefined;

  let activeConfirmation: AbortController | null = null;

  function clearPresentation() {
    setSelected(null);
    dismissed.clear();
    setView((draft) => {
      draft.inventory = null;
      draft.result = null;
    });
  }

  function invalidateRequests() {
    presentationLifetime.resolve();
    presentationLifetime = Promise.withResolvers<void>();
    refreshAgain = false;
    activeLoad = undefined;
    delete operations.preparing;
    delete operations.image;
    delete operations.destroying;
    setFeedback(null);
    polling.cancel();
    setLoadRequest(undefined);
    setNotice(null);
    activeConfirmation?.abort();
  }

  const gateway = useGatewayPage({
    getGateway: () => context.gateway,
    onIdentityChange: clearPresentation,
    onSnapshot: ({ snapshot }) => {
      if (
        snapshot.phase === "connected" &&
        !canCallGatewayMethod(snapshot, "environments.list", "operator.admin")
      ) {
        gateway.invalidate();
        invalidateRequests();
        clearPresentation();
      }
      syncInventoryInputs();
    },
    invalidateRequests,
    ensureInitialData: () => queueMicrotask(() => void load()),
    onPageActivation: () => void load(),
  });
  const connectionEpoch = createMemo(() => gateway.epoch);
  const presentation = createMemo(() => {
    const epoch = connectionEpoch();
    const [preparing, setPreparing] = createOptimistic(false);
    const [image, setImage] = createOptimistic(false);
    const [destroying, setDestroying] = createOptimistic(false);
    const [pin, setPin] = createOptimistic<SnapshotPinPreview | undefined>(undefined);
    return {
      epoch,
      preparing: { read: preparing, write: setPreparing },
      image: { read: image, write: setImage },
      destroying: { read: destroying, write: setDestroying },
      pin: { read: pin, write: setPin },
    };
  });
  const presentMutation = action(function* (
    current: ReturnType<typeof presentation>,
    slot: MutationSlot,
    settled: Promise<void>,
    retired: Promise<void>,
    pin?: SnapshotPinPreview,
  ) {
    if (current.epoch === gateway.readEpoch()) {
      current[slot].write(true);
      if (pin) {
        current.pin.write(pin);
      }
    }
    yield Promise.race([settled, retired]);
  });
  function syncInventoryInputs() {
    const current = [
      context.runtimeConfig.state.configSnapshot?.appliedConfigHash,
      canCallGatewayMethod(context.gateway.snapshot, "crabbox.images.list", "operator.admin"),
    ] as const;
    const changed = previousInputs?.some((value, index) => value !== current[index]);
    previousInputs = current;
    if (changed) {
      queueMicrotask(() => void load());
    }
  }
  onSettled(() => {
    // Config and permission receipts invalidate the inventory at their synchronous owners.
    const stop = runtime.subscribe(syncInventoryInputs);
    syncInventoryInputs();
    return () => {
      stop();
      activeConfirmation?.abort();
    };
  });

  const canCall = (method: string) =>
    canCallGatewayMethod(gateway.snapshot, method, "operator.admin");

  const canCallNow = (method: string) =>
    canCallGatewayMethod(context.gateway.snapshot, method, "operator.admin");

  async function confirm(options: ConfirmDialogOptions) {
    const confirmation = new AbortController();
    activeConfirmation = confirmation;
    const confirmed = await showConfirmDialog({ ...options, signal: confirmation.signal });
    if (activeConfirmation === confirmation) {
      activeConfirmation = null;
    }
    return confirmed;
  }

  function load() {
    const scope = gateway.capture();
    if (activeLoad) {
      refreshAgain = true;
      return undefined;
    }
    if (!scope || !canCallNow("environments.list") || document.visibilityState === "hidden") {
      return undefined;
    }
    const request: InventoryRead = {};
    activeLoad = request;
    const promise = (async () => {
      try {
        const inventory = await scope.client.request<EnvironmentsListResult>("environments.list", {
          includePreparedDetails: true,
        });
        if (!gateway.isCurrent(scope)) {
          return;
        }
        setView((draft) => {
          draft.initialInventorySettled = true;
          draft.inventory = {
            ...inventory,
            environments: inventory.environments.filter(
              (environment) =>
                isUnreadableEnvironment(environment) || !dismissed.has(environment.id),
            ),
          };
        });
        if (
          inventory.environments.some(
            (environment) =>
              isUnassignedPreparation(environment) &&
              ["failed", "orphaned"].includes(environment.worker?.state ?? "") &&
              !dismissed.has(environment.id),
          )
        ) {
          setNotice(null);
        }
        // Capture settles before worker readiness; read images after that readiness snapshot.
        let result: SnapshotsResult | null = null;
        if (canCallNow("crabbox.images.list")) {
          request.images = {};
          result = await scope.client.request<SnapshotsResult>("crabbox.images.list", {});
        }
        if (gateway.isCurrent(scope)) {
          if (result && request.images?.pinReceipt) {
            applyPinReceipt(result, request.images.pinReceipt);
          }
          setView((draft) => {
            draft.result = result;
          });
          if (result?.images.some((image) => image.recipePreparation?.failure)) {
            setNotice(null);
          }
        }
      } catch (error) {
        if (gateway.isCurrent(scope)) {
          setView((draft) => {
            draft.initialInventorySettled = true;
          });
          throw error;
        }
      } finally {
        if (gateway.isCurrent(scope) && activeLoad === request) {
          activeLoad = undefined;
          polling.cancel();
          // This native microtask samples settled state once for polling, without subscribing.
          queueMicrotask(() => {
            if (!gateway.isCurrent(scope)) {
              return;
            }
            if (refreshAgain) {
              refreshAgain = false;
              void load();
            } else if (
              view.inventory?.environments.some(
                (environment) =>
                  isUnassignedPreparation(environment) &&
                  ["requested", "provisioning", "bootstrapping", "ready"].includes(
                    environment.worker?.state ?? "",
                  ),
              ) ||
              view.result?.images.some(
                (image) => image.capture && image.capture.phase !== "uncertain",
              )
            ) {
              polling.schedule();
            }
          });
        }
      }
    })();
    const settled = promise.catch(() => {});
    setLoadRequest({ promise: settled });
    showFeedback(promise);
    return settled;
  }

  function prepare(profileId: string, projectPath: string) {
    const scope = gateway.capture();
    if (!scope || activeLoad || operations.preparing || !canCallNow("environments.prepare")) {
      return;
    }
    const eligible = view.result?.profiles.some(
      (profile) => profile.id === profileId && profile.warmImages === "on",
    );
    if (!eligible || !projectPath) {
      showFeedback(
        Promise.reject(new Error(i18n.t("cloudWorkersPage.snapshots.selectBuildInputs"))),
      );
      return;
    }
    setNotice(null);
    void runSnapshotMutation(scope, "preparing", async () => {
      const result = await scope.client.request<{ reused: boolean }>("environments.prepare", {
        profileId,
        projectPath,
      });
      if (gateway.isCurrent(scope)) {
        setNotice(
          i18n.t(`cloudWorkersPage.snapshots.${result.reused ? "buildReused" : "buildStarted"}`),
        );
        await load();
      }
    });
  }

  async function destroyBuild(environment: EnvironmentSummary, dismiss: boolean) {
    const scope = gateway.capture();
    const environmentId = environment.id;
    if (
      !scope ||
      operations.destroying ||
      activeConfirmation ||
      !canCallNow("environments.destroy")
    ) {
      return;
    }
    const confirmed = await confirm({
      title: i18n.t(`cloudWorkersPage.snapshots.${dismiss ? "dismissBuild" : "cancelBuildTitle"}`),
      message: i18n.t(
        `cloudWorkersPage.snapshots.${dismiss ? "dismissBuildMessage" : "cancelBuildMessage"}`,
      ),
      details: environmentId,
      confirmLabel: i18n.t(`cloudWorkersPage.snapshots.${dismiss ? "dismiss" : "cancelBuild"}`),
      danger: !dismiss,
    });
    if (!confirmed || !gateway.isCurrent(scope) || !canCallNow("environments.destroy")) {
      return;
    }
    setNotice(null);
    await runSnapshotMutation(scope, "destroying", async () => {
      await scope.client.request("environments.destroy", { environmentId });
      if (gateway.isCurrent(scope)) {
        // The Gateway keeps a terminal build record until its retention window ends, so
        // clearing the row is a local view decision that lasts until this page reloads.
        if (dismiss) {
          dismissed.add(environmentId);
          setView((draft) => {
            if (draft.inventory) {
              draft.inventory.environments = draft.inventory.environments.filter(
                (worker) => worker.id !== environmentId,
              );
            }
          });
        }
        setNotice(
          i18n.t(`cloudWorkersPage.snapshots.${dismiss ? "buildDismissed" : "buildCancelled"}`),
        );
        await load();
      }
    });
  }

  async function recoverCapture(image: SnapshotImage) {
    const scope = gateway.capture();
    const selector = image.capture?.selector;
    if (
      !scope ||
      !selector ||
      image.capture?.phase !== "uncertain" ||
      operations.image ||
      activeConfirmation ||
      !canCallNow("crabbox.images.recover")
    ) {
      return;
    }
    const confirmed = await confirm({
      title: i18n.t("cloudWorkersPage.snapshots.recoverTitle"),
      message: i18n.t("cloudWorkersPage.snapshots.recoverMessage"),
      details: selector,
      confirmLabel: i18n.t("cloudWorkersPage.snapshots.recover"),
      requiredAcknowledgement: i18n.t("cloudWorkersPage.snapshots.acknowledgement"),
    });
    if (!confirmed) {
      return;
    }
    if (!gateway.isCurrent(scope) || !canCallNow("crabbox.images.recover")) {
      showFeedback(Promise.reject(new Error(i18n.t("cloudWorkersPage.snapshots.recoveryChanged"))));
      return;
    }
    setNotice(null);
    await runSnapshotMutation(scope, "recovering", async () => {
      await scope.client.request("crabbox.images.recover", {
        selector,
        acknowledgeProviderCleanup: true,
      });
      if (gateway.isCurrent(scope)) {
        setNotice(i18n.t("cloudWorkersPage.snapshots.recovered"));
        await load();
      }
    });
  }

  function deleteReason(image: SnapshotImage) {
    return image.pinned
      ? t("cloudWorkersPage.snapshots.deletePinned")
      : image.held
        ? t("cloudWorkersPage.snapshots.deleteHeld")
        : image.capture
          ? t("cloudWorkersPage.snapshots.deleteCapturing")
          : null;
  }

  function mutateImage(
    image: SnapshotImage,
    operation: "pin" | "delete" | "rollback",
    previous = false,
  ) {
    const scope = gateway.capture();
    const checkpoint = previous ? image.previous : image;
    const checkpointId = checkpoint?.checkpointId;
    const method = `crabbox.images.${operation}`;
    if (
      !scope ||
      !checkpoint ||
      !checkpointId ||
      operations.image ||
      activeLoad ||
      !canCallNow(method)
    ) {
      return;
    }
    if (
      (operation === "delete" && deleteReason(image)) ||
      (operation !== "delete" && (image.capture || image.retirement))
    ) {
      return;
    }
    const pinned = !checkpoint.pinned;
    const pin =
      operation === "pin" && (image.projectKey || image.projectLabel || image.projectRoot)
        ? { profileKey: image.profileKey, checkpointId, previous, pinned }
        : undefined;
    const mutate = async () => {
      if (operation !== "pin") {
        const confirmed = await confirm({
          title: i18n.t(`cloudWorkersPage.snapshots.${operation}Title`),
          message: i18n.t(`cloudWorkersPage.snapshots.${operation}Message`),
          details: checkpointId,
          confirmLabel: i18n.t(`cloudWorkersPage.snapshots.${operation}`),
          danger: operation === "delete",
        });
        if (!confirmed) {
          return;
        }
      }
      if (!gateway.isCurrent(scope) || !canCallNow(method)) {
        return;
      }
      let resultNotice: string | null = null;
      if (operation === "delete") {
        const result = await scope.client.request<{ status: "deleted" | "retiring" }>(method, {
          checkpointId,
        });
        if (result.status === "retiring") {
          resultNotice = i18n.t("cloudWorkersPage.snapshots.deletionRetiring");
        }
      } else if (operation === "pin") {
        const receipt = await scope.client.request<SnapshotImage>(method, {
          checkpointId,
          pinned,
        });
        const written = previous ? receipt.previous : receipt;
        if (
          pin &&
          gateway.isCurrent(scope) &&
          receipt.profileKey === pin.profileKey &&
          written?.checkpointId === checkpointId
        ) {
          const confirmed = { ...pin, pinned: written.pinned };
          setView((draft) => applyPinReceipt(draft.result, confirmed));
          if (activeLoad?.images) {
            activeLoad.images.pinReceipt = confirmed;
          }
        }
      } else {
        await scope.client.request(method, { checkpointId });
      }
      if (gateway.isCurrent(scope)) {
        setNotice(resultNotice);
        await load();
      }
    };
    void runSnapshotMutation(scope, "mutating", mutate, pin);
  }

  async function runSnapshotMutation(
    scope: GatewayConnectionScope,
    kind: MutationKind,
    mutate: () => Promise<void>,
    pin?: SnapshotPinPreview,
  ) {
    const slot = kind === "mutating" || kind === "recovering" ? "image" : kind;
    if (operations[slot]) {
      return;
    }
    const current = presentation();
    const retired = presentationLifetime.promise;
    operations[slot] = scope;
    const pending = (async () => {
      try {
        await mutate();
      } catch (error) {
        if (gateway.isCurrent(scope)) {
          if (
            kind === "mutating" ||
            (kind === "preparing" &&
              isGatewayProtocolResponseError(error) &&
              error.gatewayCode === ErrorCodes.UNAVAILABLE &&
              error.retryable &&
              asNullableRecord(error.details)?.reason === "request-start-timeout")
          ) {
            showToast({ severity: "error", message: formatUiError(error) });
          } else {
            const code =
              error instanceof GatewayRequestError ? resolveGatewayErrorDetailCode(error) : null;
            const key = kind === "preparing" && code ? preparationErrors.get(code) : undefined;
            throw new UserFacingError(
              key ? i18n.t(`cloudWorkersPage.snapshots.${key}`) : formatUiError(error),
              { cause: error },
            );
          }
        }
      } finally {
        if (operations[slot] === scope) {
          delete operations[slot];
        }
      }
    })();
    const settled = pending.catch(() => {});
    if (kind !== "mutating") {
      showFeedback(pending);
    }
    // Commit owner receipts before starting a presentation-only action transition.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    if (operations[slot] === scope && gateway.isCurrent(scope)) {
      await presentMutation(current, slot, settled, retired, pin);
    }
    return settled;
  }

  const snapshotsKnown = () =>
    view.result !== null || (gateway.connected && !canCall("crabbox.images.list"));
  const environments = createMemo(() =>
    cloudEnvironments(
      view.result?.images ?? [],
      view.inventory,
      readCloudWorkerRepositories(
        resolveEditableSnapshotConfig(runtime.read().state.configSnapshot),
      ),
    ),
  );
  const unlabeledImages = createMemo(() =>
    (view.result?.images ?? [])
      .filter((image) => !image.projectKey && !image.projectLabel && !image.projectRoot)
      .toSorted((a, b) => (a.profileId ?? a.profileKey).localeCompare(b.profileId ?? b.profileKey)),
  );
  const unlabeledBuilds = createMemo(() =>
    (view.inventory?.environments ?? []).filter(
      (environment) =>
        isUnassignedPreparation(environment) &&
        !environment.preparation?.details?.project?.label &&
        showPreparationRow(environment),
    ),
  );
  const unreadableEnvironments = createMemo(() =>
    (view.inventory?.environments ?? []).filter(isUnreadableEnvironment),
  );
  const current = createMemo(() => {
    const key = selected();
    return key === null ? environments()[0] : environments().find((entry) => entry.key === key);
  });
  // First-load readiness survives credential changes; scoped inventory still clears.
  return (
    <Show
      when={!canCall("environments.list") || view.initialInventorySettled}
      fallback={<SettingsPage children={<SettingsEmpty message={t("common.loading")} />} />}
    >
      <SettingsPage>
        <Show
          when={canCall("environments.list") || view.inventory !== null}
          fallback={gateway.connected ? <CloudEnvironmentsAdminRequired /> : undefined}
        >
          <Loading on={feedback()}>
            <Errored
              fallback={(err) => (
                <InlineAlert tone="warning" role="alert">
                  {formatUiError(err())}
                </InlineAlert>
              )}
            >
              {completion()}
            </Errored>
          </Loading>
          <Show when={notice()}>
            <div class="callout" role="status">
              {notice()}
            </div>
          </Show>
          <For each={unreadableEnvironments()} keyed={(environment) => environment.id}>
            {(environment) => (
              <InlineAlert tone="warning" role="alert">
                {environment().label ?? environment().id}
              </InlineAlert>
            )}
          </For>
          <Show
            when={environments().length}
            fallback={
              view.inventory && (
                <SettingsEmpty
                  message={
                    <>
                      {t("cloudWorkersPage.environments.empty")}{" "}
                      <DocsLink url="https://docs.openclaw.ai/gateway/cloud-workers">
                        {t("cloudWorkersPage.environments.docs")}
                      </DocsLink>
                    </>
                  }
                />
              )
            }
          >
            <div class="cloud-environments">
              <CloudWorkerRepositoryList
                environments={environments()}
                currentKey={current()?.key}
                snapshotsKnown={snapshotsKnown()}
                onSelect={setSelected}
              />
              <Show
                when={current()}
                fallback={
                  <Show when={selected()}>
                    {(key) => (
                      <SettingsUnavailable
                        message={t("cloudWorkersPage.environments.repositoryUnavailable", {
                          repository: key(),
                        })}
                      />
                    )}
                  </Show>
                }
              >
                {(environment) => (
                  <CloudWorkerEnvironmentSheet
                    environment={environment()}
                    profiles={view.result?.profiles ?? []}
                    snapshotsKnown={snapshotsKnown()}
                    busy={presentation().image.read() || presentation().preparing.read()}
                    refreshing={loading()}
                    canCall={canCall}
                    pinPreview={presentation().pin.read()}
                    deleteReason={deleteReason}
                    onRebuild={prepare}
                    onMutate={mutateImage}
                    onRecover={(snapshot) => void recoverCapture(snapshot)}
                    onDestroy={(item, dismiss) => void destroyBuild(item, dismiss)}
                    destroying={presentation().destroying.read()}
                  />
                )}
              </Show>
            </div>
          </Show>
        </Show>
      </SettingsPage>
      <SettingsPage>
        <SettingsDisclosure
          sections
          setting="cloudWorkersPage.advanced"
          title={t("cloudWorkersPage.environments.advanced")}
        >
          {props.machines()}
          <CloudWorkerMachinePool inventory={view.inventory} />
          <CloudWorkerSnapshotPolicy />
          <Show
            when={
              unlabeledImages().length ||
              view.result?.legacyLeases.length ||
              unlabeledBuilds().length
            }
          >
            <SettingsSection title={t("cloudWorkersPage.environments.machineImages")}>
              <For each={unlabeledImages()} keyed={(image) => image.profileKey}>
                {(image) => (
                  <CloudWorkerSnapshotRow
                    image={image()}
                    label={image().profileId ?? image().profileKey}
                    actions
                    busy={presentation().image.read() || loading()}
                    canCall={canCall}
                    deleteReason={deleteReason}
                    onMutate={mutateImage}
                    onRecover={(snapshot) => void recoverCapture(snapshot)}
                  />
                )}
              </For>
              <For each={unlabeledBuilds()} keyed={(worker) => worker.id}>
                {(worker) => (
                  <CloudWorkerBuildRow
                    environment={worker()}
                    label={worker().worker?.profileId ?? worker().id}
                    destroying={presentation().destroying.read()}
                    canCall={canCall}
                    onDestroy={(item, dismiss) => void destroyBuild(item, dismiss)}
                  />
                )}
              </For>
              <For each={view.result?.legacyLeases ?? []} keyed={(lease) => lease.leaseId}>
                {(lease) => (
                  <SettingsRow info title={lease().leaseId} description={lease().recoveryHint} />
                )}
              </For>
            </SettingsSection>
          </Show>
        </SettingsDisclosure>
      </SettingsPage>
    </Show>
  );
}
