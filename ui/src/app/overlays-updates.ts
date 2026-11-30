import {
  GatewayProtocolRequestTimeoutError,
  gatewayCredentialScope,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isAcknowledgedAbandonedUpdateRun } from "../../../src/infra/update-run-record.js";
import { isReportableUpdateRun } from "../../../src/shared/update-outcome-classification.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { UpdateHoldResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { formatUiError, formatUiExternalText } from "../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { readGatewayOperatorAccess } from "./operator-access.ts";
import type { ApplicationUpdateOverlaySnapshot } from "./overlays-types.ts";
import {
  canReportUpdateFailure,
  createUpdateFailureReportOwner,
} from "./update-failure-report-owner.ts";
import {
  projectUpdateSentinel,
  resolveUnknownUpdateOutcomeBanner,
  resolveUpdateStatusBanner,
  type UpdateFailureTriage,
  type UpdateRunResponse,
  type UpdateTriageAdmission,
} from "./update-overlay-helpers.ts";
import { createUpdateRunReceipts } from "./update-run-receipts.ts";
import {
  createUpdateRunReconciliation,
  type UpdateAdmissionAttempt,
  type UpdateReconciliationState,
} from "./update-run-reconciliation.ts";
import {
  projectConnectedUpdateSnapshot,
  resolveHeldUpdateCampaignId,
} from "./update-schedule-projection.ts";

export type ApplicationUpdateOverlayHooks = {
  connectionBootstrap?: ConnectionBootstrapCoordinator;
  getActiveSessionKey?: () => string | undefined;
  /** Barrier awaited after update-running is published and before update.run
   * is issued, so in-flight config writes cannot overlap the install. */
  drainConfigWrites?: () => Promise<void>;
  onUpdateFailure?: (failure: UpdateFailureTriage, admission: UpdateTriageAdmission) => void;
};

function readRefusingInstallOwner(error: GatewayRequestError) {
  const details = error.details;
  if (
    error.code !== "UNAVAILABLE" ||
    !isRecord(details) ||
    details.reason !== "host-owned-install"
  ) {
    return null;
  }
  const owner = details.installOwner;
  if (
    !isRecord(owner) ||
    owner.schemaVersion !== 1 ||
    (owner.owner !== "macos-app" &&
      owner.owner !== "desktop-app" &&
      owner.owner !== "container-image" &&
      owner.owner !== "immutable-deployer") ||
    typeof owner.displayName !== "string" ||
    !owner.displayName.trim() ||
    typeof owner.updateHint !== "string" ||
    !owner.updateHint.trim()
  ) {
    return null;
  }
  return {
    displayName: formatUiExternalText(owner.displayName),
    updateHint: formatUiExternalText(owner.updateHint),
  };
}

export function createApplicationUpdateOverlays(
  gateway: ApplicationGateway,
  onChange: () => void,
  hooks: ApplicationUpdateOverlayHooks = {},
) {
  let snapshot: ApplicationUpdateOverlaySnapshot = {
    updateAvailable: null,
    updateSchedule: null,
    heldUpdateCampaignId: null,
    updateRunning: false,
    updateStatusRefreshing: false,
    updateCampaignStatusHydrated: true,
    updateReconciliationPending: false,
    updateStatusBanner: null,
    updateStatusCheckBanner: null,
    recordedUpdateAttempt: null,
    diagnosableUpdateFailureId: null,
    reportableUpdateFailureId: null,
    updateFailureReportBusy: false,
    updateFailureReportNotice: null,
    updateRun: null,
    updateRunAcknowledged: false,
    controlUiRefreshRequired: false,
  };
  const state: UpdateReconciliationState = {
    get snapshot() {
      return snapshot;
    },
    set snapshot(next) {
      snapshot = next;
    },
    disposed: false,
    activeClient: gateway.snapshot.client,
    connectedEpoch: 0,
    updateRequestRunning: false,
    updateRunGeneration: 0,
    runId: null,
    updateHistory: { kind: "unknown" },
    updateAttempt: null,
  };
  let activeHello = gateway.snapshot.hello;
  let connectedSource: NonNullable<typeof state.activeClient> | null = null;
  let confirmationTargetGeneration = 0;
  let operatorAccess = readGatewayOperatorAccess(gateway.snapshot);
  let updateGatewayScope = gatewayCredentialScope(gateway.connection.gatewayUrl);
  let profileId = gateway.snapshot.selfUser?.id ?? null;
  const receipts = createUpdateRunReceipts();
  let updateHoldInFlight = false;
  let currentFailure: UpdateFailureTriage | null = null;
  let diagnosticGeneration = 0;

  const updateFailureReporter = createUpdateFailureReportOwner({
    getClient: () => gateway.snapshot.client,
    isCurrent: (attemptId, client) =>
      isCurrentClient(client) &&
      !snapshot.updateRunning &&
      !snapshot.updateReconciliationPending &&
      snapshot.reportableUpdateFailureId === attemptId &&
      canReportUpdateFailure(gateway.snapshot),
    setBusy: (updateFailureReportBusy) => {
      snapshot = { ...snapshot, updateFailureReportBusy };
      publish();
    },
    setResult: (attemptId, result) => {
      snapshot = { ...snapshot, updateFailureReportNotice: { attemptId, result } };
    },
  });

  function invalidateFailureReport() {
    updateFailureReporter.invalidate();
    snapshot = {
      ...snapshot,
      updateFailureReportBusy: false,
      updateFailureReportNotice: null,
    };
  }

  function setCurrentFailure(failure: UpdateFailureTriage | null) {
    if (JSON.stringify(currentFailure) === JSON.stringify(failure)) {
      return;
    }
    currentFailure = failure;
    invalidateFailureReport();
  }

  const isCurrentClient = (client: NonNullable<typeof state.activeClient>) =>
    !state.disposed &&
    state.activeClient === client &&
    gateway.snapshot.client === client &&
    gateway.snapshot.phase === "connected" &&
    readGatewayOperatorAccess(gateway.snapshot).canAdmin;

  function diagnoseUpdateFailure(attemptId: string) {
    const owned = currentFailure;
    const scope = updateGatewayScope;
    const profile = profileId;
    const client = state.activeClient;
    const epoch = state.connectedEpoch;
    if (
      !owned ||
      owned.id !== attemptId ||
      !client ||
      !isCurrentClient(client) ||
      snapshot.updateRunning ||
      snapshot.updateFailureReportBusy ||
      snapshot.updateReconciliationPending
    ) {
      return;
    }
    const generation = ++diagnosticGeneration;
    const isCurrent = () =>
      generation === diagnosticGeneration &&
      epoch === state.connectedEpoch &&
      isCurrentClient(client) &&
      currentFailure === owned &&
      gatewayCredentialScope(gateway.connection.gatewayUrl) === scope &&
      (gateway.snapshot.selfUser?.id ?? null) === profile &&
      !snapshot.updateRunning &&
      !snapshot.updateReconciliationPending;
    // Consent belongs to this click. Loading, refreshing, or reconnecting never
    // creates an admission, and a delayed panel cannot reuse an earlier click.
    let admitted = false;
    hooks.onUpdateFailure?.(owned, {
      isCurrent,
      admit: () => {
        if (admitted || !isCurrent()) {
          return false;
        }
        admitted = true;
        return true;
      },
    });
  }

  function publish(syncCampaign = false) {
    const campaign = snapshot.updateSchedule?.campaign;
    const requested = requestedRun();
    const applying =
      campaign?.state === "applying" && snapshot.updateRun?.origin.campaignId !== campaign.id;
    snapshot = {
      ...snapshot,
      updateRunning:
        state.updateRequestRunning ||
        requested?.run?.status === "running" ||
        snapshot.updateRun?.status === "running" ||
        applying,
      updateReconciliationPending:
        Boolean(requested && !requested.run && !requested.deliveryUnknown) ||
        (state.runId !== null && (!snapshot.updateRun || snapshot.updateRun.status === "running")),
    };
    if (applying) {
      setCurrentFailure(null);
    }
    snapshot = {
      ...snapshot,
      diagnosableUpdateFailureId:
        currentFailure &&
        snapshot.updateRun?.target.installationMethod !== "ocm" &&
        state.activeClient &&
        isCurrentClient(state.activeClient) &&
        !snapshot.updateRunning &&
        !snapshot.updateReconciliationPending
          ? currentFailure.id
          : null,
      reportableUpdateFailureId:
        snapshot.updateRunning ||
        snapshot.updateReconciliationPending ||
        snapshot.updateRun?.target.installationMethod === "ocm"
          ? null
          : snapshot.updateRun
            ? !isAcknowledgedAbandonedUpdateRun(snapshot.updateRun) &&
              isReportableUpdateRun(snapshot.updateRun)
              ? snapshot.updateRun.runId
              : null
            : currentFailure?.outcome === "failed" && currentFailure.attempt
              ? currentFailure.id
              : null,
    };
    onChange();
    if (syncCampaign) {
      updateCampaignPoller.sync();
    }
  }

  const publishError = (error: unknown, source?: "read" | "admission") => {
    const banner = {
      ...(source === "read" ? { source } : {}),
      ...(source === "admission" &&
      error instanceof GatewayRequestError &&
      error.explicitlyNonRetryable
        ? { retryable: false as const }
        : {}),
      tone: "danger" as const,
      text: t("updates.error", { error: formatUiError(error) }),
    };
    snapshot =
      source === "admission"
        ? { ...snapshot, updateAdmissionFailure: banner }
        : { ...snapshot, updateStatusBanner: banner };
    publish();
  };

  const {
    requestedRun,
    uncheckedDelivery,
    refreshRun,
    refreshUpdateStatus,
    updateCampaignPoller,
    handlers,
  } = createUpdateRunReconciliation(state, {
    getAuthorization: () => activeHello?.auth,
    canRefresh: () => !state.disposed && operatorAccess.canAdmin,
    isCurrentClient,
    isAcknowledged: (id) => receipts.acknowledged(updateGatewayScope, profileId, id),
    acknowledge: (id) => receipts.acknowledge(updateGatewayScope, profileId, id),
    setCurrentFailure,
    invalidateFailureReport,
    invalidateReportRequest: updateFailureReporter.invalidate,
    publish,
    publishError,
  });

  const runConnectionBootstrap = (key: string, task: () => Promise<unknown>) =>
    hooks.connectionBootstrap?.run(key, task) ?? task();

  const synchronizeGateway = (next: ApplicationGateway["snapshot"]) => {
    const nextScope = gatewayCredentialScope(gateway.connection.gatewayUrl);
    // Reconnect can admit hello before users.self resolves; only a known profile retires it.
    const nextProfile = next.selfUser === undefined ? profileId : (next.selfUser?.id ?? null);
    const nextAccess = readGatewayOperatorAccess(next);
    const accessGranted = !operatorAccess.canAdmin && nextAccess.canAdmin;
    const connected = next.phase === "connected";
    // Disconnects can omit identity. An explicit new auth grant is authoritative
    // even when build-skew fencing delays connection admission.
    const targetChanged =
      nextScope !== updateGatewayScope || (connected && nextProfile !== profileId);
    const scopeChanged = targetChanged || (Boolean(next.hello?.auth) && !nextAccess.canAdmin);
    if (targetChanged) {
      confirmationTargetGeneration++;
    }
    if (scopeChanged) {
      state.connectedEpoch++;
      updateFailureReporter.invalidate();
      state.updateRunGeneration++;
      state.runId = null;
      state.updateHistory = { kind: "unknown" };
      state.updateAttempt = null;
      state.updateRequestRunning = false;
      setCurrentFailure(null);
      snapshot = {
        ...snapshot,
        updateRequestToken: null,
        updateRequestOutcome: null,
        updateInstallOwner: null,
        updateAdmissionFailure: null,
        updateRun: null,
        updateRunAcknowledged: false,
        updateStatusRefreshing: false,
        updateStatusBanner: null,
        updateStatusCheckBanner: null,
        recordedUpdateAttempt: null,
        heldUpdateCampaignId: null,
      };
    }
    updateGatewayScope = nextScope;
    if (connected) {
      profileId = nextProfile;
    }
    const nextConnectedSource = connected ? next.client : null;
    const connectedSourceChanged = connectedSource !== nextConnectedSource;
    const helloChanged = activeHello !== next.hello;
    operatorAccess = nextAccess;
    state.activeClient = next.client;
    activeHello = next.hello;
    connectedSource = nextConnectedSource;
    if (connectedSourceChanged) {
      updateFailureReporter.invalidate();
      const requestSent = state.updateAttempt?.requestSent;
      if (snapshot.updateAdmissionFailure || snapshot.updateInstallOwner) {
        state.updateAttempt = null;
      }
      snapshot = {
        ...snapshot,
        ...(state.updateRequestRunning && !snapshot.updateRequestOutcome
          ? {
              updateRequestOutcome: {
                banner: requestSent
                  ? resolveUnknownUpdateOutcomeBanner()
                  : { tone: "warn" as const, text: t("updates.requestNotSent") },
                ...(requestSent ? { deliveryUnknown: "unchecked" as const } : {}),
              },
            }
          : {}),
        updateInstallOwner: null,
        updateAdmissionFailure: null,
        updateFailureReportBusy: false,
        updateStatusRefreshing: false,
      };
      if (
        state.updateAttempt?.requestSent &&
        !state.runId &&
        !snapshot.updateRun &&
        !snapshot.updateStatusBanner
      ) {
        snapshot = { ...snapshot, updateStatusBanner: resolveUnknownUpdateOutcomeBanner() };
      }
      if (state.updateRequestRunning && !requestSent) {
        state.updateAttempt = null;
      }
      state.connectedEpoch++;
      state.updateRunGeneration++;
      state.updateRequestRunning = false;
    }
    if (!connected || !next.client) {
      snapshot = {
        ...snapshot,
        updateAvailable: null,
        updateSchedule: null,
        updateStatusRefreshing: false,
        updateCampaignStatusHydrated: true,
      };
      updateCampaignPoller.stop();
      if (next.phase === "reload-required") {
        snapshot = { ...snapshot, controlUiRefreshRequired: true };
      } else if (!next.client) {
        state.connectedEpoch = 0;
        snapshot = { ...snapshot, controlUiRefreshRequired: false };
      } else if (next.hello && helloChanged) {
        // Only a newly fenced hello means build skew; transport loss retains the old one.
        snapshot = { ...snapshot, controlUiRefreshRequired: true };
      }
      publish();
      return;
    }
    snapshot = {
      ...snapshot,
      ...(connectedSourceChanged || helloChanged
        ? projectConnectedUpdateSnapshot(snapshot, next.hello)
        : {}),
      // The gateway store owns build staleness: it fences a stale same-origin
      // hello (projected above) and connects only builds this document may
      // drive. Cross-origin skew stays unsupported; reloading cannot change a
      // document that Gateway did not serve (ui/AGENTS.md "Gateway Coupling").
      controlUiRefreshRequired: false,
    };
    publish(true);
    if ((connectedSourceChanged || scopeChanged || accessGranted) && operatorAccess.canAdmin) {
      void runConnectionBootstrap("update-run", () =>
        state.runId && !state.updateAttempt?.requestSent
          ? refreshRun()
          : refreshUpdateStatus("background"),
      );
      const requested = requestedRun();
      if (
        requested &&
        requested.runId !== state.runId &&
        (!requested.run || requested.run.status === "running")
      ) {
        void refreshRun(requested.runId);
      }
    }
  };

  return {
    get snapshot() {
      return snapshot.updateAdmissionFailure && !snapshot.updateRun && !snapshot.updateStatusBanner
        ? { ...snapshot, updateStatusBanner: snapshot.updateAdmissionFailure }
        : snapshot;
    },
    synchronizeGateway,
    handleUpdateRunChanged: handlers.handleUpdateRunChanged,
    handleUpdateAvailable: handlers.handleUpdateAvailable,
    refreshUpdateStatus: handlers.refreshUpdateStatus,
    diagnoseUpdateFailure,
    captureUpdateTarget(this: void) {
      const generation = confirmationTargetGeneration;
      const revision = gateway.connectionRevision;
      // Keep target identity across reconnects; each action checks its live authority separately.
      return () =>
        !state.disposed &&
        generation === confirmationTargetGeneration &&
        revision === gateway.connectionRevision;
    },
    acknowledgeUpdateRun: handlers.acknowledgeUpdateRun,
    async runUpdate(this: void, requestToken?: symbol) {
      const client = state.activeClient;
      if (
        !client ||
        !isCurrentClient(client) ||
        uncheckedDelivery() ||
        snapshot.updateRunning ||
        snapshot.updateReconciliationPending
      ) {
        return;
      }
      if (snapshot.updateInstallOwner) {
        if (requestToken) {
          snapshot = {
            ...snapshot,
            updateRequestToken: requestToken,
            updateRequestOutcome: null,
            updateAdmissionFailure: null,
            updateStatusCheckBanner: null,
          };
          publish();
        }
        return;
      }
      const generation = ++state.updateRunGeneration;
      const sessionKey = hooks.getActiveSessionKey?.();
      const attempt: UpdateAdmissionAttempt = {
        history: snapshot.updateRun
          ? { kind: "known", runId: snapshot.updateRun.runId }
          : state.updateHistory,
        requestSent: false,
      };
      state.updateAttempt = attempt;
      state.updateRequestRunning = true;
      diagnosticGeneration++;
      invalidateFailureReport();
      const hasSharedHistory = Boolean(snapshot.updateRun || snapshot.recordedUpdateAttempt);
      if (!hasSharedHistory) {
        setCurrentFailure(null);
      }
      snapshot = {
        ...snapshot,
        updateRequestToken: requestToken ?? Symbol("update request"),
        updateRequestOutcome: null,
        updateAdmissionFailure: null,
        ...(!hasSharedHistory ? { updateStatusBanner: null } : {}),
        updateStatusCheckBanner: null,
      };
      publish();
      const isCurrent = () => generation === state.updateRunGeneration && isCurrentClient(client);
      try {
        // The published interlock suspends new config writes; drain existing writes before admission.
        await hooks.drainConfigWrites?.();
        if (!isCurrent()) {
          return;
        }
        if (
          isGatewayMethodAdvertised(gateway.snapshot, "update.run") !== true ||
          snapshot.updateSchedule?.campaign?.state === "applying"
        ) {
          state.updateAttempt = null;
          snapshot = {
            ...snapshot,
            updateRequestOutcome: { banner: { tone: "warn", text: t("updates.requestNotSent") } },
          };
          return;
        }
        const response = await client.request<UpdateRunResponse>(
          "update.run",
          sessionKey ? { sessionKey } : {},
          {
            onSent: () => {
              attempt.requestSent = true;
            },
          },
        );
        if (!isCurrent()) {
          return;
        }
        state.updateAttempt = null;
        if (response.runId) {
          state.runId ??= response.runId;
          const known = snapshot.updateRun;
          snapshot = {
            ...snapshot,
            updateRequestOutcome: {
              runId: response.runId,
              ...(known?.runId === response.runId ? { run: known } : {}),
            },
          };
          publish();
          await refreshRun(response.runId);
        } else {
          const result = projectUpdateSentinel(response.sentinel?.payload);
          const banner =
            result?.banner ??
            resolveUpdateStatusBanner({
              status: response.result?.status ?? "error",
              reason: response.result?.reason,
            });
          if (!snapshot.updateRun) {
            setCurrentFailure(result?.failure ?? null);
          }
          snapshot = {
            ...snapshot,
            updateRequestOutcome: { banner },
            ...(!snapshot.updateRun
              ? { recordedUpdateAttempt: result?.attempt ?? null, updateStatusBanner: banner }
              : {}),
          };
        }
      } catch (error) {
        if (isCurrent()) {
          const refused = isGatewayProtocolResponseError(error);
          if (error instanceof GatewayProtocolRequestTimeoutError && !error.requestSent) {
            attempt.requestSent = false;
          }
          if (refused || !attempt.requestSent) {
            attempt.requestSent = false;
            state.updateAttempt = null;
          }
          const owner =
            refused && error instanceof GatewayRequestError && error.explicitlyNonRetryable
              ? readRefusingInstallOwner(error)
              : null;
          if (owner) {
            snapshot = { ...snapshot, updateInstallOwner: owner };
            publish();
          } else if (refused) {
            publishError(error, "admission");
          } else {
            const detail = formatUiError(error);
            const banner = {
              tone: "danger" as const,
              text: attempt.requestSent
                ? `${resolveUnknownUpdateOutcomeBanner().text} ${detail}`
                : t("updates.error", { error: detail }),
            };
            snapshot = {
              ...snapshot,
              updateRequestOutcome: {
                banner,
                ...(attempt.requestSent ? { deliveryUnknown: "unchecked" as const } : {}),
              },
              ...(!snapshot.updateRun && !snapshot.recordedUpdateAttempt
                ? { updateStatusBanner: banner }
                : {}),
            };
            publish();
          }
          // A correlated rejection is the outcome of this request. Only transport
          // loss after send needs discovery; retained history cannot replace a refusal.
          if (attempt.requestSent && !refused) {
            await refreshUpdateStatus("completion");
          }
        }
      } finally {
        if (isCurrent()) {
          state.updateRequestRunning = false;
          publish(true);
        }
      }
    },
    async holdUpdate(this: void) {
      const client = gateway.snapshot.client;
      const campaign = snapshot.updateSchedule?.campaign;
      const busy =
        updateHoldInFlight || snapshot.updateRunning || snapshot.updateReconciliationPending;
      if (
        !client ||
        gateway.snapshot.phase !== "connected" ||
        state.disposed ||
        busy ||
        !campaign ||
        campaign.state === "applying" ||
        snapshot.heldUpdateCampaignId === campaign.id ||
        !readGatewayOperatorAccess(gateway.snapshot).canAdmin
      ) {
        return false;
      }
      const generation = state.updateRunGeneration;
      const isCurrent = () => generation === state.updateRunGeneration && isCurrentClient(client);
      const canPublish = () =>
        isCurrent() && snapshot.updateSchedule?.campaign?.state !== "applying";
      updateHoldInFlight = true;
      try {
        const response = await client.request<UpdateHoldResult>("update.hold", {});
        if (!isCurrent()) {
          return false;
        }
        const updateSchedule = response.schedule;
        // Installation owns its interlock; other same-campaign display updates
        // settle in completion order and converge on the next status refresh.
        if (canPublish() && (updateSchedule !== undefined || response.ok)) {
          snapshot = {
            ...snapshot,
            ...(updateSchedule !== undefined ? { updateSchedule } : {}),
            heldUpdateCampaignId: response.ok
              ? campaign.id
              : resolveHeldUpdateCampaignId(
                  updateSchedule ?? snapshot.updateSchedule,
                  snapshot.heldUpdateCampaignId,
                ),
          };
          publish();
        }
        return response.ok;
      } catch (error) {
        if (canPublish()) {
          publishError(error);
        }
        return false;
      } finally {
        updateHoldInFlight = false;
      }
    },
    reportUpdateFailure: updateFailureReporter.report,
    dispose() {
      state.disposed = true;
      updateFailureReporter.invalidate();
      state.updateRunGeneration++;
      updateCampaignPoller.stop();
    },
  };
}
