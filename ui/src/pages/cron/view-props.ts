import {
  normalizeSortedUniqueTrimmedStringList,
  normalizeUniqueTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";
import type { GatewayAgentRow } from "../../api/types.ts";
import { hasCronFormErrors } from "../../lib/cron/form.ts";
import { getCronFeedback, isCronMutationBlocked } from "../../lib/cron/index.ts";
import { validateCronModelThinkingSelection } from "../../lib/cron/model-thinking-validation.ts";
import { getCronRunsForDisplay, getCronRunsViewState } from "../../lib/cron/runs.ts";
import { resolveGatewayStatus } from "../../lib/gateway-status.ts";
import type { ModelCatalogPresentation } from "../../lib/model-catalog-store.ts";
import { presenceViewerLabel, profilePresenceViewer } from "../../lib/presence-users.ts";
import { profileDirectory } from "../../lib/profile-directory.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveTimezoneSuggestions } from "../../lib/timezone-suggestions.ts";
import type { createCronPage } from "./cron-page-state.ts";
import { validateCronEventSelection } from "./event-source.ts";
type CronModelSource = {
  catalog: ModelCatalogPresentation | undefined;
  agent: GatewayAgentRow | undefined;
};

export function buildCronViewProps(page: ReturnType<typeof createCronPage>) {
  const channels = page.inventories.channels.read();
  page.inventories.runtimeConfig.read();
  const cron = page.cron();
  const agentsList = page.inventories.agents.read().agentsList;
  let modelAgentId: string | undefined;
  let canLinkReport = false;
  let models: CronModelSource = { catalog: undefined, agent: undefined };
  let timezoneSuggestions: string[] = [];
  let accountSuggestions: string[] = [];
  let failureAlertToSuggestions: string[] = [];
  let deliveryToSuggestions: string[] = [];
  if (cron.cronCreateOpen || (cron.cronEditingJob && page.detailTab() !== "history")) {
    const conversations = page.deliveryDirectory.conversations;
    const accountId = page.cron().cronForm.deliveryAccountId.trim();
    const conversationTargets = accountId
      ? normalizeSortedUniqueTrimmedStringList(
          conversations
            .filter((conversation) => conversation.accountId === accountId)
            .map((conversation) => conversation.target),
        )
      : [];
    const channel = cron.cronForm.deliveryChannel.trim() || "last";
    modelAgentId = page.resolveModelAgentId(cron);
    canLinkReport = cron.cronCreateOpen && page.deliveryDirectory.canLinkReport(modelAgentId);
    models = {
      catalog: page.cronModelCatalog(),
      agent: agentsList?.agents.find((entry) => entry.id === modelAgentId),
    };
    const savedDeliveryTargets = normalizeSortedUniqueTrimmedStringList(
      cron.cronJobs.map((job) => job.delivery?.to),
    );
    const deliveryTargets = normalizeSortedUniqueTrimmedStringList([
      ...savedDeliveryTargets,
      ...(cron.cronForm.deliveryMode === "announce" ? conversationTargets : []),
    ]);
    accountSuggestions = normalizeUniqueTrimmedStringList(
      (channel === "last"
        ? Object.values(channels.channelsSnapshot?.channelAccounts ?? {}).flat()
        : (channels.channelsSnapshot?.channelAccounts?.[channel] ?? [])
      ).map((account) => account.accountId),
    );
    const forDeliveryMode = (targets: string[]) =>
      cron.cronForm.deliveryMode === "webhook"
        ? targets.filter((value) => /^https?:\/\//i.test(value))
        : targets;
    timezoneSuggestions = resolveTimezoneSuggestions(
      cron.cronJobs.map((job) => (job.schedule.kind === "cron" ? (job.schedule.tz ?? "") : "")),
    );
    failureAlertToSuggestions = forDeliveryMode(savedDeliveryTargets);
    deliveryToSuggestions = forDeliveryMode(deliveryTargets);
  }
  const canManage =
    cron.cronEditingJob || cron.cronCreateOpen
      ? page.canManageCron()
      : page.canCreateCron() || cron.cronJobs.some(page.canManageJob);
  const directory = profileDirectory(page.context().gateway);
  const selectedOwner = cron.cronForm.ownerProfileId;
  const profiles = directory.result?.profiles.filter((profile) => !profile.mergedInto) ?? [];
  const ownerOptions = profiles.map((profile) => ({
    value: profile.id,
    label: presenceViewerLabel(profilePresenceViewer(profile)),
  }));
  if (!selectedOwner || !profiles.some((profile) => profile.id === selectedOwner)) {
    ownerOptions.unshift({
      value: selectedOwner,
      label: selectedOwner || t("cron.form.ownerUnassigned"),
    });
  }
  const eventSource = page.eventSource.view;
  const persistedPayload = cron.cronEditingJob?.payload;
  const fieldErrors = {
    ...page.cron().cronFieldErrors,
    ...validateCronEventSelection(page.cron().cronForm, eventSource),
    ...validateCronModelThinkingSelection(
      page.cron().cronForm,
      models.catalog,
      persistedPayload?.kind === "agentTurn"
        ? { model: persistedPayload.model, thinking: persistedPayload.thinking }
        : undefined,
    ),
  };
  return {
    ...page.actions,
    attached: page.attached(),
    sharedOwnerVerificationUnavailable: page.sharedOwnerVerificationUnavailable,
    gateway: page.context().gateway,
    sessions: page.context().sessions,
    conversationAgentId: modelAgentId,
    canLinkReport,
    getActionRetired: page.getActionRetired,
    onRunMount: page.registerRun,
    listError: page.cron().cronJobsError,
    canManage,
    ownerOptions,
    connected: page.cron().connected,
    connectionStatus: resolveGatewayStatus(page.context().gateway.snapshot),
    status: page.cron().cronStatus,
    statusError: page.cron().cronStatusError,
    jobs: page.cron().cronJobs,
    jobsLoaded: page.cron().cronJobsSnapshotRevision !== null,
    reads: page.reads,
    editingJob: page.cron().cronEditingJob,
    transferConflict: cron.cronTransferConflict?.job,
    cloning: page.cron().cronCloningJob !== null,
    createOpen: page.cron().cronCreateOpen,
    activityOpen: page.activityOpen(),
    unresolvedJob: page.unresolvedJob(),
    detailTab: page.detailTab(),
    error: getCronFeedback(cron, "cronError") ?? page.deliveryDirectory.error,
    notice:
      cron.cronTransferConflict === undefined
        ? getCronFeedback(cron, "cronNotice")
        : t(
            {
              current: "cron.form.transferDraftChanged",
              unavailable: "cron.form.transferDraftUnavailable",
              missing: "cron.form.transferDraftMissing",
            }[cron.cronTransferConflict.status],
          ),
    busy: isCronMutationBlocked(cron, cron.cronEditingJob?.id ?? null),
    toggleSavingJobId:
      cron.cronEditingJob && cron.cronMutations.get(cron.cronEditingJob.id) === "toggle"
        ? cron.cronEditingJob.id
        : null,
    form: page.cron().cronForm,
    channels: channels.channelsSnapshot?.channelMeta?.length
      ? channels.channelsSnapshot.channelMeta.map((entry) => entry.id)
      : (channels.channelsSnapshot?.channelOrder ?? []),
    channelLabels: channels.channelsSnapshot?.channelLabels ?? {},
    channelMeta: channels.channelsSnapshot?.channelMeta ?? [],
    runs: getCronRunsForDisplay(cron),
    runsState: getCronRunsViewState(page.cron()),
    runsError: page.cron().cronRunsError,
    highlightedRunId: page.cron().cronRunsRunId,
    runsHasMore: page.cron().cronRunsHasMore,
    runsLoadingMore: page.cron().cronRunsLoadingMore,
    runsStatuses: page.cron().cronRunsStatuses,
    runsDeliveryStatuses: page.cron().cronRunsDeliveryStatuses,
    runsQuery: page.cron().cronRunsQuery,
    runsSortDir: page.cron().cronRunsSortDir,
    eventSource,
    fieldErrors,
    canSubmit:
      page.cron().connected &&
      cron.cronTransferConflict === undefined &&
      !eventSource.loading &&
      !hasCronFormErrors(fieldErrors),
    agentsList,
    models,
    timezoneSuggestions,
    deliveryToSuggestions,
    failureAlertToSuggestions,
    accountSuggestions,
  };
}
