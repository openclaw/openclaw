import { readCronJobNotFoundError } from "@openclaw/gateway-protocol/gateway-error-details";
import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import { formatUiError } from "../format-error.ts";
import {
  formatMissingOperatorReadScopeMessage,
  isMissingOperatorReadScopeError,
} from "../gateway-errors.ts";
import { retireCronViewerActions } from "./human-owner.ts";
import { readCronStatus } from "./state.ts";
import type { CronState } from "./types.ts";

type CronStatusState = Pick<
  CronState,
  | "client"
  | "connected"
  | "canRefresh"
  | "cronAgentId"
  | "cronEditingJob"
  | "cronTransferConflict"
  | "cronFormEdited"
  | "cronStatus"
  | "cronStatusError"
  | "cronError"
  | "cronMutations"
>;

type CronStatusRequest = {
  client: GatewayBrowserClient;
  selectedJob: CronJob | null;
  reportErrors: boolean;
  queued?: Deferred;
};
const activeCronStatusRequests = new WeakMap<CronStatusState, CronStatusRequest>();

export function retainCronTransferDraft(
  state: CronStatusState,
  current: CronJob | null,
  error?: unknown,
) {
  const selected = state.cronEditingJob;
  if (
    !selected ||
    !state.cronFormEdited ||
    (!selected.pendingOwnerProfileId &&
      !current?.pendingOwnerProfileId &&
      !selected.pendingOwnerAuthorization &&
      !current?.pendingOwnerAuthorization &&
      state.cronTransferConflict === undefined)
  ) {
    return false;
  }
  if (current?.id === selected.id && current.configRevision) {
    state.cronTransferConflict = { job: current, status: "current" };
  } else {
    const missing = readCronJobNotFoundError(error)?.jobId === selected.id;
    const previous = state.cronTransferConflict?.job ?? selected;
    state.cronTransferConflict = {
      status: missing ? "missing" : "unavailable",
      job: {
        ...retireCronViewerActions(previous),
        configRevision: undefined,
        canManage: undefined,
        ...(missing
          ? {
              pendingOwnerProfileId: undefined,
              pendingOwnerAuthorization: undefined,
              reauthorizationRequired: undefined,
            }
          : {}),
      },
    };
  }
  return true;
}

export function retireCronStatusRequest(state: CronStatusState) {
  activeCronStatusRequests.get(state)?.queued?.resolve();
  activeCronStatusRequests.delete(state);
}

export function retireCronStatusFeedback(state: CronStatusState) {
  const request = activeCronStatusRequests.get(state);
  if (request) {
    request.reportErrors = false;
  }
}

export async function loadCronStatus(
  state: CronStatusState,
  opts?: { coalesce?: boolean; onDefinitionChanged?: (job: CronJob) => void },
): Promise<string | null | void> {
  const client = state.client;
  if (!client || !state.connected || state.canRefresh?.() === false) {
    return;
  }
  const active = activeCronStatusRequests.get(state);
  if (opts?.coalesce && active?.client === client) {
    return (active.queued ??= createDeferredCore()).promise;
  }
  const agentId = state.cronAgentId;
  const selectedJob = state.cronEditingJob;
  const request: CronStatusRequest = {
    client,
    selectedJob,
    reportErrors: !opts?.coalesce || !state.cronMutations.size,
  };
  activeCronStatusRequests.set(state, request);
  const isCurrent = () =>
    activeCronStatusRequests.get(state) === request &&
    state.connected &&
    state.client === client &&
    state.cronAgentId === agentId;
  const ownsSelectedJob = () =>
    isCurrent() && request.selectedJob === selectedJob && state.cronEditingJob === selectedJob;
  const selectedJobRead = selectedJob
    ? client.request<CronJob>("cron.get", { id: selectedJob.id }).then(
        (fresh) => {
          if (ownsSelectedJob()) {
            if (fresh?.id !== selectedJob.id) {
              retainCronTransferDraft(state, null);
              state.cronEditingJob = retireCronViewerActions(selectedJob);
              return;
            }
            selectedJob.state = fresh.state;
            const changed =
              fresh.configRevision !== selectedJob.configRevision ||
              fresh.ownerProfileId !== selectedJob.ownerProfileId;
            if (changed) {
              opts?.onDefinitionChanged?.(fresh);
              if (ownsSelectedJob()) {
                retainCronTransferDraft(state, fresh);
                state.cronEditingJob = retireCronViewerActions(selectedJob);
              }
              return;
            }
            if (!fresh.configRevision) {
              return;
            }
            state.cronTransferConflict = undefined;
            if (
              fresh.canManage !== selectedJob.canManage ||
              fresh.canUseOwnAccount !== selectedJob.canUseOwnAccount ||
              fresh.pendingOwnerAuthorization?.canAuthorize !==
                selectedJob.pendingOwnerAuthorization?.canAuthorize ||
              fresh.canAcceptTransfer !== selectedJob.canAcceptTransfer ||
              fresh.reauthorizationRequired !== selectedJob.reauthorizationRequired ||
              fresh.transferBlockedBySuspension !== selectedJob.transferBlockedBySuspension ||
              fresh.pendingOwnerProfileId !== selectedJob.pendingOwnerProfileId
            ) {
              state.cronEditingJob = {
                ...selectedJob,
                canManage: fresh.canManage,
                canUseOwnAccount: fresh.canUseOwnAccount,
                pendingOwnerAuthorization: fresh.pendingOwnerAuthorization,
                canAcceptTransfer: fresh.canAcceptTransfer,
                reauthorizationRequired: fresh.reauthorizationRequired,
                transferBlockedBySuspension: fresh.transferBlockedBySuspension,
                pendingOwnerProfileId: fresh.pendingOwnerProfileId,
              };
            }
          }
        },
        (error: unknown) => {
          if (ownsSelectedJob()) {
            retainCronTransferDraft(state, null, error);
            state.cronEditingJob = retireCronViewerActions(selectedJob);
            if (
              state.cronTransferConflict?.status !== "missing" &&
              request.reportErrors &&
              (!opts?.coalesce || !request.queued)
            ) {
              state.cronError = formatUiError(error);
            }
          }
        },
      )
    : Promise.resolve();
  try {
    const res = await readCronStatus(client);
    if (isCurrent()) {
      state.cronStatus = res;
      state.cronStatusError = null;
    }
  } catch (err) {
    if (!isCurrent() || !request.reportErrors || (opts?.coalesce && request.queued)) {
      return;
    }
    if (isMissingOperatorReadScopeError(err)) {
      const message = await formatMissingOperatorReadScopeMessage(
        "cron status",
        formatUiError(err),
      );
      if (!isCurrent() || !request.reportErrors || (opts?.coalesce && request.queued)) {
        return;
      }
      state.cronStatus = null;
      state.cronStatusError = message;
    } else {
      state.cronStatusError = formatUiError(err);
    }
    return state.cronStatusError;
  } finally {
    await selectedJobRead;
    const reload = isCurrent();
    if (activeCronStatusRequests.get(state) === request) {
      activeCronStatusRequests.delete(state);
    }
    if (request.queued) {
      const trailing = reload ? loadCronStatus(state, { ...opts, coalesce: true }) : undefined;
      if (reload && !request.reportErrors) {
        retireCronStatusFeedback(state);
      }
      request.queued.resolve(trailing?.then(() => {}));
    }
  }
}

export function retireCronSelectedJobRead(state: CronState) {
  const request = activeCronStatusRequests.get(state);
  if (request) {
    request.selectedJob = null;
  }
}
