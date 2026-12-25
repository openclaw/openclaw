import { createSignal, onSettled } from "solid-js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { CronReviewOffer } from "../../../../src/cron/review/review.js";
import { cronRunEntryMatchesLink } from "../../../../src/cron/run-link.js";
import type { CronJob, CronRunLogEntry } from "../../api/types.ts";
import { routeIdFromPath } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess, readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { confirmCronJobRemoval } from "../../components/confirm-cron-job-removal.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { watchAgentScope } from "../../lib/agents/index.ts";
import { createChannelCapability } from "../../lib/channels/index.ts";
import { currentDisplayConfig } from "../../lib/config/config-state-model.ts";
import { retainCronTransferDraft } from "../../lib/cron/editor-status.ts";
import { cronFormTarget, hasCronFormErrors, validateCronForm } from "../../lib/cron/form.ts";
import {
  canManageCronJob,
  canAcceptCronTransfer,
  isSharedCronOwnerConnection,
  retireCronViewerActions,
  canExecuteCronJob,
} from "../../lib/cron/human-owner.ts";
import {
  acceptCronHandoff,
  addCronJob,
  cancelCronEdit,
  createInitialCronState,
  invalidateCronMutation,
  invalidateCronRefresh,
  isCronMutationBlocked,
  loadCronJobsPage,
  removeCronJob,
  runCronJob,
  startCronClone,
  startCronEdit,
  applyCronReviewOffer,
  toggleCronJob,
} from "../../lib/cron/index.ts";
import { isCronInventoryInvalidation } from "../../lib/cron/inventory-connection.ts";
import { validateCronModelThinkingSelection } from "../../lib/cron/model-thinking-validation.ts";
import { automationRecovery } from "../../lib/cron/reset-recovery.ts";
import {
  loadCronRuns,
  retryCronRuns,
  selectCronRunsForJob,
  updateCronRunsFilter,
} from "../../lib/cron/runs.ts";
import type { CronFormState, CronState } from "../../lib/cron/types.ts";
import { isGatewayAvailable } from "../../lib/gateway-availability.ts";
import {
  createGatewayConnectionLifecycle,
  type GatewayConnectionScope,
} from "../../lib/gateway-connection-lifecycle.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { profileDirectory } from "../../lib/profile-directory.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { projectOwner, projectMutableSource } from "../../lib/reactive/projection.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { rememberSectionLocation } from "../../lib/section-navigation.ts";
import { showToast } from "../../lib/toast.ts";
import { createCronPresentation, resolveCronModelAgentId } from "./cron-page-presentation.ts";
import { createDeliveryConversations, requiresDirectoryReload } from "./delivery-conversations.ts";
import { createCronEventEditor } from "./event-editor.ts";
import { resolveCronEventPatch, validateCronEventSelection } from "./event-source.ts";
import * as cronRoute from "./route-model.ts";

registerEnglishCatalog(registerCronEnglish);

type CronDetailTab = "settings" | "history";

export function createCronPage(context: () => ApplicationContext, host: () => HTMLElement) {
  let routeSearch = "";
  let cron = createInitialCronState();
  let editorChannelState: CronState | undefined;
  const [activityOpen, setActivityOpen] = createSignal(false);
  const [detailTab, setDetailTab] = createSignal<CronDetailTab>("history");
  const readingHistory = () => detailTab() === "history";
  let active = false;
  const cleanups: Array<() => void> = [];
  const gateway = createGatewayConnectionLifecycle({ client: null, phase: "stopped" });
  let boundContext: ApplicationContext | null = null;
  let gatewayAvailable = false;
  const projection = projectMutableSource(null, () => cron);
  const presentation = createCronPresentation({
    currentState: () => cron,
    readState: projection.read,
    connection: gateway,
    context,
    active: () => active,
    readingJob: readingHistory,
    modelAgentId: resolveModelAgentId,
    publish: publishCronState,
  });
  const agents = projectOwner(context().agents, (source) => source.state);
  const channels = projectOwner(
    context().acquireChannels(createChannelCapability),
    (source) => source.state,
  );
  const runtimeConfig = projectOwner(context().runtimeConfig, (source) => source.state);
  const routeSelection = cronRoute.createCronRouteSelection();
  let pendingRunScroll = false;
  const runRows = new Map<HTMLElement, () => CronRunLogEntry>();
  const canCreateCron = () => readGatewayOperatorAccess(context().gateway.snapshot).canAdmin;
  const canManageJob = (job: CronJob): boolean => {
    const selected = cron.cronEditingJob;
    return canManageCronJob(
      context().gateway,
      selected?.id === job.id && selected.configRevision === job.configRevision ? selected : job,
    );
  };
  let sharedOwner: boolean | "checking" | "unavailable" | undefined;
  function checkTransferRecipient(job: CronJob | null) {
    const scope = gateway.capture();
    if (
      !scope ||
      sharedOwner !== undefined ||
      job?.pendingOwnerProfileId !== GATEWAY_OWNER_PROFILE_ID ||
      !job.configRevision ||
      job.canAcceptTransfer !== undefined ||
      !canCreateCron() ||
      context().gateway.snapshot.selfUser?.identity?.id !== GATEWAY_OWNER_PROFILE_ID
    ) {
      return;
    }
    sharedOwner = "checking";
    void isSharedCronOwnerConnection(scope.client)
      .catch(() => "unavailable" as const)
      .then((verified) => {
        if (gateway.isCurrent(scope)) {
          sharedOwner = verified;
          publish();
        }
      });
  }
  const canManageCron = (): boolean =>
    cron.cronEditingJob ? canManageJob(cron.cronEditingJob) : canCreateCron();
  let draftAccountCheck:
    | { job: CronJob; target: string; scope: GatewayConnectionScope; allowed: boolean }
    | undefined;
  function draftAccountTarget(job: CronJob) {
    if (!cron.cronFormEdited || !isEditorOpen()) {
      return undefined;
    }
    const target = cronFormTarget(cron.cronForm, job);
    const agentId = target.agentId === undefined ? job.agentId : (target.agentId ?? undefined);
    const sessionKey =
      target.sessionKey === undefined ? job.sessionKey : (target.sessionKey ?? undefined);
    return agentId !== job.agentId ||
      sessionKey !== job.sessionKey ||
      target.sessionTarget !== job.sessionTarget
      ? target
      : undefined;
  }
  function syncDraftAccount(job: CronJob | null) {
    const scope = gateway.capture();
    const target =
      job?.configRevision && job.canUseOwnAccount !== undefined && canManageJob(job)
        ? draftAccountTarget(job)
        : undefined;
    if (!scope || !job || !target || cron.cronTransferConflict) {
      draftAccountCheck = undefined;
      return;
    }
    const key = JSON.stringify(target);
    if (
      draftAccountCheck?.job === job &&
      draftAccountCheck.target === key &&
      gateway.isCurrent(draftAccountCheck.scope)
    ) {
      return;
    }
    const check = { job, target: key, scope, allowed: false };
    draftAccountCheck = check;
    void scope.client
      .request<CronJob>("cron.get", { id: job.id, accountTarget: target })
      .then(
        (fresh) =>
          fresh?.id === job.id &&
          fresh.configRevision === job.configRevision &&
          fresh.canManage === true &&
          fresh.canUseOwnAccount === true,
        () => false,
      )
      .then((allowed) => {
        if (draftAccountCheck === check && gateway.isCurrent(scope)) {
          check.allowed = allowed;
          publish();
        }
      });
  }
  const canUseOwnAccount = (): boolean => {
    const job = cron.cronEditingJob;
    if (!job?.configRevision || !canManageJob(job) || cron.cronTransferConflict) {
      return false;
    }
    const target = draftAccountTarget(job);
    return target
      ? Boolean(
          draftAccountCheck?.job === job &&
          draftAccountCheck.target === JSON.stringify(target) &&
          gateway.isCurrent(draftAccountCheck.scope) &&
          draftAccountCheck.allowed,
        )
      : job.canUseOwnAccount === true;
  };
  const deliveryDirectory = createDeliveryConversations({
    context,
    resolveAgentId: (form) => resolveModelAgentId(cron, form),
    currentCronState: () => cron,
    canManage: canManageCron,
    captureConnection: () => gateway.capture(),
    isCurrentConnection: (scope) => gateway.isCurrent(scope),
  });
  const attached = () => active && host().isConnected;
  const eventSource = createCronEventEditor({
    currentCronState: () => cron,
    context,
    canManage: canManageCron,
    isConnected: attached,
    captureConnection: () => gateway.capture(),
    isCurrentConnection: (scope) => gateway.isCurrent(scope),
    notify: publish,
  });
  const safetyRefresh = useVisiblePoll(600_000, () => ensureInitialData(true));
  const observeAgentScope = watchAgentScope((scopeId, intentChanged) => {
    if (!intentChanged) {
      cron.cronAgentId = scopeId;
      void refreshCron();
      if ((cron.cronEditingJob || cron.cronCreateOpen) && !cron.cronForm.agentId.trim()) {
        void deliveryDirectory.load();
      }
      publish();
      return;
    }
    routeSelection.target = null;
    resetGatewayState(context().gateway.snapshot);
    cron.cronAgentId = scopeId;
    setDetailTab("history");
    ensureInitialData();
    publish();
  });
  function bindContext() {
    cleanups.splice(0).forEach((stop) => stop());
    const currentContext = context();
    let location = currentContext.router.getState().location;
    cleanups.push(
      currentContext.router.subscribe((state) => {
        if (state.location !== location) {
          location = state.location;
          presentation.retire();
        }
      }),
    );
    const sourceChanged = boundContext !== null && boundContext.gateway !== currentContext.gateway;
    let first = boundContext === null || sourceChanged;
    boundContext = currentContext;
    agents.replaceSource(currentContext.agents);
    channels.replaceSource(currentContext.acquireChannels(createChannelCapability));
    runtimeConfig.replaceSource(currentContext.runtimeConfig);
    if (sourceChanged) {
      gateway.invalidate();
      sharedOwner = undefined;
    }
    let viewer = currentContext.gateway.snapshot;
    const applySnapshot = () => {
      if (!active || context() !== currentContext) {
        return;
      }
      const snapshot = currentContext.gateway.snapshot;
      const previousConnected = gateway.capture() !== null;
      const presentationChanged = routeSelection.bind(currentContext.gateway);
      const identityChanged =
        viewer.selfUser?.id !== snapshot.selfUser?.id ||
        viewer.selfUser?.identity?.type !== snapshot.selfUser?.identity?.type ||
        viewer.selfUser?.identity?.id !== snapshot.selfUser?.identity?.id ||
        viewer.hello !== snapshot.hello;
      viewer = snapshot;
      const changed = gateway.transition(snapshot) || presentationChanged || identityChanged;
      if (presentationChanged || identityChanged) {
        gateway.invalidate();
      }
      const nextAvailable = isGatewayAvailable(snapshot);
      if (changed) {
        invalidateCronMutation(cron);
        sharedOwner = undefined;
        const retireViewer = (job: CronJob) => ({
          ...retireCronViewerActions(job),
          canManage: undefined,
        });
        cron.cronJobs = cron.cronJobs.map(retireViewer);
        retainCronTransferDraft(cron, null);
        if (cron.cronEditingJob) {
          cron.cronEditingJob = retireViewer(cron.cronEditingJob);
        }
      }
      if (first || presentationChanged || cron.client !== snapshot.client) {
        resetGatewayState(snapshot);
      } else if (changed) {
        presentation.retire();
        invalidateCronRefresh(cron);
        cron.client = snapshot.client;
        cron.connected = snapshot.phase === "connected";
        if (!cron.cronEditingJob && !cron.cronCreateOpen) {
          routeSelection.requested = false;
        }
      }
      if (snapshot.phase === "connected" && !canManageCron()) {
        deliveryDirectory.clear();
      }
      if (snapshot.phase === "connected" && !hasOperatorReadAccess(snapshot.hello?.auth ?? null)) {
        resetGatewayState(snapshot);
        cron.cronJobsError = formatMissingOperatorReadScopeMessage("scheduled tasks");
      }
      if (snapshot.phase === "connected" && (first || changed)) {
        ensureInitialData(true);
      } else if (!first && !gatewayAvailable && nextAvailable && previousConnected) {
        ensureInitialData(true);
      }
      first = false;
      gatewayAvailable = nextAvailable;
      publish();
    };
    cleanups.push(currentContext.gateway.subscribe(applySnapshot));
    applySnapshot();
    cleanups.push(
      observeAgentScope(currentContext.agentSelection),
      currentContext.agents.subscribe(() => ensureEditorCatalog()),
      currentContext.runtimeConfig.subscribe(() => ensureEditorCatalog()),
      currentContext.gateway.subscribeEvents((event) => {
        if (
          active &&
          context() === currentContext &&
          (event.event === "cron" || isCronInventoryInvalidation(event))
        ) {
          void refreshCron({
            coalesce: true,
            event: event.event === "cron" ? event.payload : undefined,
          });
        }
      }),
    );
  }

  onSettled(() => {
    active = true;
    bindContext();
    queueMicrotask(() => {
      if (active && !cron.cronStatus && !cron.cronLoading) {
        ensureInitialData();
      }
    });
    safetyRefresh.start();
    return () => {
      active = false;
      presentation.dispose();
      safetyRefresh.stop();
      cleanups.splice(0).forEach((stop) => stop());
      gateway.dispose();
      invalidateCronRefresh(cron);
    };
  });

  function publish() {
    if (!active) {
      return;
    }
    if (boundContext !== context()) {
      bindContext();
    }
    preparePanel();
    eventSource.sync();
    const opened = cron.cronEditingJob;
    checkTransferRecipient(opened);
    syncDraftAccount(opened);
    const resultAtMs = opened?.state.lastMeaningfulResult?.atMs;
    if (opened && resultAtMs !== undefined) {
      context().sidebarAttention.markAutomationResultRead(opened.id, resultAtMs);
    }
    projection.publish();
    onSettled(() => {
      if (active) {
        ensureEditorSources();
        afterRender();
      }
    });
  }

  function resetGatewayState(snapshot: ApplicationContext["gateway"]["snapshot"]) {
    presentation.retire();
    presentation.resetModels();
    eventSource.reset();
    invalidateCronRefresh(cron);
    const connected = snapshot.phase === "connected";
    const nextCron = createInitialCronState({
      client: snapshot.client,
      connected,
    });
    nextCron.canRefresh = () => canRefreshCron(nextCron);
    nextCron.canExecuteJob = (job) => canExecuteCronJob(context().gateway, job);
    nextCron.onActionError = (message) => {
      if (active && cron === nextCron) {
        showToast({ severity: "error", message });
      }
    };
    nextCron.canRefreshRuns = () =>
      nextCron.cronEditingJob ? readingHistory() : !nextCron.cronCreateOpen && activityOpen();
    cron = nextCron;
    routeSelection.requested = false;
    cron.cronAgentId = context().agentSelection.state.scopeId;
    deliveryDirectory.retireEditor();
  }

  function canRefreshCron(current: CronState = cron) {
    return (
      attached() &&
      cron === current &&
      isGatewayAvailable(context().gateway.snapshot) &&
      hasOperatorReadAccess(context().gateway.snapshot.hello?.auth ?? null) &&
      document.visibilityState !== "hidden"
    );
  }

  function ensureInitialData(forceRefresh = false) {
    if (!canRefreshCron() || !cron.connected || !cron.client) {
      return;
    }
    const current = cron;
    void profileDirectory(context().gateway)
      .load(forceRefresh)
      .then(() => {
        if (canRefreshCron(current)) {
          publish();
        }
      });
    if (!context().agents.state.agentsList && !context().agents.state.agentsLoading) {
      void context()
        .agents.ensureList()
        .then(() => ensureEditorSources());
    }
    if (forceRefresh || (!cron.cronStatus && !cron.cronLoading)) {
      void refreshCron({ coalesce: true, refresh: forceRefresh });
    }
    onSettled(() => ensureEditorSources(forceRefresh));
  }

  function resolveModelAgentId(state: CronState, form = state.cronForm) {
    return resolveCronModelAgentId(
      form,
      currentDisplayConfig(runtimeConfig.read()),
      agents.read().agentsList,
    );
  }

  const isEditorOpen = () =>
    cron.cronCreateOpen || (Boolean(cron.cronEditingJob) && !readingHistory());
  const canReadEditorSources = () =>
    isEditorOpen() && canRefreshCron() && cron.connected && Boolean(cron.client);

  function ensureEditorSources(forceRefresh = false) {
    if (active && !isEditorOpen()) {
      editorChannelState = undefined;
      presentation.resetModels();
    }
    if (!canReadEditorSources()) {
      return;
    }
    if (cron.cronCreateOpen && canCreateCron()) {
      void context().runtimeConfig.ensureLoaded();
    }
    if (editorChannelState !== cron || forceRefresh) {
      editorChannelState = cron;
      void context().acquireChannels(createChannelCapability).refresh(false);
    }
    presentation.ensureModels(cron, forceRefresh);
  }

  function ensureEditorCatalog() {
    if (canReadEditorSources()) {
      presentation.ensureModels(cron, false);
    }
  }

  function publishCronState(cronState: CronState = cron) {
    if (cron === cronState) {
      publish();
    }
  }

  let lastPanelKey: string | null = null;

  function setRouteSearch(search: string) {
    if (search === routeSearch) {
      return;
    }
    presentation.retire();
    routeSearch = search;
    if (search === "?paused") {
      onSettled(() => automationRecovery(context().gateway).review());
    }
    const routeData = cronRoute.resolveCronRouteData(search);
    const job = cron.cronEditingJob;
    if (job && routeData.jobId === job.id && !routeData.clone) {
      const leavingSettings = routeSelection.target?.settings && !routeData.settings;
      selectJob(job, routeData.settings ? cron.cronRunsRunId : routeData.runId, routeData.settings);
      if (leavingSettings) {
        onSettled(() => {
          if (readingHistory()) {
            void presentation.refreshStatus({ coalesce: true });
          }
        });
      }
      return;
    }
    cron.cronActionFeedback.clear();
    cron.cronError = null;
    cron.cronNotice = null;
    if (routeData.jobId) {
      resetEditor(false);
      selectCronRunsForJob(cron, null);
    }
    setActivityOpen(Boolean(routeData.activity));
    setDetailTab("history");
    routeSelection.target = routeData.jobId ? routeData : null;
    routeSelection.requested = false;
    cron.cronRunsRunId = null;
    pendingRunScroll = false;
    publish();
    if (routeData.activity) {
      onSettled(() => void presentation.runTask(loadCronRuns));
    }
  }

  function preparePanel() {
    const editingJobId = cron.cronEditingJob?.id ?? null;
    const mode = editingJobId ? "job" : cron.cronCreateOpen ? "create" : "overview";
    const panelKey = `${mode}:${editingJobId ?? ""}`;
    if (panelKey !== lastPanelKey) {
      presentation.retire();
      lastPanelKey = panelKey;
      setDetailTab(cronRoute.resolveCronDetailTab(cron.cronEditingJob, routeSelection.target));
      const scroller = host().closest(".content");
      if (scroller instanceof HTMLElement && typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: 0 });
      }
    }
  }

  function afterRender() {
    const routeData = routeSelection.target;
    const client = cron.client;
    if (routeData?.jobId && client && cron.connected && !routeSelection.requested) {
      const connectionScope = gateway.capture();
      void presentation.runTask((current) =>
        routeSelection.resolve(
          current,
          () =>
            active &&
            host().isConnected &&
            cron === current &&
            connectionScope !== null &&
            gateway.isCurrent(connectionScope),
          (job, runId) => {
            if (routeData.clone && canCreateCron() && canManageJob(job)) {
              cloneJob(job);
            } else {
              selectJob(job, runId, routeData.settings);
            }
          },
        ),
      );
    }
    const runId = cron.cronRunsRunId;
    if (pendingRunScroll && runId) {
      const row = [...runRows].find(([, entry]) => cronRunEntryMatchesLink(runId, entry()));
      if (row) {
        row[0].scrollIntoView?.({ block: "nearest" });
        pendingRunScroll = false;
      }
    }
  }

  async function refreshCron(
    options: { coalesce?: boolean; event?: unknown; refresh?: boolean } = {},
  ) {
    const accountCheck = draftAccountCheck;
    if (sharedOwner === "unavailable" && !options.event) {
      sharedOwner = undefined;
    }
    onSettled(() => void presentation.runTask((current) => loadCronRuns(current, options)));
    await Promise.all([
      presentation.refreshStatus(options),
      presentation.runTask((state) => loadCronJobsPage(state, { ...options, tableFilters: true })),
    ]);
    if (accountCheck && draftAccountCheck === accountCheck) {
      draftAccountCheck = undefined;
      publish();
    }
  }

  function toggle(job: CronJob, enabled: boolean): void {
    const view = presentation.capture();
    if (
      !presentation.isCurrent(view) ||
      !canManageJob(job) ||
      !cron.connected ||
      !cron.client ||
      isCronMutationBlocked(cron, job.id)
    ) {
      return;
    }
    const selected =
      cron.cronEditingJob?.id === job.id
        ? cron.cronEditingJob
        : cron.cronJobs.find((entry) => entry.id === job.id);
    if (
      !selected ||
      !canManageJob(selected) ||
      (enabled && !canExecuteCronJob(context().gateway, selected, "resume"))
    ) {
      return;
    }
    const scope = gateway.capture();
    const editorGeneration = deliveryDirectory.generation;
    const pending = presentation.runTask(async (state) => {
      await toggleCronJob(state, selected, enabled);
      deliveryDirectory.reconcileRoute(state, scope, editorGeneration);
    });
    void presentation.mutate(view, pending);
  }

  function runCronAdminTask<T>(
    job: CronJob,
    task: (cronState: CronState) => Promise<T>,
    action?: "run",
  ): void {
    const current = cron.cronJobs.find((entry) => entry.id === job.id) ?? cron.cronEditingJob;
    if (
      !current ||
      current.id !== job.id ||
      !canManageJob(current) ||
      !canExecuteCronJob(context().gateway, current, action)
    ) {
      return;
    }
    void presentation.runTask(task);
  }

  function patchForm(patch: Partial<CronFormState>) {
    if (!canManageCron()) {
      return;
    }
    const current = cron.cronForm;
    const next = deliveryDirectory.resolveEditorForm(
      current,
      resolveCronEventPatch(current, patch),
    );
    cron.cronForm = next;
    if (cron.cronEditingJob) {
      cron.cronFormEdited = true;
    }
    cron.cronFieldErrors = validateCronForm(cron.cronForm, cron.cronEditingJob);
    if (requiresDirectoryReload(current, next)) {
      void deliveryDirectory.load();
    }
    publishCronState();
    if (
      current.agentId !== next.agentId ||
      current.clearAgent !== next.clearAgent ||
      current.sessionKey !== next.sessionKey
    ) {
      ensureEditorCatalog();
    }
  }

  function selectJob(job: CronJob, runId: string | null = null, settings?: true) {
    if (sharedOwner === "unavailable") {
      sharedOwner = undefined;
    }
    routeSelection.select(job.id, runId, settings);
    pendingRunScroll = Boolean(runId);
    setDetailTab(cronRoute.resolveCronDetailTab(job, routeSelection.target));
    cron.cronCreateOpen = false;
    if (cron.cronEditingJob !== job) {
      startCronEdit(cron, job);
      deliveryDirectory.openEditor();
    }
    selectCronRunsForJob(cron, job.id, runId);
    publishCronState();
    onSettled(() => void presentation.runTask(loadCronRuns));
  }

  function resetEditor(createOpen: boolean) {
    routeSelection.target = null;
    eventSource.reset();
    deliveryDirectory.retireEditor();
    cancelCronEdit(cron, context().agentSelection.state.selectedId);
    cron.cronCreateOpen = createOpen;
    const identity = context().gateway.snapshot.selfUser?.identity;
    cron.cronForm.ownerProfileId = identity?.type === "profile" ? identity.id : "";
  }

  function openCreate(patch?: Partial<CronFormState>) {
    if (!canCreateCron()) {
      return;
    }
    resetEditor(true);
    if (patch) {
      patchForm(patch);
      return;
    }
    publishCronState();
  }

  function cloneJob(job: CronJob) {
    if (!canCreateCron()) {
      return;
    }
    routeSelection.target = null;
    startCronClone(cron, job);
    const identity = context().gateway.snapshot.selfUser?.identity;
    cron.cronForm.ownerProfileId = identity?.type === "profile" ? identity.id : "";
    cron.cronCreateOpen = true;
    deliveryDirectory.openEditor();
    publishCronState();
  }

  async function removeJob(job: CronJob) {
    const view = presentation.capture();
    const currentContext = context();
    const cronState = cron;
    const connectionScope = gateway.capture();
    const selectedJob =
      cronState.cronEditingJob?.id === job.id
        ? cronState.cronEditingJob
        : cronState.cronJobs.find(
            (entry) => entry.id === job.id && entry.updatedAtMs === job.updatedAtMs,
          );
    if (!presentation.isCurrent(view) || !connectionScope || !canManageJob(job) || !selectedJob) {
      return;
    }
    const selectedJobId = selectedJob.id;
    const selectedJobRevision = selectedJob.updatedAtMs;
    const confirmed = await confirmCronJobRemoval(selectedJob);
    const currentJob =
      cronState.cronEditingJob?.id === selectedJobId
        ? cronState.cronEditingJob
        : cronState.cronJobs.find((entry) => entry.id === selectedJobId);
    if (
      !confirmed ||
      context() !== currentContext ||
      cron !== cronState ||
      !gateway.isCurrent(connectionScope) ||
      !currentJob ||
      !canManageJob(currentJob) ||
      currentJob.updatedAtMs !== selectedJobRevision
    ) {
      return;
    }
    const editorGeneration = deliveryDirectory.generation;
    const pending = presentation.runTask(async (current) => {
      const editorOwnedDiscovery = current.cronEditingJob?.id === selectedJobId;
      await removeCronJob(current, currentJob);
      if (editorOwnedDiscovery && current.cronEditingJob?.id !== selectedJobId) {
        if (current === cron && routeSelection.target?.jobId === selectedJobId) {
          routeSelection.target = null;
          const { pathname, search } = window.location;
          if (
            active &&
            gateway.isCurrent(connectionScope) &&
            routeIdFromPath(pathname, currentContext.basePath) === "cron" &&
            cronRoute.resolveCronRouteData(search).jobId === selectedJobId
          ) {
            rememberSectionLocation(currentContext.gateway, "automations", null);
            currentContext.replace("cron", { search: "" });
          }
        }
        deliveryDirectory.retireExitedEditor(current, connectionScope, editorGeneration);
      }
      if (current.cronRunsScope === "job" && current.cronRunsJobId === null) {
        selectCronRunsForJob(current, null);
        await loadCronRuns(current);
      }
    });
    await presentation.mutate(view, pending);
  }

  function closePanel() {
    resetEditor(false);
    selectCronRunsForJob(cron, null);
    publishCronState();
    onSettled(() => void presentation.runTask(loadCronRuns));
  }

  function submitForm(executionAccount?: "self"): void {
    const view = presentation.capture();
    if (
      !presentation.isCurrent(view) ||
      !canManageCron() ||
      (executionAccount && !canUseOwnAccount()) ||
      cron.cronTransferConflict !== undefined
    ) {
      return;
    }
    eventSource.sync();
    const source = eventSource.view;
    if (source.loading) {
      return;
    }
    const eventErrors = validateCronEventSelection(cron.cronForm, source);
    const persistedPayload = cron.cronEditingJob?.payload;
    const modelErrors = validateCronModelThinkingSelection(
      cron.cronForm,
      presentation.modelCatalog(),
      persistedPayload?.kind === "agentTurn"
        ? { model: persistedPayload.model, thinking: persistedPayload.thinking }
        : undefined,
    );
    if (hasCronFormErrors(eventErrors) || hasCronFormErrors(modelErrors)) {
      cron.cronFieldErrors = validateCronForm(cron.cronForm, cron.cronEditingJob);
      publishCronState();
      return;
    }
    const connectionScope = gateway.capture();
    const editorGeneration = deliveryDirectory.generation;
    const pending = presentation.runTask(async (cronState) => {
      const editing = Boolean(cronState.cronEditingJob);
      const editedJobId = cronState.cronEditingJob?.id;
      const result = await addCronJob(cronState, executionAccount);
      if (!result.saved) {
        deliveryDirectory.reconcileRoute(cronState, connectionScope, editorGeneration);
        return;
      }
      const stillEditing = editing || Boolean(cronState.cronEditingJob);
      deliveryDirectory.afterSave(cronState, connectionScope, editorGeneration, stillEditing);
      if (editing) {
        if (
          cronState === cron &&
          cronState.cronEditingJob?.id === editedJobId &&
          deliveryDirectory.generation === editorGeneration &&
          connectionScope &&
          gateway.isCurrent(connectionScope)
        ) {
          cronRoute.closeJobSettings(context(), cronState);
        }
        return;
      }
      if (
        !cronState.cronEditingJob &&
        !cronState.cronCreateOpen &&
        cronState.cronRunsScope === "job"
      ) {
        selectCronRunsForJob(cronState, null);
        await loadCronRuns(cronState);
      }
    });
    void presentation.mutate(view, pending);
  }

  const actions = {
    onOpenJobSettings: (job: CronJob) =>
      context().navigate("cron", { search: `?job=${encodeURIComponent(job.id)}&tab=settings` }),
    onCancelEdit: () => {
      const conflict = cron.cronTransferConflict;
      if (conflict?.status === "missing") {
        closePanel();
        rememberSectionLocation(context().gateway, "automations", null);
        context().replace("cron", { search: "" });
        return;
      }
      if (conflict?.status === "unavailable") {
        void presentation.refreshStatus({});
        return;
      }
      const current = conflict?.job;
      const job = current ?? cron.cronEditingJob;
      if (job && (current || canManageJob(job))) {
        startCronEdit(cron, job);
        deliveryDirectory.reconcileRoute(cron, gateway.capture(), deliveryDirectory.generation);
        publishCronState();
      }
      if (!current) {
        cronRoute.closeJobSettings(context(), cron);
      }
    },
    onFormChange: patchForm,
    onRefresh: () => {
      onSettled(() => ensureEditorSources(true));
      return refreshCron({ refresh: true });
    },
    onSubmit: () => submitForm(),
    get onSaveUsingOwnAccount() {
      return canUseOwnAccount() ? () => submitForm("self") : undefined;
    },
    get onAcceptTransfer() {
      const selected = cron.cronEditingJob;
      if (
        cron.cronTransferConflict !== undefined ||
        !selected ||
        !canAcceptCronTransfer(context().gateway, selected, sharedOwner === true)
      ) {
        return undefined;
      }
      return (job: CronJob) => {
        const identity = context().gateway.snapshot.selfUser?.identity;
        if (
          job !== cron.cronEditingJob ||
          cron.cronTransferConflict !== undefined ||
          identity?.type !== "profile" ||
          !canAcceptCronTransfer(context().gateway, job, sharedOwner === true)
        ) {
          return;
        }
        const view = presentation.capture();
        void presentation
          .runTask((c) => acceptCronHandoff(c, job, identity.id))
          .catch((err: unknown) => presentation.reportError(view, err));
      };
    },
    get onAuthorizeOwnerExecution() {
      const selected = cron.cronEditingJob;
      const canAuthorize = (job: CronJob | null) => {
        const identity = context().gateway.snapshot.selfUser?.identity;
        return Boolean(
          job?.configRevision &&
          job.pendingOwnerAuthorization?.canAuthorize &&
          identity?.type === "profile" &&
          cron.cronTransferConflict === undefined,
        );
      };
      if (!canAuthorize(selected)) {
        return undefined;
      }
      return (job: CronJob) => {
        if (job !== cron.cronEditingJob || !job.ownerProfileId || !canAuthorize(job)) {
          return;
        }
        const receiver = job.ownerProfileId;
        const view = presentation.capture();
        void presentation
          .runTask((c) => acceptCronHandoff(c, job, receiver, true))
          .catch((err: unknown) => presentation.reportError(view, err));
      };
    },
    onOpenCreate: openCreate,
    onClosePanel: closePanel,
    onClone: cloneJob,
    onToggle: (job: CronJob, enabled: boolean) => toggle(job, enabled),
    onRun: (job: CronJob) =>
      runCronAdminTask(job, (cronState) => runCronJob(cronState, job.id), "run"),
    onApplyReviewOffer: (job: CronJob, offer: CronReviewOffer) =>
      runCronAdminTask(job, (cronState) => applyCronReviewOffer(cronState, job, offer)),
    onRemove: (job: CronJob) => {
      const view = presentation.capture();
      return removeJob(job).catch((error: unknown) => presentation.reportError(view, error));
    },
    onLoadMoreRuns: () =>
      void presentation.runTask((cronState) => loadCronRuns(cronState, { append: true })),
    onRetryRuns: () => void presentation.runTask(retryCronRuns),
    onRunsFiltersChange: (patch: Parameters<typeof updateCronRunsFilter>[1]) => {
      if (patch.cronRunsRunId !== undefined && cron.cronEditingJob) {
        context().replace("cron", {
          search: cronRoute.cronJobHistorySearch(cron.cronEditingJob.id, patch.cronRunsRunId),
        });
        return;
      }
      void presentation.runTask(async (cronState) => {
        updateCronRunsFilter(cronState, patch);
        await loadCronRuns(cronState);
      });
    },
  };
  return {
    context,
    inventories: { agents, channels, runtimeConfig },
    cron: projection.read,
    getActionRetired: () => presentation.retired,
    reads: presentation.reads,
    canManageCron,
    canManageJob,
    canCreateCron,
    get sharedOwnerVerificationUnavailable() {
      return cron.cronEditingJob?.canAcceptTransfer === undefined && sharedOwner === "unavailable";
    },
    cronModelCatalog: presentation.modelCatalog,
    resolveModelAgentId,
    activityOpen,
    unresolvedJob: () => Boolean(routeSelection.target?.jobId && !cron.cronEditingJob),
    detailTab,
    actions,
    deliveryDirectory,
    eventSource,
    attached,
    revision: projection.revision,
    publish,
    setRouteSearch,
    selectJob,
    registerRun(this: void, element: HTMLElement, entry: () => CronRunLogEntry) {
      runRows.set(element, entry);
      afterRender();
      return () => runRows.delete(element);
    },
  };
}
