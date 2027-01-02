import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { action, createMemo, createOptimisticStore, createSignal, onSettled } from "solid-js";
import type { ChannelsPairingListResult, ChannelsPairingRequest } from "../../api/types.ts";
import { openAgentMainChat, openDefaultAgentMainChat } from "../../app/agent-main-chat.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess, hasOperatorPairingAccess } from "../../app/operator-access.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { LearnMoreLink, SettingsPageHeader } from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import {
  createChannelCapability,
  reefDeclineApproval,
  resolveChannelConfigValue,
  resolveChannelPairingAuthSignature,
  type ChannelConfigEdit,
} from "../../lib/channels/index.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  resolveEditableSnapshotConfig,
} from "../../lib/config/config-state-model.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { GatewayPageBinding, type GatewayPageChange } from "../../lib/gateway-page-binding.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectChannels, projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { getLocale, t } from "../../lib/reactive/i18n.ts";
import { projectMutableSource, projectSource } from "../../lib/reactive/projection.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import { showToast } from "../../lib/toast.ts";
import {
  buildChannelConfigPatch,
  dropConflictingChannelConfigEdits,
  editChannelField,
  findChannelConfigConflicts,
  keptChannelEdits,
  rebaseChannelConfigEdits,
} from "./channel-config-draft.ts";
import { createChannelConfigNavigation } from "./channel-config-navigation.ts";
import { linkedChannel } from "./channel-link.ts";
import {
  formatPairingApprovalNotice,
  pairingLinkLabel,
  projectPairingPeople,
  readPairingLinkTargets,
} from "./pairing-link.ts";
import { createChannelPluginPresentation } from "./plugin-presentation-loader.ts";
import { ChannelsView, resolveChannelLabel, resolveChannelOrder } from "./view.tsx";
import type { ChannelPairingPrompt, ChannelSaveFeedback, ChannelsProps } from "./view.types.ts";
import { createWhatsAppSetupActions } from "./whatsapp-setup.tsx";
import { createChannelSetup } from "./wizard-setup.ts";

registerRouteSubtitlesEnglish();

const CHANNEL_PAIRING_POLL_INTERVAL_MS = 30_000;
const CHANNELS_DOCS_URL = "https://docs.openclaw.ai/channels";

export function ChannelsPage() {
  const context = useApplication();
  const channelCapability = context.acquireChannels(createChannelCapability);
  channelCapability.syncConfigEditsScope(gatewayPresentationScope(context.gateway).key);
  const [selectedChannel, setSelectedChannel] = createSignal<string | null>(
    channelCapability.takeConfigReview() ?? linkedChannel(context),
  );
  const [savingChannel, setSavingChannel] = createSignal<string | null>(null);
  const [savedChannel, setSavedChannel] = createSignal<string | null>(null);
  const [saveFeedback, setSaveFeedback] = createSignal<ChannelSaveFeedback | null>(null);
  let interruptedSave: { channelId: string; edits: readonly ChannelConfigEdit[] } | null = null;
  const [pairingChannelFilter, setPairingChannelFilter] = createSignal<string | null>(null);
  const [pairingAccountFilter, setPairingAccountFilter] = createSignal<string | null>(null);
  const [pairingNotice, setPairingNotice] = createSignal<string | null>(null);
  const operations: {
    prompt: ChannelPairingPrompt | null;
    checkingPairing: boolean;
  } = { prompt: null, checkingPairing: false };
  let publishOperations = () => {};
  const operationState = projectMutableSource(operations, (source) => source);
  publishOperations = operationState.publish;
  function updateOperations(patch: Partial<typeof operations>) {
    Object.assign(operations, patch);
    publishOperations();
  }
  let active = true;
  let settleUnansweredPairing: ((unread?: boolean) => void) | undefined;
  const pairingPoll = useVisiblePoll(CHANNEL_PAIRING_POLL_INTERVAL_MS, pollPairing);
  let pairingRoot: HTMLElement | undefined;
  const gatewayProjection = projectGateway(context.gateway);
  const channelsProjection = projectChannels(channelCapability);
  const configProjection = projectRuntimeConfig(context.runtimeConfig);
  const people = projectPairingPeople(context.gateway);
  const settings = projectSource(context.theme, {
    read: () => loadSettings().showAdvancedSettings === true,
    subscribe: (theme, notify) => theme?.subscribe(notify) ?? (() => {}),
    equality: "revision",
  });

  const pluginPresentation = createChannelPluginPresentation({
    getContext: () => context,
    getProps: () => ({ ...viewProps(), mutationBusy: presentation().busy }),
    getConnection: () => connection,
    getChannelIds: () => resolveChannelOrder(channelsProjection.read().channelsSnapshot),
    isConnected: () => active && context.gateway.snapshot.phase === "connected",
  });

  const wizardHost = createChannelSetup({
    getContext: () => context,
    channels: channelCapability,
    clearSelection: () => clearChannelDetail(),
    presentWizard: (pending) => runMutation("wizard", pending),
    retire: () => {
      retireMutation("wizard");
      retireMutation("whatsapp");
    },
    startWhatsApp: (force, accountId): Promise<void> =>
      whatsapp.controls.onWhatsAppStart(force, accountId),
    openChat: (agentId) =>
      agentId ? openAgentMainChat(context, agentId) : openDefaultAgentMainChat(context),
  });

  let schemaLoadStarted = false;
  let gatewayPairingAuthSignature: string | null = null;
  let canManagePairing = false;
  let canAdmin = false;
  const connection = new GatewayPageBinding(() => publishOperations(), {
    getGateway: () => context.gateway,
    onSnapshot: handleGatewaySnapshot,
  });
  const epoch = createMemo(() => {
    gatewayProjection.read();
    return connection.epoch;
  });
  const presentation = createMemo(() => {
    const currentEpoch = epoch();
    const [busy, setBusy] = createOptimisticStore({
      config: false,
      pairing: false,
      whatsapp: false,
      wizard: false,
    });
    return { epoch: currentEpoch, busy, setBusy };
  });
  const lifetimes = {
    config: Promise.withResolvers<void>(),
    pairing: Promise.withResolvers<void>(),
    whatsapp: Promise.withResolvers<void>(),
    wizard: Promise.withResolvers<void>(),
  };
  const isCurrent = (capturedEpoch: number) => active && capturedEpoch === connection.epoch;
  const present = action(function* (
    view: ReturnType<typeof presentation>,
    kind: ChannelMutation,
    pending: Promise<unknown>,
    retired: Promise<void>,
    failureEpoch: number,
  ) {
    try {
      if (isCurrent(view.epoch)) {
        view.setBusy((busy) => {
          busy[kind] = true;
        });
      }
      yield Promise.race([pending, retired]);
    } catch (error) {
      if (isCurrent(failureEpoch)) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    }
  });

  function retireMutation(kind?: ChannelMutation) {
    for (const key of kind ? [kind] : (["config", "pairing", "whatsapp", "wizard"] as const)) {
      lifetimes[key].resolve();
      lifetimes[key] = Promise.withResolvers<void>();
    }
  }

  async function runMutation(kind: ChannelMutation, pending: Promise<unknown>) {
    const view = presentation();
    const retired = lifetimes[kind].promise;
    const failureEpoch = kind === "wizard" ? connection.epoch : view.epoch;
    await new Promise<void>((resolve) => {
      onSettled(resolve);
    });
    return present(view, kind, pending, retired, failureEpoch);
  }

  function handleGatewaySnapshot(change: GatewayPageChange) {
    const { snapshot, initial, identityChanged } = change;
    channelCapability.syncConfigEditsScope(gatewayPresentationScope(context.gateway).key);
    const transportChanged = change.clientChanged || change.connectionChanged;
    if (identityChanged || transportChanged) {
      retireMutation();
    }
    const connected = snapshot.phase === "connected";
    const pairingAccess = connected
      ? hasOperatorPairingAccess(snapshot.hello?.auth ?? null)
      : canManagePairing;
    const adminAccess = connected ? hasOperatorAdminAccess(snapshot.hello?.auth ?? null) : canAdmin;
    if (!adminAccess) {
      retireMutation("config");
      retireMutation("whatsapp");
      retireMutation("wizard");
    }
    const pairingAuthSignature = connected
      ? resolveChannelPairingAuthSignature(snapshot)
      : gatewayPairingAuthSignature;
    const pairingAuthChanged = !initial && gatewayPairingAuthSignature !== pairingAuthSignature;
    if (identityChanged) {
      pluginPresentation.reset();
    } else if (transportChanged) {
      pluginPresentation.invalidateRequests();
    }
    if (identityChanged || pairingAuthChanged || (connected && !pairingAccess)) {
      retireMutation("pairing");
      settleUnansweredPairing = undefined;
      updateOperations({ prompt: null, checkingPairing: false });
      setPairingFilter(null, null);
      setPairingNotice(null);
    }
    gatewayPairingAuthSignature = pairingAuthSignature;
    canManagePairing = !identityChanged || connected ? pairingAccess : false;
    canAdmin = !identityChanged || connected ? adminAccess : false;
    pluginPresentation.details.sync();
    if (connected && snapshot.client && pairingAccess) {
      pairingPoll.start();
    } else {
      pairingPoll.stop();
    }
    if (snapshot.phase === "connected" && snapshot.client) {
      whatsapp.resume(change, adminAccess);
      if (!initial) {
        ensureInitialData();
      }
      void confirmInterruptedSave();
      if (!initial && (identityChanged || transportChanged)) {
        void channelCapability.refresh(false);
      }
      if (
        !initial &&
        (identityChanged || transportChanged || pairingAuthChanged) &&
        pairingAccess
      ) {
        void channelCapability.refreshPairing().then(() => {
          const { connected: online, pairingLoading } = channelCapability.state;
          if (operations.checkingPairing && online && !pairingLoading) {
            updateOperations({ checkingPairing: false });
            settleUnansweredPairing?.(true);
          }
        });
      }
    } else {
      schemaLoadStarted = false;
      const channelId = savingChannel();
      if (channelId) {
        setSaveFeedback({ channelId, kind: "interrupted" });
      }
    }
  }

  function ensureInitialData() {
    const gateway = context.gateway.snapshot;
    const client = gateway.client;
    if (gateway.phase !== "connected" || !client) {
      return;
    }

    pluginPresentation.ensure(client);

    const channels = channelCapability.state;
    const config = context.runtimeConfig.state;
    if (!channels.channelsSnapshot && !channels.channelsLoading) {
      void channelCapability.refresh(false);
    }
    if (
      hasOperatorPairingAccess(gateway.hello?.auth ?? null) &&
      !channels.pairingSnapshot &&
      !channels.pairingLoading
    ) {
      void channelCapability.refreshPairing();
    }
    if (!config.configSnapshot && !config.configLoading) {
      void context.runtimeConfig.ensureLoaded();
    }
    if (!config.configSchema && !config.configSchemaLoading && !schemaLoadStarted) {
      schemaLoadStarted = true;
      void context.runtimeConfig.ensureSchemaLoaded();
    }
  }

  function pollPairing() {
    const snapshot = context.gateway.snapshot;
    if (
      active &&
      context.sidebarAttention.reefReviews === undefined &&
      snapshot.phase === "connected" &&
      hasOperatorPairingAccess(snapshot.hello?.auth ?? null)
    ) {
      void channelCapability.refreshPairing({ background: true });
    }
  }

  function setShowAdvancedSettings(enabled: boolean) {
    patchSettings({ showAdvancedSettings: enabled });
    context.theme.refresh();
  }

  function hasUnsavedConfig(channelId: string) {
    return Boolean(channelCapability.state.configEdits[channelId]);
  }

  async function saveChannelConfig(
    channelId: string,
    onSaved?: () => void,
    retry = true,
  ): Promise<boolean> {
    const edits = channelCapability.state.configEdits[channelId];
    if (!edits) {
      onSaved?.();
      return true;
    }
    const bases = channelCapability.state.configEditBases[channelId] ?? [];
    const config = context.runtimeConfig.state;
    const client = config.client;
    const configEpoch = currentConfigConnectionEpoch(config);
    let conflicts: Array<Array<string | number>> = [];
    let sent = false;
    interruptedSave = null;
    setSaveFeedback(null);
    setSavingChannel(channelId);
    const patched = await context.runtimeConfig
      .patchFromSnapshot((snapshot) => {
        conflicts = findChannelConfigConflicts(bases, snapshot);
        if (conflicts.length > 0) {
          return { options: { raw: {}, note: "", canDispatch: () => false } };
        }
        const built = buildChannelConfigPatch({
          base: resolveChannelConfigValue(snapshot, channelId),
          channelId,
          edits: keptChannelEdits(config, channelId, snapshot, edits),
          schema: config.configSchema,
        });
        return {
          options: {
            raw: built?.patch ?? {},
            replacePaths: built?.replacePaths,
            note: `channels: update ${channelId}`,
            canDispatch: () => {
              sent = true;
              return true;
            },
          },
        };
      })
      .finally(() => setSavingChannel(null));
    setSaveFeedback(null);
    if (patched) {
      finishChannelSave(channelId, edits, onSaved);
      return true;
    }
    if (conflicts.length > 0) {
      setSaveFeedback({ channelId, kind: "conflict", paths: conflicts });
      return false;
    }
    if (client && !isCurrentConfigConnection(config, client, configEpoch)) {
      if (channelCapability.state.configEdits[channelId] !== edits) {
        return false;
      }
      if (sent && !(config.connected && config.client === client)) {
        interruptedSave = { channelId, edits };
        setSaveFeedback({ channelId, kind: "interrupted" });
        void confirmInterruptedSave();
      } else {
        setSaveFeedback({ channelId, kind: "notSaved" });
      }
      return false;
    }
    if (retry && config.configAutoSaveStatus === "conflict" && !config.configFormDirty) {
      await context.runtimeConfig.discardDraft({ reloadOnly: true });
      return saveChannelConfig(channelId, onSaved, false);
    }
    if (sent && config.lastError) {
      setSaveFeedback({ channelId, kind: "error", message: config.lastError });
    }
    return false;
  }

  function finishChannelSave(
    channelId: string,
    edits: readonly ChannelConfigEdit[],
    onSaved?: () => void,
  ) {
    if (channelCapability.state.configEdits[channelId] === edits) {
      channelCapability.discardConfigEdits(channelId);
      setSavedChannel(channelId);
      onSaved?.();
    }
    channelCapability.invalidateStatus();
  }

  async function confirmInterruptedSave() {
    const pending = interruptedSave;
    if (!pending || !active || context.gateway.snapshot.phase !== "connected") {
      return;
    }
    interruptedSave = null;
    const { channelId, edits } = pending;
    const config = context.runtimeConfig.state;
    const previous = config.configSnapshot;
    await context.runtimeConfig.refresh();
    if (
      config.configSnapshot === previous ||
      !config.connected ||
      config.configSnapshot?.valid === false
    ) {
      interruptedSave ??= pending;
      return;
    }
    const saved = resolveEditableSnapshotConfig(config.configSnapshot);
    if (!active || !saved || channelCapability.state.configEdits[channelId] !== edits) {
      return;
    }
    const landed =
      buildChannelConfigPatch({
        base: resolveChannelConfigValue(saved, channelId),
        channelId,
        edits: keptChannelEdits(config, channelId, saved, edits),
        schema: config.configSchema,
      }) === null;
    setSaveFeedback(landed ? null : { channelId, kind: "notSaved" });
    if (landed) {
      finishChannelSave(channelId, edits);
    }
  }

  function resolveConfigConflict(channelId: string, choice: "keep" | "latest") {
    const edits = channelCapability.state.configEdits[channelId] ?? [];
    const bases = channelCapability.state.configEditBases[channelId] ?? [];
    const saved = resolveEditableSnapshotConfig(context.runtimeConfig.state.configSnapshot);
    if (!saved) {
      return;
    }
    if (choice === "keep") {
      channelCapability.replaceConfigEdits(
        channelId,
        edits,
        rebaseChannelConfigEdits(bases, saved),
      );
    } else {
      const kept = dropConflictingChannelConfigEdits(
        edits,
        bases,
        findChannelConfigConflicts(bases, saved),
      );
      channelCapability.replaceConfigEdits(channelId, kept.edits, kept.bases);
    }
    setSaveFeedback(null);
    if (channelCapability.state.configEdits[channelId]) {
      void runMutation("config", saveChannelConfig(channelId));
    }
  }

  async function discardChannelConfig(channelId: string, onDiscarded?: () => void) {
    channelCapability.discardConfigEdits(channelId);
    pluginPresentation.details.reset(channelId);
    if (interruptedSave?.channelId === channelId) {
      interruptedSave = null;
    }
    setSavedChannel(null);
    setSaveFeedback(null);
    onDiscarded?.();
    const config = context.runtimeConfig.state;
    if (config.lastError && !config.configFormDirty) {
      await context.runtimeConfig.discardDraft({ reloadOnly: true });
    }
  }

  const { closeChannelDetail, resolveUnsavedConfig } = createChannelConfigNavigation({
    selectedChannel,
    needsSaveDecision: (id) =>
      hasUnsavedConfig(id) && (savingChannel() === id || saveFeedback()?.channelId === id),
    saveChannelConfig,
    discardChannelConfig,
    clearChannelDetail,
    label: (id) => resolveChannelLabel(viewProps(), id),
  });

  function clearChannelDetail() {
    retireMutation("config");
    retireMutation("whatsapp");
    setSavedChannel(null);
    setSaveFeedback(null);
    setSelectedChannel(null);
  }

  async function startChannelSetup(channelId: string | null) {
    const open = selectedChannel();
    const edited = Object.keys(channelCapability.state.configEdits).toSorted(
      (left, right) => Number(right === open) - Number(left === open),
    );
    for (const id of edited) {
      if (hasUnsavedConfig(id) && !(await resolveUnsavedConfig(id))) {
        return;
      }
    }
    if (active && canAdmin && context.gateway.snapshot.phase === "connected") {
      wizardHost.startSetup(channelId);
    }
  }

  function noteUnsavedConfigOnLeave() {
    const channelIds = Object.keys(channelCapability.state.configEdits);
    if (channelIds.length === 0) {
      return;
    }
    const props = viewProps();
    const labels = channelIds.map((channelId) => resolveChannelLabel(props, channelId));
    const [only] = channelIds.length === 1 ? channelIds : [];
    showToast({
      severity: "error",
      actionPrimary: true,
      message:
        only !== undefined
          ? t("channels.config.unsavedOnLeave", { channel: resolveChannelLabel(props, only) })
          : t("channels.config.unsavedOnLeaveMany", {
              channels: new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(labels),
            }),
      actionLabel: t("channels.config.review"),
      onAction: () => {
        if (only !== undefined) {
          channelCapability.requestConfigReview(only);
        }
        void context.router.navigate("channels", context);
      },
      durationMs: 12_000,
    });
  }

  function reconcilePairingFilter(snapshot: ChannelsPairingListResult | null) {
    if (!snapshot || !pairingChannelFilter()) {
      return;
    }
    const channelAccounts = snapshot.accounts.filter(
      (account) => account.channel === pairingChannelFilter(),
    );
    if (channelAccounts.length === 0) {
      setPairingFilter(null, null);
      return;
    }
    if (
      pairingAccountFilter() &&
      !channelAccounts.some((account) => account.accountId === pairingAccountFilter())
    ) {
      setPairingAccountFilter(null);
    }
  }

  function setPairingFilter(channel: string | null, accountId: string | null) {
    setPairingChannelFilter(channel);
    setPairingAccountFilter(channel ? accountId : null);
  }

  function reviewPairingAccount(channel: string, accountId: string) {
    setSelectedChannel(null);
    setPairingFilter(channel, accountId);
    onSettled(() => {
      if (active && pairingRoot) {
        focusProgrammatically(pairingRoot, { preventScroll: true });
        pairingRoot.scrollIntoView({
          behavior: resolveScrollBehavior(),
          block: "start",
        });
      }
    });
  }

  function openPairingPrompt(kind: ChannelPairingPrompt["kind"], request: ChannelsPairingRequest) {
    if (channelCapability.state.pairingBusy) {
      return;
    }
    setPairingNotice(null);
    updateOperations({
      prompt: {
        kind,
        request: { ...request },
        notify: false,
        bootstrapCommandOwner: false,
        linkProfileId: null,
      },
    });
  }

  function patchPairingPrompt(patch: Parameters<ChannelsProps["onPairingPromptChange"]>[0]) {
    if (!operations.prompt) {
      return;
    }
    updateOperations({ prompt: { ...operations.prompt, ...patch } });
  }

  async function confirmPairingPrompt() {
    const prompt = operations.prompt;
    if (!prompt) {
      return;
    }
    const target = {
      channel: prompt.request.channel,
      accountId: prompt.request.accountId,
      requestId: prompt.request.requestId,
    };
    settleUnansweredPairing = undefined;
    try {
      if (prompt.kind === "dismiss") {
        const approval = reefDeclineApproval(channelCapability.state, prompt.request);
        const dismissed = await channelCapability.dismissPairing(target, approval);
        if (dismissed && operations.prompt === prompt) {
          updateOperations({ prompt: null });
          setPairingNotice(approval ? null : t("channels.pairing.dismissedNotice"));
        }
        return;
      }

      const linked = prompt.linkProfileId
        ? pairingLinkLabel(people.read(), prompt.linkProfileId)
        : "";
      const result = await channelCapability.approvePairing({
        ...target,
        notify: prompt.notify,
        bootstrapCommandOwner: prompt.bootstrapCommandOwner,
        ...(prompt.linkProfileId ? { linkProfileId: prompt.linkProfileId } : {}),
      });
      if (result && operations.prompt === prompt) {
        updateOperations({ prompt: null });
        setPairingNotice(
          target.channel === "reef" ? null : formatPairingApprovalNotice(result, linked),
        );
      }
    } catch (error) {
      if (!active || operations.prompt?.request !== prompt.request) {
        return;
      }
      const responseCode = isGatewayProtocolResponseError(error) ? error.gatewayCode : undefined;
      const forbidden = responseCode === ErrorCodes.FORBIDDEN;
      const rejected = forbidden || responseCode === ErrorCodes.INVALID_REQUEST;
      const report = () =>
        showToast({
          severity: "error",
          message: t(
            prompt.kind === "approve"
              ? rejected
                ? "channels.pairing.approveFailed"
                : "channels.pairing.approveUnconfirmed"
              : rejected
                ? "channels.pairing.dismissFailed"
                : "channels.pairing.dismissUnconfirmed",
          ),
          description: t(
            forbidden
              ? "channels.pairing.permissionDeniedNextStep"
              : "channels.pairing.checkRequestBeforeRetry",
          ),
        });
      if (responseCode || context.gateway.snapshot.phase === "connected") {
        report();
        return;
      }
      const before = channelCapability.state.pairingSnapshot;
      updateOperations({ checkingPairing: true });
      let reported = false;
      settleUnansweredPairing = (unread) => {
        const list = channelCapability.state.pairingSnapshot;
        const unchanged = !list || list === before;
        if (unchanged && !unread) {
          return;
        }
        if (!unchanged) {
          settleUnansweredPairing = undefined;
        }
        if (unchanged || list.requests.some((row) => row.requestId === target.requestId)) {
          if (!reported && operations.prompt?.request === prompt.request) {
            reported = true;
            report();
          }
        } else if (operations.prompt?.request.requestId === target.requestId) {
          updateOperations({ prompt: null });
        }
      };
    }
  }

  const whatsapp = createWhatsAppSetupActions(
    channelCapability,
    () => wizardHost,
    (pending) => runMutation("whatsapp", pending),
    () => pluginPresentation.details.sync(),
  );

  function viewProps(): ChannelsProps {
    operationState.read();
    const { snapshot } = gatewayProjection.read();
    const channels = channelsProjection.read();
    const config = configProjection.read().state;
    return {
      channels,
      connecting: snapshot.phase === "connecting" && !snapshot.lastError,
      config,
      configEdits: channels.configEdits,
      savingChannel: savingChannel(),
      savedChannel: savedChannel(),
      saveFeedback: saveFeedback(),
      presentation: pluginPresentation,
      wizardHost,
      pairingChannelFilter: pairingChannelFilter(),
      pairingAccountFilter: pairingAccountFilter(),
      pairingPrompt: operations.prompt,
      checkingPairing: operations.checkingPairing,
      pairingNotice: pairingNotice(),
      canManagePairing,
      canAdmin,
      pairingLinkTargets:
        canAdmin && operations.prompt?.kind === "approve"
          ? readPairingLinkTargets(people.read(), context.gateway.snapshot.selfUser?.id)
          : null,
      showAdvancedSettings: settings.read(),
      onPairingRoot: (element) => {
        pairingRoot = element;
      },
      selectedChannel: selectedChannel(),
      onShowDetail: (channel) => {
        retireMutation("config");
        retireMutation("whatsapp");
        setSelectedChannel(channel);
      },
      onCloseDetail: closeChannelDetail,
      onStartSetup: (channelId) => void startChannelSetup(channelId),
      onRefresh: (probe) => void channelCapability.refresh(probe),
      onPairingRefresh: () => void channelCapability.refreshPairing(),
      onPairingFilterChange: setPairingFilter,
      onPairingReviewAccount: reviewPairingAccount,
      onPairingApprove: (request) => openPairingPrompt("approve", request),
      onPairingDismiss: (request) => openPairingPrompt("dismiss", request),
      onPairingPromptChange: patchPairingPrompt,
      onPairingPromptCancel: () => {
        retireMutation("pairing");
        updateOperations({ prompt: null });
      },
      onPairingPromptConfirm: () => void runMutation("pairing", confirmPairingPrompt()),
      ...whatsapp.controls,
      onShowAdvancedSettings: setShowAdvancedSettings,
      onConfigPatch: (channelId, path, value) => {
        setSavedChannel(null);
        editChannelField(channelCapability, context.runtimeConfig.state, channelId, {
          path,
          value,
        });
      },
      onConfigSave: (channelId) => void runMutation("config", saveChannelConfig(channelId)),
      onConfigDiscard: (channelId) => void discardChannelConfig(channelId),
      onConfigConflict: resolveConfigConflict,
    };
  }
  onSettled(() => {
    connection.connect();
    void context.runtimeConfig.ensureLoaded().catch(() => undefined);
    const applyChannels = () => {
      const review = channelCapability.takeConfigReview();
      if (review) {
        setSelectedChannel(review);
      }
      pluginPresentation.details.sync();
      reconcilePairingFilter(channelCapability.state.pairingSnapshot);
      settleUnansweredPairing?.();
      pluginPresentation.ensure(context.gateway.snapshot.client);
    };
    const stopChannels = channelsProjection.subscribe(applyChannels);
    applyChannels();
    const applyConfig = () => {
      pluginPresentation.details.sync();
      ensureInitialData();
    };
    const stopConfig = configProjection.subscribe(applyConfig);
    applyConfig();
    let location = context.router.getState().location;
    const stopNavigation = context.router.subscribe((state) => {
      if (state.location !== location) {
        if (
          state.location.hash.startsWith("#channelsPage.") ||
          state.location.hash.startsWith("#reefInvite=")
        ) {
          setSelectedChannel(null);
          setPairingFilter(null, null);
        } else {
          setSelectedChannel((open) => linkedChannel(context, state.location, location, open));
        }
        if (state.location.hash !== location.hash || state.location.search !== location.search) {
          pluginPresentation.details.sync();
        }
        location = state.location;
        retireMutation();
      }
    });
    return () => {
      noteUnsavedConfigOnLeave();
      active = false;
      retireMutation();
      stopNavigation();
      stopChannels();
      stopConfig();
      connection.dispose();
    };
  });
  const presentedProps = createMemo(viewProps);
  return (
    <openclaw-channels-page>
      <ShellLayoutBoundary traits={{ settingsPage: true }}>
        <SettingsPageHeader
          title={t("tabs.channels")}
          subtitle={<LearnMoreLink url={CHANNELS_DOCS_URL} />}
        />
      </ShellLayoutBoundary>
      <SettingsWorkspace>
        <ChannelsView {...presentedProps()} mutationBusy={presentation().busy} />
      </SettingsWorkspace>
    </openclaw-channels-page>
  );
}

type ChannelMutation = keyof NonNullable<ChannelsProps["mutationBusy"]>;
