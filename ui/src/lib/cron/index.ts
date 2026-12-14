import {
  ErrorCodes,
  GatewayProtocolRequestError,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { CronAddResult } from "../../../../packages/gateway-protocol/src/schema/cron.types.js";
import { buildCronScriptSwitchPayload } from "../../../../src/cron/script-payload.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob, CronRunResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import { toNumber } from "../format.ts";
import { parseFailureAlertCooldownMs } from "./decimal.ts";
import { DEFAULT_CRON_FORM } from "./editor-state.ts";
import {
  loadCronStatus,
  retireCronSelectedJobRead,
  retireCronStatusFeedback,
  retireCronStatusRequest,
} from "./editor-status.ts";
import { hasUnchangedCronSchedule, buildCronSchedule } from "./form-schedule.ts";
import {
  hasCronFormErrors,
  isReadOnlyCronPayload,
  jobToForm,
  normalizeCronFormState,
  validateCronForm,
} from "./form.ts";
import { patchCronJobDefinition } from "./job-definition.ts";
import { loadCronJobsPage } from "./jobs-full.ts";
import { retireCronJobsRequest } from "./jobs.ts";
import { buildCronPayload } from "./payload.ts";
import { cronRunNotStartedMessage, isCronRunNotStartedNotice } from "./run-feedback.ts";
import { clearCronRunsPage, loadCronRuns, retireCronRunsRequest } from "./runs.ts";
import type { CronFormState, CronState } from "./types.ts";
export { createInitialCronState } from "./editor-state.ts";
export { loadCronStatus } from "./editor-status.ts";
export { loadCronScopeStats } from "./scope.ts";
export { loadCronJobsPage } from "./jobs-full.ts";

const CRON_CHANNEL_LAST = "last";

export function isCronMutationBlocked(state: CronState, jobId: string | null): boolean {
  const pending = state.cronMutations;
  return jobId === null ? pending.size > 0 : pending.has(null) || pending.has(jobId);
}

type CronFeedbackField = "cronError" | "cronNotice";
type CronFeedbackTarget = CronFeedbackField | ((message: string) => void);
type ReportCronFeedback = (
  message: string,
  destination?: CronFeedbackTarget,
  learnMoreUrl?: string,
) => void;

export function getCronFeedbackItems(
  state: CronState,
  field: CronFeedbackField,
  fallback: string | null = null,
) {
  const items: { id: string | null; message: string; learnMoreUrl?: string }[] = [];
  for (const [id, feedback] of state.cronActionFeedback) {
    if (feedback.field === field) {
      items.push({
        id,
        message:
          state.cronEditingJob?.id === id
            ? feedback.message
            : `${feedback.name}: ${feedback.message}`,
        learnMoreUrl: feedback.learnMoreUrl,
      });
    }
  }
  const message = state[field] ?? fallback;
  if (!items.length && message !== null) {
    items.push({ id: null, message });
  }
  return items;
}

export function getCronFeedback(state: CronState, field: CronFeedbackField): string | null {
  const items = getCronFeedbackItems(state, field);
  return items.length ? items.map((item) => item.message).join("\n") : null;
}

async function withCronBusy(
  state: CronState,
  job: Pick<CronJob, "id" | "name" | "displayName"> | undefined,
  run: (
    client: GatewayBrowserClient,
    reportFeedback: ReportCronFeedback,
    isCurrent: () => boolean,
  ) => Promise<void>,
  kind: "command" | "toggle" = "command",
): Promise<string | null | void> {
  const client = state.client;
  const target = job ?? state.cronEditingJob;
  const jobId = target?.id ?? null;
  if (!client || !state.connected || isCronMutationBlocked(state, jobId)) {
    return undefined;
  }
  const pending = state.cronMutations;
  if (!pending.size) {
    state.cronActionFeedback.clear();
  } else if (jobId !== null) {
    state.cronActionFeedback.delete(jobId);
  }
  const pendingKey = kind === "toggle" ? jobId : null;
  pending.set(pendingKey, kind);
  const isCurrent = () => state.cronMutations === pending;
  const reportFeedback = (
    message: string,
    destination: CronFeedbackTarget = "cronError",
    learnMoreUrl?: string,
  ) => {
    if (!isCurrent()) {
      return undefined;
    }
    if (typeof destination === "function") {
      const name = target?.displayName ?? target?.name;
      destination(
        target && state.cronEditingJob?.id !== target.id ? `${name}: ${message}` : message,
      );
      return undefined;
    }
    if (!target) {
      state[destination] = message;
      return message;
    }
    const name = target.displayName ?? target.name;
    state.cronActionFeedback.set(target.id, { name, field: destination, message, learnMoreUrl });
    return state.cronEditingJob?.id === target.id ? message : `${name}: ${message}`;
  };
  retireCronStatusFeedback(state);
  state.cronError = null;
  state.cronNotice = null;
  try {
    await run(client, reportFeedback, isCurrent);
  } catch (err) {
    const message = formatUiError(err);
    if (
      state.onActionError &&
      err instanceof GatewayProtocolRequestError &&
      err.gatewayCode !== "INVALID_REQUEST"
    ) {
      if (!isCurrent()) {
        return undefined;
      }
      const feedback =
        target && state.cronEditingJob?.id !== target.id
          ? `${target.displayName ?? target.name}: ${message}`
          : message;
      state.onActionError(feedback);
      return feedback;
    }
    return reportFeedback(message);
  } finally {
    if (isCurrent()) {
      pending.delete(pendingKey);
      retireCronStatusFeedback(state);
    }
  }
  return undefined;
}

function clearCronEditState(state: CronState) {
  retireCronSelectedJobRead(state);
  if (!state.cronMutations.size) {
    state.cronActionFeedback.clear();
  }
  state.cronError = null;
  state.cronNotice = null;
  state.cronEditingJob = null;
  state.cronCloningJob = null;
  state.cronFormEdited = false;
}

function resetCronFormToDefaults(state: CronState, agentId: string | null) {
  state.cronCloningJob = null;
  state.cronForm = { ...DEFAULT_CRON_FORM, agentId: agentId ?? "" };
  state.cronFieldErrors = {};
}

function normalizePersistedDeliveryChannel(
  value: string,
  options: { preserveLast?: boolean } = {},
) {
  const channel = value.trim();
  if (!channel || (channel === CRON_CHANNEL_LAST && !options.preserveLast)) {
    return undefined;
  }
  return channel;
}

function buildFailureAlert(
  form: CronFormState,
  source?: CronJob["failureAlert"],
  isUpdate = false,
) {
  if (form.failureAlertMode === "disabled") {
    return false as const;
  }
  if (form.failureAlertMode !== "custom") {
    return isUpdate && source !== undefined ? null : undefined;
  }
  const sourceConfig = source && typeof source === "object" ? source : undefined;
  const existingConfig = isUpdate ? sourceConfig : undefined;
  const after = toNumber(form.failureAlertAfter.trim(), 0);
  const cooldownMs = parseFailureAlertCooldownMs(form.failureAlertCooldownSeconds);
  const accountId = form.failureAlertAccountId.trim();
  const to = form.failureAlertTo.trim();
  return {
    ...sourceConfig,
    after: after > 0 ? Math.floor(after) : existingConfig?.after !== undefined ? null : undefined,
    channel: normalizePersistedDeliveryChannel(form.failureAlertChannel, {
      preserveLast: Boolean(sourceConfig?.channel),
    }),
    to: to || (existingConfig?.to ? null : undefined),
    cooldownMs: cooldownMs ?? (existingConfig?.cooldownMs !== undefined ? null : undefined),
    mode: form.failureAlertDeliveryMode || (existingConfig?.mode !== undefined ? null : undefined),
    accountId: accountId || (existingConfig?.accountId ? null : undefined),
    threadId:
      form.failureAlertThreadId ?? (existingConfig?.threadId !== undefined ? null : undefined),
  };
}

type CronSaveResult = { saved: false } | { saved: true; jobId: string };

export async function acceptCronHandoff(state: CronState, job: CronJob, receiver: string) {
  if (
    !job.pendingOwnerProfileId ||
    (job.pendingOwnerProfileId !== receiver && job.ownerProfileId !== receiver)
  ) {
    return;
  }
  await withCronBusy(state, job, async (client, _feedback, isCurrent) => {
    const saved = await patchCronJobDefinition(client, job, { ownerProfileId: receiver });
    if (!isCurrent()) {
      return;
    }
    if (state.cronEditingJob?.id === saved.id) {
      startCronEdit(state, saved);
    }
    await reloadCronJobsSnapshot(state);
  });
}

export async function addCronJob(state: CronState): Promise<CronSaveResult> {
  function buildJob(form: CronFormState) {
    const editingJob = state.cronEditingJob;
    const sourceJob = editingJob ?? state.cronCloningJob;
    const sourcePayload = sourceJob?.payload ?? null;
    const schedule =
      sourceJob && hasUnchangedCronSchedule(form, sourceJob)
        ? editingJob
          ? undefined
          : sourceJob.schedule
        : buildCronSchedule(form, editingJob?.schedule);
    const preserveLockedPayload = Boolean(
      editingJob && form.payloadLocked && isReadOnlyCronPayload(sourcePayload),
    );
    const payload = preserveLockedPayload
      ? undefined
      : buildCronPayload(form, sourcePayload, Boolean(editingJob));
    const selectedDeliveryMode = form.deliveryMode;
    const normalizedDeliveryAccountId = form.deliveryAccountId.trim();
    const deliveryAccountId =
      selectedDeliveryMode === "announce"
        ? normalizedDeliveryAccountId || (editingJob?.delivery?.accountId ? null : undefined)
        : undefined;
    const ownerTarget = selectedDeliveryMode === "announce" && form.deliveryTarget === "owner";
    const previousDelivery =
      editingJob?.delivery?.mode === "webhook" ? undefined : editingJob?.delivery;
    const ownerChannel =
      form.deliveryChannel !== "last" ? form.deliveryChannel.trim() || undefined : undefined;
    const delivery = selectedDeliveryMode
      ? {
          mode: selectedDeliveryMode,
          ...(selectedDeliveryMode === "none"
            ? {
                ...(form.deliveryBestEffort ? { bestEffort: true } : {}),
                ...(form.deliveryTarget === "owner"
                  ? {
                      target: "owner",
                      channel: ownerChannel,
                      accountId: normalizedDeliveryAccountId || undefined,
                    }
                  : {}),
                ...(form.deliveryDirectPolicy ? { directPolicy: form.deliveryDirectPolicy } : {}),
              }
            : {
                channel: ownerTarget
                  ? (ownerChannel ??
                    (editingJob?.delivery?.channel !== undefined ? null : undefined))
                  : selectedDeliveryMode === "announce"
                    ? normalizePersistedDeliveryChannel(form.deliveryChannel, {
                        preserveLast: Boolean(editingJob?.delivery?.channel),
                      })
                    : undefined,
                to:
                  (ownerTarget ? "" : form.deliveryTo.trim()) ||
                  (selectedDeliveryMode === "announce" && editingJob?.delivery?.to
                    ? null
                    : undefined),
                target: ownerTarget ? "owner" : previousDelivery?.target ? null : undefined,
                directPolicy:
                  selectedDeliveryMode === "announce"
                    ? form.deliveryDirectPolicy ||
                      (previousDelivery?.directPolicy ? null : undefined)
                    : undefined,
                accountId: deliveryAccountId,
                bestEffort:
                  !editingJob ||
                  form.deliveryBestEffort ||
                  editingJob.delivery?.bestEffort !== undefined
                    ? form.deliveryBestEffort
                    : undefined,
              }),
          threadId:
            (!ownerTarget ? form.deliveryThreadId : undefined) ??
            (editingJob?.delivery?.threadId !== undefined ? null : undefined),
          ...(selectedDeliveryMode === "announce" && form.deliveryCompletionDestination
            ? { completionDestination: form.deliveryCompletionDestination }
            : {}),
          ...(form.deliveryFailureDestination
            ? { failureDestination: form.deliveryFailureDestination }
            : {}),
        }
      : undefined;
    const failureAlert = buildFailureAlert(form, sourceJob?.failureAlert, Boolean(editingJob));
    const triggerScript = form.triggerScript.trim();
    const trigger = form.triggerEnabled
      ? editingJob?.trigger?.script === triggerScript &&
        (editingJob.trigger.once === true) === form.triggerOnce
        ? undefined
        : { script: triggerScript, once: form.triggerOnce }
      : editingJob?.trigger
        ? null
        : undefined;
    const agentId = form.clearAgent ? null : form.agentId.trim();
    const sessionKeyRaw = form.sessionKey.trim();
    const sessionKey = sessionKeyRaw || (editingJob?.sessionKey ? null : undefined);
    const job: Record<string, unknown> = {
      name: form.name.trim() || undefined,
      description: form.description.trim(),
      agentId: agentId === null ? null : agentId || undefined,
      sessionKey,
      ...(!editingJob || editingJob.enabled || form.enabled ? { enabled: form.enabled } : {}),
      ...(state.cronCloningJob?.payload.kind === "script" ? { activationPending: true } : {}),
      ...(form.scheduleKind === "at" || form.scheduleKind === "on-exit"
        ? { deleteAfterRun: form.deleteAfterRun }
        : {}),
      sessionTarget: form.sessionTarget,
      wakeMode: form.wakeMode,
      trigger,
      activeHours: form.activeHoursEnabled
        ? {
            start: form.activeHoursStart,
            end: form.activeHoursEnd,
            ...(form.activeHoursTimezone.trim()
              ? { timezone: form.activeHoursTimezone.trim() }
              : {}),
          }
        : editingJob?.activeHours
          ? null
          : undefined,
      idleOnly: form.idleOnly || editingJob?.idleOnly !== undefined ? form.idleOnly : undefined,
      delivery,
      failureAlert,
    };
    if (editingJob && form.ownerProfileId && form.ownerProfileId !== editingJob.ownerProfileId) {
      job.ownerProfileId = form.ownerProfileId;
    }
    if (schedule) {
      job.schedule = schedule;
    }
    if (sourceJob?.pacing) {
      if (schedule?.kind === "every" || schedule?.kind === "cron") {
        if (!editingJob) {
          job.pacing = { ...sourceJob.pacing };
        }
      } else if (editingJob && schedule) {
        job.pacing = null;
      }
    }
    if (payload) {
      job.payload = payload;
    }
    return { job, agentId };
  }

  let result: CronSaveResult = { saved: false };
  await withCronBusy(state, undefined, async (client, reportFeedback, isCurrent) => {
    const form = normalizeCronFormState(state.cronForm);
    if (form !== state.cronForm) {
      state.cronForm = form;
    }
    const fieldErrors = validateCronForm(form, state.cronEditingJob);
    state.cronFieldErrors = fieldErrors;
    if (hasCronFormErrors(fieldErrors)) {
      return;
    }

    const editingJob = state.cronEditingJob;
    const { job, agentId } = buildJob(form);
    if (editingJob) {
      let patch = job;
      if (job.description !== (editingJob.description ?? "")) {
        const original = buildJob(jobToForm(editingJob, form)).job;
        original.description = job.description;
        if (JSON.stringify(original) === JSON.stringify(job)) {
          patch = { description: job.description };
        }
      }
      if (
        !(await updateCronJobDefinition(
          state,
          client,
          editingJob,
          patch,
          "save",
          isCurrent,
          reportFeedback,
        ))
      ) {
        return;
      }
      result = { saved: true, jobId: editingJob.id };
    } else {
      let response: CronAddResult;
      try {
        response = await client.request<CronAddResult>("cron.add", job);
      } catch (error) {
        if (!isCurrent()) {
          return;
        }
        if (state.cronForm === form && state.cronEditingJob === editingJob) {
          throw error;
        }
        return;
      }
      if (!isCurrent()) {
        return;
      }
      if (state.cronForm === form && state.cronEditingJob === editingJob) {
        resetCronFormToDefaults(state, agentId);
        state.cronCreateOpen = false;
      }
      result = { saved: true, jobId: ("job" in response ? response.job : response).id };
      if (response.warning) {
        reportFeedback(response.warning, "cronNotice");
      }
    }
    await reloadCronJobsSnapshot(state);
    if (!isCurrent()) {
      result = { saved: false };
    }
  });
  return result;
}

async function updateCronJobDefinition(
  state: CronState,
  client: GatewayBrowserClient,
  job: CronJob,
  patch: Record<string, unknown>,
  operation: "save" | "toggle",
  isCurrent: () => boolean,
  reportFeedback: ReportCronFeedback,
): Promise<boolean> {
  const form = state.cronForm;
  const selectedJob = state.cronEditingJob;
  const ownsEditor = () => state.cronEditingJob === job && state.cronForm === form;
  try {
    const { warning, ...updatedJob } = await patchCronJobDefinition(client, job, patch);
    if (!isCurrent()) {
      return false;
    }
    state.cronJobs = state.cronJobs.map((entry) =>
      entry.id === updatedJob.id ? updatedJob : entry,
    );
    if (ownsEditor()) {
      if (operation === "toggle") {
        setCronEditState(
          state,
          updatedJob,
          { ...form, enabled: updatedJob.enabled },
          state.cronFormEdited,
        );
      } else {
        startCronEdit(state, updatedJob);
      }
    }
    if (warning) {
      reportFeedback(warning, "cronNotice");
    }
    return true;
  } catch (error) {
    if (!isCurrent()) {
      return false;
    }
    const details = isRecord(error) && isRecord(error.details) ? error.details : null;
    const canReport = operation === "toggle" || ownsEditor();
    if (canReport) {
      switch (details?.code) {
        case "invitation-ended":
          reportFeedback(t("cron.invitationEnded"));
          return false;
        case "session-send-required":
          reportFeedback(t("cron.sessionSendRequired"));
          return false;
        case "automation-agent-mismatch":
          reportFeedback(t("cron.agentMismatch"));
          return false;
        case "automation-owner-enable-required":
          reportFeedback(t("cron.ownerEnableRequired"));
          return false;
        case "automation-host-sandbox-required":
          reportFeedback(
            t("cron.hostSandboxRequired"),
            "cronError",
            "https://docs.openclaw.ai/automation/cron-jobs/payloads#command-payloads",
          );
          return false;
        case "automation-edit-sign-in":
          reportFeedback(
            t(
              operation === "toggle" && patch.enabled === true
                ? "cron.resumeSignInRequired"
                : "cron.editSignInRequired",
            ),
            "cronError",
            "https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#editing-an-automation-from-chat",
          );
          return false;
      }
    }
    if (
      details?.code === "CRON_JOB_CHANGED" &&
      operation === "toggle" &&
      state.cronEditingJob?.id !== job.id
    ) {
      reportFeedback(t("cron.changedOnGateway"));
      return false;
    }
    if (details?.code !== "CRON_JOB_CHANGED" || selectedJob !== job) {
      if (canReport) {
        throw error;
      }
      return false;
    }
    await reloadCronJobsSnapshot(state);
    if (!isCurrent() || !ownsEditor()) {
      return false;
    }
    try {
      const latestJob = await client.request<CronJob>("cron.get", { id: job.id });
      if (isCurrent() && ownsEditor()) {
        startCronEdit(state, latestJob);
        reportFeedback(
          t(operation === "save" ? "cron.saveConflictReloaded" : "cron.changedOnGateway"),
        );
      }
    } catch {
      if (isCurrent() && ownsEditor()) {
        reportFeedback(
          t(
            operation === "save"
              ? "cron.saveConflictReloadFailed"
              : "cron.changedOnGatewayLoadFailed",
          ),
        );
      }
    }
    return false;
  }
}

async function reloadCronJobsSnapshot(state: CronState) {
  await Promise.all([
    loadCronJobsPage(state, { tableFilters: true, refresh: true }),
    loadCronStatus(state),
  ]);
}

export async function toggleCronJob(
  state: CronState,
  job: CronJob,
  enabled: boolean,
): Promise<boolean> {
  let updated = false;
  await withCronBusy(
    state,
    job,
    async (client, reportFeedback, isCurrent) => {
      updated = await updateCronJobDefinition(
        state,
        client,
        job,
        { enabled },
        "toggle",
        isCurrent,
        reportFeedback,
      );
      if (updated) {
        await reloadCronJobsSnapshot(state);
      }
    },
    "toggle",
  );
  return updated;
}

export async function switchCronJobToScript(state: CronState, job: CronJob, script: string) {
  await withCronBusy(state, job, async (client, reportFeedback, isCurrent) => {
    const patch = { payload: buildCronScriptSwitchPayload(job.payload, script) };
    if (
      await updateCronJobDefinition(state, client, job, patch, "save", isCurrent, reportFeedback)
    ) {
      await Promise.all([reloadCronJobsSnapshot(state), loadCronRuns(state)]);
    }
  });
}

export async function runCronJob(
  state: CronState,
  jobId: string,
  onStartTimeout?: (message: string) => void,
) {
  const job =
    state.cronEditingJob?.id === jobId
      ? state.cronEditingJob
      : (state.cronJobs.find((candidate) => candidate.id === jobId) ?? { id: jobId, name: jobId });
  return withCronBusy(state, job, async (client, reportFeedback, isCurrent) => {
    let result: CronRunResult;
    try {
      result = await client.request<CronRunResult>("cron.run", { id: jobId, mode: "force" });
    } catch (error) {
      if (
        onStartTimeout &&
        isGatewayProtocolResponseError(error) &&
        error.gatewayCode === ErrorCodes.UNAVAILABLE &&
        error.retryable &&
        isRecord(error.details) &&
        error.details.reason === "request-start-timeout"
      ) {
        reportFeedback(formatUiError(error), onStartTimeout);
        return;
      }
      throw error;
    }
    if (!isCurrent()) {
      return;
    }
    if (!result.ok || ("ran" in result && !result.ran)) {
      reportFeedback(
        cronRunNotStartedMessage(result),
        isCronRunNotStartedNotice(result) ? "cronNotice" : "cronError",
      );
      if ("reason" in result && result.reason === "invalid-spec") {
        await loadCronRuns(state);
      }
      return;
    }
    await loadCronRuns(state);
    if ("enqueued" in result && result.enqueued) {
      reportFeedback(t("cron.runQueued", { runId: result.runId }), "cronNotice");
    }
  });
}

export async function removeCronJob(state: CronState, job: CronJob) {
  await withCronBusy(state, job, async (client, _reportFeedback, isCurrent) => {
    await client.request("cron.remove", { id: job.id });
    if (!isCurrent()) {
      return;
    }
    const previousLength = state.cronJobs.length;
    state.cronJobs = state.cronJobs.filter((candidate) => candidate.id !== job.id);
    if (state.cronJobs.length !== previousLength) {
      state.cronJobsTotal = Math.max(0, state.cronJobsTotal - 1);
    }
    if (state.cronEditingJob?.id === job.id) {
      clearCronEditState(state);
    }
    if (state.cronRunsJobId === job.id) {
      state.cronRunsJobId = null;
      clearCronRunsPage(state);
    }
    await reloadCronJobsSnapshot(state);
  });
}

export function invalidateCronRefresh(state: CronState) {
  retireCronStatusRequest(state);
  retireCronRunsRequest(state);
  retireCronJobsRequest(state);
  state.cronJobsReloadPending = false;
  state.cronJobsReloadPendingTableFilters = false;
}

export function invalidateCronMutation(state: CronState) {
  state.cronMutations = new Map();
  state.cronActionFeedback.clear();
}

function setCronEditState(state: CronState, job: CronJob, form: CronFormState, edited = false) {
  retireCronSelectedJobRead(state);
  if (!state.cronMutations.size && state.cronEditingJob?.id !== job.id) {
    state.cronActionFeedback.clear();
  }
  state.cronError = null;
  state.cronNotice = null;
  state.cronEditingJob = job;
  state.cronCloningJob = null;
  state.cronRunsJobId = job.id;
  state.cronForm = form;
  state.cronFormEdited = edited;
  state.cronFieldErrors = validateCronForm(form, state.cronEditingJob);
}

export function startCronEdit(state: CronState, job: CronJob) {
  setCronEditState(state, job, jobToForm(job, state.cronForm));
}

function buildCloneName(name: string, existingNames: Set<string>) {
  const base = name.trim() || "Job";
  for (let index = 1; index < 1000; index += 1) {
    const next = index === 1 ? `${base} copy` : `${base} copy ${index}`;
    if (!existingNames.has(normalizeLowercaseStringOrEmpty(next))) {
      return next;
    }
  }
  return `${base} copy ${Date.now()}`;
}

export function startCronClone(state: CronState, job: CronJob) {
  clearCronEditState(state);
  state.cronCloningJob = job;
  state.cronRunsJobId = job.id;
  const existingNames = new Set(
    state.cronJobs.map((entry) => normalizeLowercaseStringOrEmpty(entry.name)),
  );
  const cloned = jobToForm(job, state.cronForm);
  cloned.name = buildCloneName(job.name, existingNames);
  if (cloned.payloadKind === "script") {
    cloned.enabled = false;
  } else if (cloned.payloadKind === "command") {
    cloned.payloadLocked = false;
    cloned.payloadKind = DEFAULT_CRON_FORM.payloadKind;
    cloned.payloadText = "";
  }
  state.cronForm = normalizeCronFormState(cloned, { payloadKind: cloned.payloadKind });
  state.cronFieldErrors = validateCronForm(state.cronForm);
}

export function cancelCronEdit(state: CronState, agentId: string | null) {
  clearCronEditState(state);
  resetCronFormToDefaults(state, agentId);
}
