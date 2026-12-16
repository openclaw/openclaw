import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import { action, createMemo, createOptimistic, createSignal, onSettled } from "solid-js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { formatUiError, UserFacingError } from "../../lib/format-error.ts";
import { loadModelAuthStatus } from "../../lib/model-auth.ts";
import { projectNativeDeviceSettings } from "../../lib/reactive/application-native.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectMutableSource, projectOwner } from "../../lib/reactive/projection.ts";
import { showToast } from "../../lib/toast.ts";
import { TalkAgentSettings, TalkLiveTuning, TalkSplitVoice } from "./talk-curated-fields.tsx";
import type { VoiceWakeEditorState } from "./talk-device.tsx";
import {
  resolveTalkModelFamilySettings,
  resolveTalkRealtimeSelection,
  talkSchemaHasKey,
  talkProviderRejectsTransport,
} from "./talk-schema.ts";
import { TalkTranscriptionSection } from "./talk-transcription.tsx";
import {
  effectiveTalkValues,
  Talk,
  selectedTalkProviderOption,
  talkProviderConfigKeys,
  type TalkCatalogState,
} from "./talk.tsx";

type GatewayClient = NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
type ConfigSnapshot = ApplicationContext["runtimeConfig"]["state"]["configSnapshot"];

function gatewayFailureReason(error: unknown): string | null {
  return error instanceof GatewayRequestError && error.message ? error.message : null;
}

function configRevisionToken(snapshot: ConfigSnapshot): string | null {
  return snapshot?.configRevisionHash ?? snapshot?.hash ?? null;
}

type CatalogConnection = {
  gatewayUrl: string;
  client: GatewayClient | null;
  connected: boolean;
};

function catalogConnection(gateway: ApplicationContext["gateway"]): CatalogConnection {
  const snapshot = gateway.snapshot;
  return {
    gatewayUrl: gateway.connection.gatewayUrl,
    client: snapshot.client,
    connected:
      snapshot.phase === "connected" && hasOperatorReadAccess(snapshot.hello?.auth ?? null),
  };
}

type VoiceWakeWrite = {
  connection: CatalogConnection;
  text: string;
  next: string | null;
};

type ModelDefaultResetIntent = {
  gatewayUrl: string;
  configRevision: string | null;
};

const TALK_CLIENT_OWNED_TRANSPORTS = new Set(["webrtc", "provider-websocket"]);

const voiceWakeOwners = new WeakMap<ApplicationContext["gateway"], VoiceWakeSettingsOwner>();

class VoiceWakeSettingsOwner {
  private value: VoiceWakeEditorState = { kind: "unavailable" };
  private connection: CatalogConnection | null = null;
  private voiceWakeTimer: ReturnType<typeof setTimeout> | undefined;
  private voiceWakeWrite: VoiceWakeWrite | null = null;
  private voiceWakeRead: { promise: Promise<void>; pending: boolean } | null = null;
  private voiceWakeCompletion: {
    promise: Promise<void>;
    resolve: () => void;
    pending: boolean;
  } | null = null;
  private render?: () => void;

  constructor(private readonly gateway: ApplicationContext["gateway"]) {
    gateway.subscribe(() => this.sync());
  }

  get state() {
    return this.value;
  }

  get readReceipt() {
    return this.voiceWakeRead;
  }

  get writeReceipt() {
    return this.voiceWakeCompletion;
  }

  get canRetry() {
    return this.connection?.connected ?? false;
  }

  private beginWrite() {
    if (!this.voiceWakeCompletion?.pending) {
      this.voiceWakeCompletion = { ...Promise.withResolvers<void>(), pending: true };
    }
    return this.voiceWakeCompletion.promise;
  }

  private settleWrite() {
    const completion = this.voiceWakeCompletion;
    if (!completion?.pending) {
      return;
    }
    completion.pending = false;
    completion.resolve();
  }

  private update(nextState: VoiceWakeEditorState) {
    this.value = nextState;
    this.render?.();
  }

  subscribe(notify: () => void) {
    this.render = notify;
    this.sync();
    const connection = this.connection;
    if (connection?.connected && (this.state.kind !== "ready" || this.state.phase === "saved")) {
      this.loadVoiceWake(connection);
    }
    return () => {
      this.render = undefined;
    };
  }

  flush() {
    if (this.voiceWakeTimer !== undefined) {
      clearTimeout(this.voiceWakeTimer);
      this.voiceWakeTimer = undefined;
      void this.saveVoiceWake();
    }
  }

  refresh() {
    return (
      this.connection !== null &&
      this.state.kind === "unavailable" &&
      this.loadVoiceWake(this.connection)
    );
  }

  retry() {
    if (!this.canRetry || this.state.kind !== "ready" || this.state.phase !== "failed") {
      return undefined;
    }
    const completion = this.beginWrite();
    void this.saveVoiceWake();
    return completion;
  }

  private sync() {
    const connection = catalogConnection(this.gateway);
    const { gatewayUrl, client, connected } = connection;
    if (
      this.connection?.gatewayUrl === gatewayUrl &&
      this.connection.client === client &&
      this.connection.connected === connected
    ) {
      return;
    }
    clearTimeout(this.voiceWakeTimer);
    this.voiceWakeTimer = undefined;
    const interruptedWrite = this.voiceWakeWrite;
    if (interruptedWrite) {
      interruptedWrite.next = null;
      this.voiceWakeWrite = null;
    }
    const draft =
      this.connection?.gatewayUrl === gatewayUrl &&
      this.state.kind === "ready" &&
      this.state.phase !== "saved"
        ? this.state
        : null;
    this.connection = connection;
    this.voiceWakeRead = null;
    this.settleWrite();
    if (!draft) {
      this.voiceWakeCompletion = null;
    }
    this.update(
      draft
        ? {
            kind: "ready",
            text: draft.text,
            phase: "failed",
            error:
              draft.phase === "failed"
                ? draft.error
                : interruptedWrite?.text === draft.text
                  ? t("configPage.deviceTalk.triggerWordsSaveFailed")
                  : t("configPage.deviceTalk.triggerWordsDisconnected"),
          }
        : { kind: "unavailable" },
    );
    if (client && connected && !draft && this.render) {
      this.loadVoiceWake(connection);
    }
  }

  private loadVoiceWake(connection: CatalogConnection) {
    const client = connection.client;
    if (!client || !connection.connected || this.voiceWakeRead?.pending) {
      return false;
    }
    this.value = { kind: "unavailable" };
    const read = { promise: this.readVoiceWake(client, connection), pending: true };
    this.voiceWakeRead = read;
    this.render?.();
    const settle = () => {
      read.pending = false;
      if (this.voiceWakeRead === read) {
        this.render?.();
      }
    };
    void read.promise.then(settle, settle);
    return true;
  }

  private async readVoiceWake(client: GatewayClient, connection: CatalogConnection): Promise<void> {
    try {
      const result = await client.request<{ triggers: string[] }>("voicewake.get", {});
      if (this.connection === connection) {
        this.voiceWakeRead = null;
        this.update({
          kind: "ready",
          text: result.triggers.join("\n"),
          phase: "saved",
        });
      }
    } catch (error) {
      if (this.connection !== connection) {
        return;
      }
      const reason = gatewayFailureReason(error);
      throw new UserFacingError(
        reason
          ? t("configPage.deviceTalk.triggerWordsLoadError", { error: reason })
          : t("configPage.deviceTalk.triggerWordsLoadFailed"),
        { cause: error },
      );
    }
  }

  edit(text: string) {
    if (this.state.kind !== "ready") {
      return undefined;
    }
    const completion = this.beginWrite();
    this.update({ kind: "ready", text, phase: "pending" });
    const write = this.voiceWakeWrite;
    if (write?.connection === this.connection && write.next !== null) {
      write.next = text === write.text ? null : text;
    }
    clearTimeout(this.voiceWakeTimer);
    this.voiceWakeTimer = setTimeout(() => {
      this.voiceWakeTimer = undefined;
      void this.saveVoiceWake();
    }, 400);
    return completion;
  }

  private async saveVoiceWake() {
    const connection = this.connection;
    const currentState = this.state;
    if (currentState.kind !== "ready" || currentState.phase === "saved") {
      return;
    }
    if (!connection?.client || !connection.connected) {
      this.settleWrite();
      this.update({
        kind: "ready",
        text: currentState.text,
        phase: "failed",
        error: t("configPage.deviceTalk.triggerWordsDisconnected"),
      });
      return;
    }
    if (this.voiceWakeWrite?.connection === connection) {
      this.voiceWakeWrite.next =
        currentState.text === this.voiceWakeWrite.text ? null : currentState.text;
      return;
    }
    const write: VoiceWakeWrite = { connection, text: currentState.text, next: currentState.text };
    this.voiceWakeWrite = write;
    let writeError: string | undefined;
    while (write.next !== null) {
      write.text = write.next;
      write.next = null;
      const draft = this.state;
      if (this.connection === connection && draft.kind === "ready" && draft.text === write.text) {
        this.update({ kind: "ready", text: draft.text, phase: "saving" });
      }
      try {
        const result = await connection.client.request<{ triggers: string[] }>("voicewake.set", {
          triggers: write.text.split("\n"),
        });
        writeError = undefined;
        if (
          this.connection === connection &&
          this.state.kind === "ready" &&
          this.state.text === write.text
        ) {
          this.update({
            kind: "ready",
            text: result.triggers.join("\n"),
            phase: "saved",
          });
        }
      } catch (error) {
        const reason = gatewayFailureReason(error);
        writeError = reason
          ? formatUiError(
              new UserFacingError(t("configPage.deviceTalk.triggerWordsError", { error: reason })),
            )
          : t("configPage.deviceTalk.triggerWordsSaveFailed");
        if (this.connection === connection && this.state.kind === "ready") {
          this.update({ kind: "ready", text: this.state.text, phase: "pending" });
        }
      }
    }
    if (this.voiceWakeWrite === write) {
      this.voiceWakeWrite = null;
      if (
        this.state.kind === "ready" &&
        (this.state.phase === "saved" || this.state.text === write.text)
      ) {
        this.settleWrite();
        if (writeError) {
          this.update({ kind: "ready", text: this.state.text, phase: "failed", error: writeError });
          if (this.render) {
            showToast({ severity: "error", message: writeError });
          }
        }
      }
    }
  }
}

function voiceWakeOwner(gateway: ApplicationContext["gateway"]): VoiceWakeSettingsOwner {
  let owner = voiceWakeOwners.get(gateway);
  if (!owner) {
    owner = new VoiceWakeSettingsOwner(gateway);
    voiceWakeOwners.set(gateway, owner);
  }
  return owner;
}

export type TalkSettingsPageProps = {
  presentationRetired: () => Promise<void>;
  configObject?: Record<string, unknown>;
  mutationDisabled?: boolean;
  settingsDisclosed?: boolean;
  buildEditor?: () => JSX.Element;
  schema?: unknown;
};

function createTalkSettings(context: ApplicationContext, props: TalkSettingsPageProps) {
  const initial: TalkCatalogState = { kind: "unavailable" };
  const catalogState: {
    value: TalkCatalogState;
    read: TalkCatalogState | Promise<TalkCatalogState>;
    connection: CatalogConnection | null;
  } = { value: initial, read: initial, connection: null };
  const catalogSource = projectMutableSource(catalogState, (state) => state);
  const catalog = createMemo(async () => catalogSource.read().read);
  const catalogScope = createMemo(() => catalogSource.read().connection);
  const [modelDefaultResetIntent, setModelDefaultResetIntent] =
    createSignal<ModelDefaultResetIntent | null>(null);
  const [modelCapabilities, setModelCapabilities] =
    createSignal<ModelAuthStatusResult["providerCapabilities"]>(undefined);
  const [setupFailed, setSetupFailed] = createSignal(false);
  const [mediaCapabilities, setMediaCapabilities] =
    createSignal<ModelAuthStatusResult["providerCapabilities"]>(undefined);
  const [mediaSetupFailed, setMediaSetupFailed] = createSignal(false);
  let streamingOwner: string | undefined;
  let mediaOwner: string | undefined;
  let lastCatalogConfigRevision: string | null | undefined;

  const refreshOnFocus = () => {
    const connection = catalogState.connection;
    if (connection?.client && connection.connected) {
      loadCatalog(connection.client, connection);
    }
  };

  function syncCatalog(connection: CatalogConnection) {
    const { gatewayUrl, client, connected } = connection;
    const intent = modelDefaultResetIntent();
    if (intent && intent.gatewayUrl !== gatewayUrl) {
      setModelDefaultResetIntent(null);
    }
    if (
      catalogState.connection?.gatewayUrl === gatewayUrl &&
      catalogState.connection.client === client &&
      catalogState.connection.connected === connected
    ) {
      return;
    }
    catalogState.connection = connection;
    streamingOwner = mediaOwner = undefined;
    setModelCapabilities(undefined);
    setMediaCapabilities(undefined);
    catalogState.value = { kind: client && connected ? "loading" : "unavailable" };
    if (!client || !connected) {
      catalogState.read = catalogState.value;
      catalogSource.publish();
      return;
    }
    loadCatalog(client, connection);
  }

  function loadCatalog(client: GatewayClient, connection: CatalogConnection) {
    const read = (async (): Promise<TalkCatalogState> => {
      const result = await client.request<TalkCatalogResult>("talk.catalog", {});
      return {
        kind: "ready",
        ready: result.realtime.ready === true,
        activeProvider: result.realtime.activeProvider ?? null,
        providers: result.realtime.providers,
        transcription: result.transcription,
        speech: result.speech,
      };
    })();
    catalogState.read = read;
    catalogSource.publish();
    void read.then(
      (value) => {
        if (catalogState.connection !== connection || catalogState.read !== read) {
          return;
        }
        loadModelCapabilities(client, connection, value);
        catalogState.value = value;
        catalogState.read = value;
        catalogSource.publish();
        acknowledgeModelDefaultReset(connection);
      },
      () => {
        if (catalogState.connection !== connection || catalogState.read !== read) {
          return;
        }
        catalogState.value = { kind: "unavailable" };
        catalogState.read = read;
        catalogSource.publish();
      },
    );
  }

  function loadModelCapabilities(
    client: GatewayClient,
    connection: CatalogConnection,
    loaded: TalkCatalogState,
    retry?: "streaming" | "media",
  ) {
    const group = loaded.kind === "ready" ? loaded.transcription : undefined;
    const streaming = group?.keyOwnerAgentId || context.gateway.snapshot.assistantAgentId;
    const media = group?.mediaOwnerAgentId || streaming;
    const targets = retry ? [retry === "media" ? media : streaming] : [streaming, media];
    for (const agentId of new Set(targets)) {
      if (agentId === streaming && (retry || agentId !== streamingOwner)) {
        streamingOwner = agentId ?? undefined;
        setModelCapabilities(undefined);
        setSetupFailed(!streaming);
      }
      if (agentId === media && (retry || agentId !== mediaOwner)) {
        mediaOwner = agentId ?? undefined;
        setMediaCapabilities(undefined);
        setMediaSetupFailed(!media);
      }
      if (!agentId) {
        continue;
      }
      const publish = (capabilities: ModelAuthStatusResult["providerCapabilities"]) => {
        if (catalogState.connection !== connection || catalogState.value !== loaded) {
          return;
        }
        if (agentId === streaming) {
          setModelCapabilities((previous) => capabilities ?? previous);
          setSetupFailed(!capabilities && !modelCapabilities());
        }
        if (agentId === media) {
          setMediaCapabilities((previous) => capabilities ?? previous);
          setMediaSetupFailed(!capabilities && !mediaCapabilities());
        }
      };
      void loadModelAuthStatus(client, { agentId, refresh: Boolean(retry) }).then(
        (result) => publish(result.providerCapabilities),
        () => publish(undefined),
      );
    }
  }

  function retrySetup(target: "streaming" | "media") {
    const connection = catalogState.connection;
    if (connection?.client && connection.connected && catalogState.value.kind === "ready") {
      loadModelCapabilities(connection.client, connection, catalogState.value, target);
    }
  }

  function acknowledgeModelDefaultReset(connection: CatalogConnection) {
    const intent = modelDefaultResetIntent();
    const configRevision = lastCatalogConfigRevision;
    if (configRevision == null) {
      return;
    }
    if (intent?.gatewayUrl === connection.gatewayUrl && intent.configRevision !== configRevision) {
      setModelDefaultResetIntent(null);
    }
  }

  function refreshCatalogOnConfigChange(configState: ApplicationContext["runtimeConfig"]["state"]) {
    const configRevision = configRevisionToken(configState.configSnapshot);
    if (lastCatalogConfigRevision === undefined) {
      lastCatalogConfigRevision = configRevision;
      return;
    }
    if (configRevision === null || configRevision === lastCatalogConfigRevision) {
      return;
    }
    lastCatalogConfigRevision = configRevision;
    const connection = catalogState.connection;
    if (connection?.client && connection.connected) {
      loadCatalog(connection.client, connection);
    }
  }

  function changeModel(model: string | null) {
    if (props.mutationDisabled) {
      return;
    }
    const runtimeConfig = context.runtimeConfig;
    if (model !== null) {
      setModelDefaultResetIntent(null);
      runtimeConfig.patchForm(["talk", "realtime", "model"], model);
      const selection = liveSelection();
      const transport = selection.transport;
      const provider = selectedTalkProviderOption(catalogState.value, selection);
      const family = resolveTalkModelFamilySettings(provider, model);
      const rejectsTransport =
        transport !== null &&
        (family?.unsupportedTransports.some((candidate) => candidate === transport) ||
          talkProviderRejectsTransport(provider?.transports, transport));
      if (family && rejectsTransport) {
        runtimeConfig.removeFormValue(["talk", "realtime", "transport"]);
      } else if (
        family?.gatewayRelayHandlesAgentConsult &&
        transport === "gateway-relay" &&
        selection.consultRouting === "force-agent-consult"
      ) {
        runtimeConfig.removeFormValue(["talk", "realtime", "consultRouting"]);
      }
      return;
    }
    setModelDefaultResetIntent({
      gatewayUrl: context.gateway.connection.gatewayUrl,
      configRevision: configRevisionToken(runtimeConfig.state.configSnapshot),
    });
    runtimeConfig.removeFormValue(["talk", "realtime", "model"]);
    for (const key of selectedProviderConfigKeys()) {
      runtimeConfig.removeFormValue(["talk", "realtime", "providers", key, "model"]);
    }
  }

  function changeVoice(voice: string | null) {
    if (props.mutationDisabled) {
      return;
    }
    const runtimeConfig = context.runtimeConfig;
    if (voice !== null) {
      runtimeConfig.patchForm(["talk", "realtime", "speakerVoice"], voice);
      return;
    }
    runtimeConfig.removeFormValue(["talk", "realtime", "speakerVoice"]);
    runtimeConfig.removeFormValue(["talk", "realtime", "speakerVoiceId"]);
    for (const key of selectedProviderConfigKeys()) {
      runtimeConfig.removeFormValue(["talk", "realtime", "providers", key, "speakerVoice"]);
      runtimeConfig.removeFormValue(["talk", "realtime", "providers", key, "voice"]);
    }
  }

  function selectedProviderConfigKeys(): string[] {
    const selection = liveSelection();
    const option = selectedTalkProviderOption(catalogState.value, selection);
    return talkProviderConfigKeys(selection, option);
  }

  function liveSelection() {
    const form = context.runtimeConfig.state.configForm;
    return resolveTalkRealtimeSelection(form ?? props.configObject ?? {});
  }

  function changeProvider(providerId: string | null) {
    if (props.mutationDisabled) {
      return;
    }
    setModelDefaultResetIntent(null);
    const runtimeConfig = context.runtimeConfig;
    const selection = liveSelection();
    for (const key of ["model", "speakerVoice", "speakerVoiceId"]) {
      runtimeConfig.removeFormValue(["talk", "realtime", key]);
    }
    if (providerId === null) {
      runtimeConfig.removeFormValue(["talk", "realtime", "provider"]);
      return;
    }
    const configuredTransport = selection.transport;
    const currentCatalog = catalogState.value;
    const option =
      currentCatalog.kind === "ready"
        ? currentCatalog.providers.find((provider) => provider.id === providerId)
        : undefined;
    const targetModel =
      effectiveTalkValues(
        { ...selection, provider: providerId, model: null, speakerVoice: null },
        option,
      ).model ?? option?.defaultModel;
    const family = resolveTalkModelFamilySettings(option, targetModel ?? null);
    const rejectsTransport =
      configuredTransport !== null &&
      (family?.unsupportedTransports.some((candidate) => candidate === configuredTransport) ||
        talkProviderRejectsTransport(option?.transports, configuredTransport));
    if (rejectsTransport) {
      runtimeConfig.removeFormValue(["talk", "realtime", "transport"]);
    }
    runtimeConfig.patchForm(["talk", "realtime", "provider"], providerId);
    const relayOnly =
      option?.transports !== undefined &&
      option.transports.length > 0 &&
      !option.transports.some((candidate) => TALK_CLIENT_OWNED_TRANSPORTS.has(candidate));
    let resultingTransport = rejectsTransport ? null : configuredTransport;
    if (relayOnly && configuredTransport !== "gateway-relay") {
      runtimeConfig.patchForm(["talk", "realtime", "transport"], "gateway-relay");
      resultingTransport = "gateway-relay";
    }
    if (
      family?.gatewayRelayHandlesAgentConsult &&
      resultingTransport === "gateway-relay" &&
      selection.consultRouting === "force-agent-consult"
    ) {
      runtimeConfig.removeFormValue(["talk", "realtime", "consultRouting"]);
    }
  }
  onSettled(() => {
    const stops = [
      context.gateway.subscribe(() => syncCatalog(catalogConnection(context.gateway))),
      context.runtimeConfig.subscribe(() =>
        refreshCatalogOnConfigChange(context.runtimeConfig.state),
      ),
      listen(window, "focus", refreshOnFocus),
    ];
    syncCatalog(catalogConnection(context.gateway));
    refreshCatalogOnConfigChange(context.runtimeConfig.state);
    return () => {
      catalogState.connection = null;
      stops.forEach((stop) => stop());
    };
  });
  return {
    catalog,
    catalogScope,
    modelDefaultResetIntent,
    modelCapabilities,
    setupFailed,
    mediaCapabilities,
    mediaSetupFailed,
    retrySetup,
    changeModel,
    changeVoice,
    changeProvider,
  };
}

function transcriptionCatalog(catalog: TalkCatalogState) {
  return catalog.kind === "ready"
    ? (catalog.transcription ?? "unavailable")
    : catalog.kind === "failed"
      ? { failed: catalog.error }
      : catalog.kind;
}

export function TalkSettingsPage(props: TalkSettingsPageProps) {
  const context = useApplication();
  const settings = createTalkSettings(context, props);
  const runtime = projectRuntimeConfig(context.runtimeConfig);
  const configBusy = () =>
    props.mutationDisabled ||
    runtime.read().state.configLoading ||
    runtime.read().state.configSaving ||
    runtime.read().state.configApplying;
  const voiceWake = voiceWakeOwner(context.gateway);
  const voiceWakeState = projectOwner(voiceWake, (owner) => owner);
  const voiceWakeRequest = createMemo(() => voiceWakeState.read().readReceipt);
  const voiceWakeRead = createMemo(async () => voiceWakeRequest()?.promise);
  const [voiceWakeSaving, setVoiceWakeSaving] = createOptimistic(false);
  const presentVoiceWakeWrite = action(function* (completion: Promise<void>) {
    setVoiceWakeSaving(true);
    yield completion;
  });
  let presentedVoiceWakeWrite: Promise<void> | undefined;
  const presentWrite = (start: () => Promise<void> | undefined) => {
    const completion = start();
    if (completion && completion !== presentedVoiceWakeWrite) {
      presentedVoiceWakeWrite = completion;
      void Promise.resolve()
        .then(() => presentVoiceWakeWrite(completion))
        .catch(() => {});
    }
  };
  const device = context.nativeDeviceSettings
    ? projectNativeDeviceSettings(context.nativeDeviceSettings)
    : undefined;
  onSettled(() => {
    presentWrite(() => voiceWake.writeReceipt?.promise);
    return () => voiceWake.flush();
  });
  return (
    <openclaw-talk-settings>
      <Talk
        presentationRetired={props.presentationRetired}
        nativeDeviceSettings={context.nativeDeviceSettings}
        nativeDeviceSnapshot={device?.read()}
        voiceWake={{
          readState: () => {
            voiceWakeRead();
            return voiceWakeState.read().state;
          },
          get scope() {
            return voiceWakeRequest();
          },
          readPending: voiceWakeState.read().readReceipt?.pending ?? false,
          saving: voiceWakeSaving(),
          canRetry: voiceWakeState.read().canRetry,
          onRetry: () => presentWrite(() => voiceWake.retry()),
          onInput: (text) => presentWrite(() => voiceWake.edit(text)),
          onRefresh: () => voiceWake.refresh(),
        }}
        selection={resolveTalkRealtimeSelection(props.configObject ?? {})}
        catalog={settings.catalog()}
        catalogScope={settings.catalogScope()}
        modelDefaultPending={settings.modelDefaultResetIntent() !== null}
        configBusy={configBusy()}
        settingsDisclosed={props.settingsDisclosed}
        agentSettings={<TalkAgentSettings config={props.configObject} disabled={configBusy()} />}
        liveTuning={<TalkLiveTuning config={props.configObject} disabled={configBusy()} />}
        splitVoice={(catalog) => (
          <TalkSplitVoice config={props.configObject} disabled={configBusy()} catalog={catalog()} />
        )}
        onModeChange={(mode) => context.runtimeConfig.patchForm(["talk", "realtime", "mode"], mode)}
        onProviderChange={(providerId) => settings.changeProvider(providerId)}
        onModelChange={(model) => settings.changeModel(model)}
        onVoiceChange={(voice) => settings.changeVoice(voice)}
        transcription={(catalog, parts) => (
          <TalkTranscriptionSection
            configObject={props.configObject ?? {}}
            catalog={transcriptionCatalog(catalog())}
            modelCapabilities={settings.modelCapabilities()}
            mediaCapabilities={settings.mediaCapabilities()}
            retryMediaSetup={
              settings.mediaSetupFailed() ? () => settings.retrySetup("media") : undefined
            }
            retrySetup={settings.setupFailed() ? () => settings.retrySetup("streaming") : undefined}
            configBusy={configBusy()}
            showTalkRows={parts.talk}
            showVoiceNotes={parts.voiceNotes}
            providerWritable={talkSchemaHasKey(props.schema, ["talk", "transcription", "provider"])}
          />
        )}
        editor={props.buildEditor?.()}
      />
    </openclaw-talk-settings>
  );
}
