import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayUpdateAvailableEventPayload } from "../../../src/gateway/events.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  type UpdateRunRecord,
} from "../../../src/infra/update-run-record.js";
import type { GatewayBrowserClient, GatewayHelloOk } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import { formatUiError } from "../lib/format-error.ts";
import type { ApplicationUpdateOverlaySnapshot } from "./overlays-types.ts";
import { createUpdateCampaignStatusPoller } from "./update-campaign-status-poller.ts";
import {
  createUpdateStatusRefresher,
  projectUpdateRunFailure,
  projectUpdateStatusResponse,
  resolveUnknownUpdateOutcomeBanner,
  resolveUpdateStatusCheckBanner,
  type UpdateFailureTriage,
  type UpdateRestartStatusResponse,
} from "./update-overlay-helpers.ts";
import { projectUpdateAvailableEvent } from "./update-schedule-projection.ts";

type UpdateHistory = { kind: "unknown" } | { kind: "known"; runId: string | null };
export type UpdateAdmissionAttempt = { history: UpdateHistory; requestSent: boolean };

export type UpdateReconciliationState = {
  snapshot: ApplicationUpdateOverlaySnapshot;
  disposed: boolean;
  activeClient: GatewayBrowserClient | null;
  connectedEpoch: number;
  updateRequestRunning: boolean;
  updateRunGeneration: number;
  runId: string | null;
  updateHistory: UpdateHistory;
  updateAttempt: UpdateAdmissionAttempt | null;
};

type ReconciliationHooks = {
  getAuthorization: () => GatewayHelloOk["auth"] | undefined;
  canRefresh: () => boolean;
  isCurrentClient: (client: GatewayBrowserClient) => boolean;
  isAcknowledged: (id: string) => boolean;
  acknowledge: (id: string) => void;
  setCurrentFailure: (failure: UpdateFailureTriage | null) => void;
  invalidateFailureReport: () => void;
  invalidateReportRequest: () => void;
  publish: (syncCampaign?: boolean) => void;
  publishError: (error: unknown, source: "read") => void;
};

export function createUpdateRunReconciliation(
  state: UpdateReconciliationState,
  hooks: ReconciliationHooks,
) {
  const { isCurrentClient, setCurrentFailure, invalidateFailureReport, publish, publishError } =
    hooks;
  let statusProjectionGeneration = 0;

  const applyRun = (run: UpdateRunRecord, failure: UpdateFailureTriage | null) => {
    recordRequestedRun(run);
    const current = state.snapshot.updateRun;
    if (
      current &&
      (current.runId === run.runId
        ? current.updatedAtMs > run.updatedAtMs
        : current.createdAtMs > run.createdAtMs)
    ) {
      // A status read can still carry independently newer schedule fields.
      publish();
      return;
    }
    // Ledger writes monotonically advance this revision. Keep identical
    // reconnect results, but retire consent when the authoritative row changes.
    if (current?.runId !== run.runId || current.updatedAtMs !== run.updatedAtMs) {
      invalidateFailureReport();
    }
    state.runId = run.runId;
    if (!state.updateRequestRunning) {
      state.updateAttempt = null;
    }
    setCurrentFailure(failure);
    state.snapshot = {
      ...state.snapshot,
      updateRun: run,
      updateRunAcknowledged:
        (current?.runId === run.runId && state.snapshot.updateRunAcknowledged) ||
        isAcknowledgedAbandonedUpdateRun(run) ||
        hooks.isAcknowledged(run.runId),
      recordedUpdateAttempt: failure?.attempt ?? null,
      updateStatusBanner: failure?.banner ?? null,
    };
    publish(true);
  };

  function requestedRun() {
    const outcome = state.snapshot.updateRequestOutcome;
    return outcome && "runId" in outcome ? outcome : null;
  }

  function observedRun(id: string) {
    const requested = requestedRun()?.run;
    return requested?.runId === id
      ? requested
      : state.snapshot.updateRun?.runId === id
        ? state.snapshot.updateRun
        : null;
  }

  function uncheckedDelivery() {
    const outcome = state.snapshot.updateRequestOutcome;
    return outcome?.deliveryUnknown === "unchecked" ? outcome : null;
  }

  function recordRequestedRun(run: UpdateRunRecord) {
    const requested = requestedRun();
    if (
      requested?.runId === run.runId &&
      (!requested.run || requested.run.updatedAtMs <= run.updatedAtMs)
    ) {
      state.snapshot = { ...state.snapshot, updateRequestOutcome: { runId: run.runId, run } };
    }
  }

  function receivedRequestedRun(id: string, before: ReturnType<typeof requestedRun>) {
    const next = requestedRun();
    // A fresh status read can confirm even the same ledger revision while the ID lookup fails.
    return next?.runId === id && next !== before && Boolean(next.run) && !next.readError;
  }

  const refreshRun = async (id = state.runId): Promise<boolean> => {
    const client = state.activeClient;
    if (!client || !id || !isCurrentClient(client)) {
      return false;
    }
    const epoch = state.connectedEpoch;
    const generation = state.updateRunGeneration;
    const revision = () => observedRun(id)?.updatedAtMs ?? -Infinity;
    const priorRevision = revision();
    const before = requestedRun();
    const receivedRun = () => revision() > priorRevision || receivedRequestedRun(id, before);
    const isCurrent = () =>
      epoch === state.connectedEpoch &&
      generation === state.updateRunGeneration &&
      (id === state.runId || id === requestedRun()?.runId) &&
      isCurrentClient(client);
    try {
      const response = await client.request<{ run: UpdateRunRecord | null }>("update.runs.get", {
        runId: id,
      });
      if (!isCurrent()) {
        return false;
      }
      if (response.run?.runId === id) {
        const failure = await projectUpdateRunFailure(response.run);
        if (!isCurrent()) {
          return false;
        }
        applyRun(response.run, failure);
        if (response.run.status !== "running") {
          // Refresh the install owner's availability after completion so closing
          // the report cannot re-offer the just-installed target.
          void refreshUpdateStatus("completion");
        }
      } else {
        const retained = observedRun(id);
        if (receivedRun() || (retained && retained.status !== "running")) {
          return true;
        }
        // A missing row is an explicit unknown outcome, never inferred success.
        const banner = resolveUnknownUpdateOutcomeBanner();
        const requested = requestedRun();
        if (id === requested?.runId) {
          state.snapshot = {
            ...state.snapshot,
            updateRequestOutcome: {
              runId: id,
              readError: banner.text,
              deliveryUnknown: requested.deliveryUnknown ?? "unchecked",
            },
          };
        }
        if (id === state.runId) {
          state.runId = null;
          if (!state.snapshot.updateRun || state.snapshot.updateRun.runId === id) {
            setCurrentFailure(null);
            state.snapshot = { ...state.snapshot, updateRun: null, updateStatusBanner: banner };
          }
        }
        publish();
      }
      return true;
    } catch (error) {
      if (isCurrent()) {
        if (receivedRun()) {
          return true;
        }
        const requested = requestedRun();
        if (requested?.runId === id) {
          state.snapshot = {
            ...state.snapshot,
            updateRequestOutcome: {
              ...requested,
              readError: t("updates.error", { error: formatUiError(error) }),
            },
          };
        }
        if (id === state.runId) {
          publishError(error, "read");
        } else {
          publish();
        }
      }
      return false;
    }
  };

  const applyUpdateStatusResponse = async (
    response: UpdateRestartStatusResponse,
    isCurrent: () => boolean,
  ) => {
    const generation = ++statusProjectionGeneration;
    const run = response.activeRun ?? response.lastRun;
    const runFailure = run ? await projectUpdateRunFailure(run) : null;
    // Newer status or a changed connection/grant can win the cold formatter load.
    if (generation !== statusProjectionGeneration || !isCurrent()) {
      return;
    }
    const { failure, updateStatusBanner, recordedUpdateAttempt, ...status } =
      projectUpdateStatusResponse(response, state.snapshot);
    const history = state.updateAttempt?.history;
    // A failed history read is not an empty baseline. Until a current identity
    // is observed, a status check cannot certify terminal history as this attempt.
    const previousOutcome =
      history !== undefined &&
      (!run ||
        (history.kind === "known" && run.runId === history.runId && run.runId !== state.runId) ||
        (history.kind === "unknown" && run.status !== "running" && run.runId !== state.runId));
    state.updateHistory = { kind: "known", runId: run?.runId ?? null };
    // Availability may refresh independently. Only the selected outcome owner
    // can replace a run report or its current read error.
    state.snapshot = {
      ...state.snapshot,
      ...status,
      updateCampaignStatusHydrated: true,
    };
    if (response.lastRun && response.activeRun) {
      recordRequestedRun(response.lastRun);
    }
    if (run && !previousOutcome) {
      applyRun(run, runFailure);
    } else {
      if (!state.snapshot.updateRun && !previousOutcome) {
        setCurrentFailure(failure);
        state.snapshot = { ...state.snapshot, updateStatusBanner, recordedUpdateAttempt };
      }
      publish();
    }
    updateCampaignPoller.sync();
  };
  const refreshUpdateStatus = createUpdateStatusRefresher({
    getClient: () => state.activeClient,
    getEpoch: () => state.connectedEpoch,
    getAuthorization: hooks.getAuthorization,
    canRefresh: hooks.canRefresh,
    isCurrent: (client, epoch) => epoch === state.connectedEpoch && isCurrentClient(client),
    onRefreshing: (updateStatusRefreshing) => {
      state.snapshot = { ...state.snapshot, updateStatusRefreshing };
      publish();
    },
    onStatus: applyUpdateStatusResponse,
    onError: (error, mode) => {
      if (mode === "completion" && state.snapshot.updateStatusCheckBanner?.mode === "manual") {
        return;
      }
      if (error === null && state.snapshot.updateStatusCheckBanner === null) {
        return;
      }
      state.snapshot = {
        ...state.snapshot,
        updateStatusCheckBanner:
          error === null ? null : { ...resolveUpdateStatusCheckBanner(error), mode },
      };
      publish();
    },
  });
  const pendingOcmRunId = () => {
    const requested = requestedRun();
    if (
      requested?.runId.startsWith("ocm:") &&
      !requested.deliveryUnknown &&
      (!requested.run || requested.run.status === "running")
    ) {
      return requested.runId;
    }
    return state.runId?.startsWith("ocm:") &&
      (!state.snapshot.updateRun || state.snapshot.updateRun.status === "running")
      ? state.runId
      : null;
  };
  const updateCampaignPoller = createUpdateCampaignStatusPoller({
    canPoll: () =>
      Boolean(
        state.activeClient &&
        isCurrentClient(state.activeClient) &&
        (state.snapshot.updateSchedule?.campaign || pendingOcmRunId()),
      ),
    refresh: async () => {
      const id = pendingOcmRunId();
      if (id) {
        await refreshRun(id);
      } else {
        await refreshUpdateStatus("background");
      }
    },
  });

  const handlers = {
    handleUpdateRunChanged(this: void, payload: unknown) {
      const history = state.updateAttempt?.history;
      if (
        !isRecord(payload) ||
        typeof payload.runId !== "string" ||
        (history?.kind === "known" &&
          payload.runId === history.runId &&
          payload.runId !== state.runId) ||
        (!state.runId && history?.kind === "unknown" && payload.status !== "running") ||
        typeof payload.updatedAtMs !== "number" ||
        !state.activeClient ||
        !isCurrentClient(state.activeClient)
      ) {
        return;
      }
      const current = state.snapshot.updateRun;
      if (current?.runId === payload.runId && payload.updatedAtMs <= current.updatedAtMs) {
        return;
      }
      // The event is an invalidation, not the run itself. Privileged facts are
      // fetched under the current authenticated connection and ordered by row revision.
      if (state.runId && state.runId !== payload.runId) {
        if (requestedRun()?.runId === payload.runId) {
          void refreshRun(payload.runId);
        }
        void refreshUpdateStatus("completion");
      } else {
        setCurrentFailure(null);
        hooks.invalidateReportRequest();
        state.snapshot = { ...state.snapshot, updateFailureReportBusy: false };
        publish();
        state.runId = payload.runId;
        void refreshRun();
      }
    },
    handleUpdateAvailable(this: void, payload: GatewayUpdateAvailableEventPayload | undefined) {
      if (state.disposed) {
        return;
      }
      const previousCampaign = state.snapshot.updateSchedule?.campaign;
      state.snapshot = {
        ...state.snapshot,
        ...projectUpdateAvailableEvent(state.snapshot, payload),
      };
      publish(true);
      if (
        previousCampaign?.state === "applying" &&
        state.snapshot.updateSchedule?.campaign?.state !== "applying"
      ) {
        void refreshUpdateStatus("completion");
      }
    },
    async refreshUpdateStatus(
      this: void,
      intent: "manual" | "background" | "completion" | "recovery" = "manual",
    ) {
      const mode = intent === "recovery" ? "manual" : intent;
      const unchecked = intent === "recovery" ? uncheckedDelivery() : null;
      if (unchecked && state.snapshot.updateStatusRefreshing) {
        return false;
      }
      const requested = requestedRun();
      if (
        mode === "background" ||
        (!unchecked && (!requested || (requested.run && requested.run.status !== "running")))
      ) {
        return refreshUpdateStatus(mode);
      }
      const token = state.snapshot.updateRequestToken;
      const generation = state.updateRunGeneration;
      const [refreshed, targeted] = await Promise.all([
        refreshUpdateStatus(mode),
        requested ? refreshRun(requested.runId) : true,
      ]);
      if (
        !refreshed ||
        generation !== state.updateRunGeneration ||
        token !== state.snapshot.updateRequestToken ||
        (!targeted && !(requested && receivedRequestedRun(requested.runId, requested)))
      ) {
        return false;
      }
      const stillUnchecked = unchecked && uncheckedDelivery();
      if (stillUnchecked) {
        state.snapshot = {
          ...state.snapshot,
          updateRequestOutcome: { ...stillUnchecked, deliveryUnknown: "checked" },
        };
        publish();
      }
      return true;
    },
    acknowledgeUpdateRun(this: void, expectedRunId?: string) {
      const shared = state.snapshot.updateRun;
      const run =
        expectedRunId === undefined || shared?.runId === expectedRunId
          ? shared
          : requestedRun()?.run;
      if (run && run.status !== "running" && (!expectedRunId || run.runId === expectedRunId)) {
        hooks.acknowledge(run.runId);
        if (run.runId === shared?.runId) {
          state.snapshot = { ...state.snapshot, updateRunAcknowledged: true };
          publish();
        }
      }
    },
  };

  return {
    requestedRun,
    uncheckedDelivery,
    refreshRun,
    refreshUpdateStatus,
    updateCampaignPoller,
    handlers,
  };
}
