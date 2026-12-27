import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  For,
  latest,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { ErrorDetails } from "../../components/config-error.tsx";
import {
  LearnMoreLink,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
  SettingsToggleRow,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerLabsEnglish } from "../../i18n/locales/en-labs.ts";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import {
  currentConfigObject,
  resolveEditableSnapshotConfig,
} from "../../lib/config/config-state-model.ts";
import { isRetryableGatewayReadError } from "../../lib/gateway-errors.ts";
import type { PluginMutationResult } from "../../lib/plugins/index.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { SettingsSelectRow } from "../config/settings-select-row.tsx";
import { resolveLabFeatureState, type LabFeature } from "./labs-feature-state.ts";
import { labFeatureMergePatch, labFeatureResetPatch, LAB_FEATURES } from "./labs-registry.ts";

registerEnglishCatalog(registerLabsEnglish);
registerEnglishCatalog(registerRouteSubtitlesEnglish);

class EmbeddingSetupError extends Error {
  constructor(readonly reason: "unavailable" | "retry" | "restart" | "refresh") {
    super(reason);
  }
}

const pendingEmbeddingStop = new WeakMap<GatewayBrowserClient, string>();

function readEmbeddingStatus(client: GatewayBrowserClient) {
  const method = "onnx.embeddings.status";
  return client
    .request<{ state: string }>(method, {})
    .catch((error: unknown) => (isRetryableGatewayReadError(error, method) ? undefined : null));
}

export function LabsPage() {
  const context = useApplication();
  const config = projectRuntimeConfig(context.runtimeConfig);
  type ExpectedSetting = { featureId: string; value: boolean | string };
  let admittedFeatureId: string | null = null;
  let lifetime = Promise.withResolvers<void>();
  const [receipt, setReceipt] = createSignal({ completion: Promise.resolve() });
  const page = useGatewayPage({
    getGateway: () => latest(() => context.gateway),
    invalidateRequests: () => {
      admittedFeatureId = null;
      lifetime.resolve();
      lifetime = Promise.withResolvers<void>();
      setReceipt({ completion: Promise.resolve() });
    },
  });
  const presentation = createMemo(() => {
    const epoch = page.epoch;
    const gateway = context.gateway;
    const runtimeConfig = context.runtimeConfig;
    const [expected, setExpected] = createOptimistic<ExpectedSetting | null>(null);
    const [saving, setSaving] = createOptimistic(false);
    return { epoch, gateway, runtimeConfig, expected, setExpected, saving, setSaving };
  });
  const currentPending = () => presentation().expected();
  const savingFeatureId = () => {
    const expected = currentPending();
    receipt();
    return admittedFeatureId ?? expected?.featureId ?? null;
  };
  onSettled(() => {
    void context.runtimeConfig.ensureLoaded();
    const stopRoute = context.router.subscribe(() => {
      const route = context.router.getState();
      if ((route.pendingMatches[0] ?? route.matches[0])?.routeId !== "labs") {
        lifetime.resolve();
        lifetime = Promise.withResolvers<void>();
      }
    });
    return () => {
      stopRoute();
      lifetime.resolve();
    };
  });

  function editableConfig(): Record<string, unknown> | null {
    return resolveEditableSnapshotConfig(config.read().state.configSnapshot);
  }
  function decisionPreferenceKnown(): boolean {
    const state = config.read().state;
    return (
      state.connected &&
      !state.configLoading &&
      (!state.lastError || state.configAutoSaveStatus === "rejected") &&
      state.configSnapshot?.valid !== false &&
      currentConfigObject(state) !== null &&
      editableConfig() !== null
    );
  }
  function toggleAvailable(): boolean {
    const state = config.read().state;
    return Boolean(state.connected && state.configSnapshot?.hash && !state.configLoading);
  }
  function canToggle(): boolean {
    return toggleAvailable() && admittedFeatureId === null;
  }
  const presentSave = action(function* (
    view: ReturnType<typeof presentation>,
    expected: ExpectedSetting,
    work: Promise<void>,
    retired: Promise<void>,
    isCurrent: () => boolean,
  ) {
    if (isCurrent()) {
      view.setExpected(expected);
      view.setSaving(true);
    }
    yield Promise.race([work, retired]);
  });
  function updateSetting(featureId: string, value: boolean | string, raw: Record<string, unknown>) {
    const scope = page.capture();
    const gateway = context.gateway;
    const runtimeConfig = context.runtimeConfig;
    if (
      !scope ||
      !canToggle() ||
      (featureId === "decisionAssistance" && !decisionPreferenceKnown())
    ) {
      return;
    }
    const view = presentation();
    const isCurrent = () =>
      page.isCurrent(scope) &&
      context.gateway === gateway &&
      context.runtimeConfig === runtimeConfig;
    admittedFeatureId = featureId;
    const retired = lifetime.promise;
    const work = (async () => {
      try {
        if (featureId === "localEmbeddings" && value === true) {
          const client = gateway.snapshot.client;
          if (!client) {
            throw new Error(t("labsPage.saveFailed"));
          }
          const connection = gatewayPresentationScope(gateway);
          const sameConnection = () =>
            context.gateway === gateway &&
            context.runtimeConfig === runtimeConfig &&
            gateway.snapshot.client === client &&
            gateway.snapshot.phase === "connected" &&
            gatewayPresentationScope(gateway) === connection;
          const { loadPluginCatalog, runPluginConfigMutation, setPluginEnabled } =
            await import("../../lib/plugins/index.ts");
          if (!sameConnection()) {
            return;
          }
          const { plugins } = await loadPluginCatalog(client);
          if (!sameConnection()) {
            return;
          }
          const onnx = plugins.find((plugin) => plugin.id === "onnx");
          if (!onnx?.installed || !onnx.enabled) {
            const { value: result, refreshError } = await runPluginConfigMutation(
              runtimeConfig,
              client,
              (current) =>
                onnx?.installed
                  ? setPluginEnabled(current, "onnx", true)
                  : current.request<PluginMutationResult>("plugins.install", {
                      source: "official",
                      pluginId: "onnx",
                      enable: true,
                    }),
              { canDispatch: sameConnection },
            );
            if (!sameConnection()) {
              return;
            }
            if (result.restartRequired) {
              throw new EmbeddingSetupError("restart");
            }
            if (!result.plugin.enabled) {
              throw new EmbeddingSetupError("unavailable");
            }
            if (refreshError) {
              throw new EmbeddingSetupError("refresh");
            }
          }
          const status = await readEmbeddingStatus(client);
          if (!sameConnection()) {
            return;
          }
          if (status === undefined) {
            throw new EmbeddingSetupError("retry");
          }
          if (status === null) {
            throw new EmbeddingSetupError("unavailable");
          }
        }
        if (featureId === "localEmbeddings" && value === false) {
          const revision = runtimeConfig.state.configSnapshot?.appliedConfigHash;
          if (revision) {
            pendingEmbeddingStop.set(scope.client, revision);
          }
        }
        let reported = false;
        const patched = await runtimeConfig.patch(
          { raw, note: `labs: update ${featureId}` },
          () => {
            reported = true;
          },
        );
        if (isCurrent() && !patched && !reported) {
          throw new Error(runtimeConfig.state.lastError ?? t("labsPage.saveFailed"));
        }
      } finally {
        if (isCurrent()) {
          admittedFeatureId = null;
        }
      }
    })();
    const completion = Promise.resolve().then(() =>
      presentSave(
        view,
        { featureId, value },
        work,
        retired,
        () =>
          isCurrent() &&
          view.epoch === page.readEpoch() &&
          view.gateway === gateway &&
          view.runtimeConfig === runtimeConfig,
      ),
    );
    setReceipt({ completion });
    void completion.catch(() => {});
  }
  function setFeatureEnabled(feature: LabFeature, enabled: boolean) {
    const value = editableConfig();
    const featureState = resolveLabFeatureState(value, feature);
    const resetPatch =
      enabled === featureState.defaultEnabled ? labFeatureResetPatch(value, feature) : null;
    updateSetting(feature.id, enabled, resetPatch ?? labFeatureMergePatch(feature, enabled));
  }
  function predictionModel() {
    const gateway = editableConfig()?.gateway;
    const controlUi = isRecord(gateway) ? gateway.controlUi : undefined;
    const experimental = isRecord(controlUi) ? controlUi.experimental : undefined;
    const prediction = isRecord(experimental) ? experimental.composerPredictions : undefined;
    const current = currentPending();
    const value =
      current?.featureId === "predictionModel"
        ? current.value
        : isRecord(prediction)
          ? prediction.model
          : undefined;
    return value === "conversation" || value === "default" ? value : "utility";
  }
  function setPredictionModel(model: string) {
    if (model !== "utility" && model !== "conversation" && model !== "default") {
      return;
    }
    updateSetting("predictionModel", model, {
      gateway: { controlUi: { experimental: { composerPredictions: { model } } } },
    });
  }
  const canManageEmbeddings = createMemo(() =>
    hasOperatorAdminAccess(page.snapshot?.hello?.auth ?? null),
  );
  const epoch = createMemo(() => page.epoch);
  const generation = createMemo(() => page.snapshot?.pluginCapabilities?.generation);
  const needsApply = createMemo(() => {
    const { configNeedsApply, configApplyPromptHeld } = config.read().state;
    return configNeedsApply && !configApplyPromptHeld;
  });
  function EmbeddingStatus(props: { mode: "enabled" | "disabling" }) {
    const [serviceState, setServiceState] = createSignal<string>();
    const status = createMemo(() => {
      const state = serviceState();
      if (props.mode !== "enabled") {
        return state === "off" || state === "unavailable" ? "description" : "applyOff";
      }
      if (!state || state === "off") {
        return state === "off" && needsApply() ? "apply" : "preparing";
      }
      return state === "ready" ||
        state === "failed" ||
        state === "preparing" ||
        state === "permission" ||
        state === "damaged" ||
        state === "runtime"
        ? state
        : "unavailable";
    });
    let pending = false;
    async function refresh() {
      const scope = page.capture();
      if (!scope || pending) {
        return;
      }
      pending = true;
      const response = await readEmbeddingStatus(scope.client);
      pending = false;
      if (page.isCurrent(scope) && response !== undefined) {
        if (!response || response.state === "off") {
          pendingEmbeddingStop.delete(scope.client);
        }
        setServiceState(response?.state ?? "unavailable");
      }
    }
    useVisiblePoll(1_000, () => void refresh(), {
      enabled: () =>
        page.connected &&
        (serviceState() === undefined || status() === "preparing") &&
        currentPending()?.featureId !== "localEmbeddings",
      immediate: true,
    });
    return (
      <span role="status">
        <EmbeddingMessage state={status()} />
      </span>
    );
  }
  function EmbeddingMessage(props: { state: string }) {
    return (
      <>
        {t(`labsPage.localEmbeddings.${props.state}`)}
        {props.state === "permission" ||
        props.state === "damaged" ||
        props.state === "runtime" ||
        props.state === "unavailable" ? (
          <>
            {" "}
            <LearnMoreLink
              url={
                props.state === "runtime"
                  ? "https://docs.openclaw.ai/plugins/onnx#setup"
                  : "https://docs.openclaw.ai/plugins/onnx#local-embeddings"
              }
            />
          </>
        ) : null}
      </>
    );
  }
  function FeatureRow(props: { feature: LabFeature }) {
    const featureState = () => resolveLabFeatureState(editableConfig(), props.feature);
    const checked = () => {
      const current = currentPending();
      return current?.featureId === props.feature.id && typeof current.value === "boolean"
        ? current.value
        : featureState().enabled;
    };
    const wasEnabled = createMemo(
      (previous = false): boolean =>
        props.feature.id === "localEmbeddings" &&
        (featureState().enabled || (previous && config.read().state.configNeedsApply)),
    );
    const embeddingMode = createMemo<"saving" | "enabled" | "disabling" | null>(() => {
      if (props.feature.id !== "localEmbeddings") {
        return null;
      }
      if (checked() !== featureState().enabled) {
        return checked() ? "saving" : null;
      }
      const active = wasEnabled();
      if (checked()) {
        return "enabled";
      }
      if (!needsApply()) {
        return null;
      }
      const revision = config.read().state.configSnapshot?.appliedConfigHash;
      return active ||
        (revision && page.client && pendingEmbeddingStop.get(page.client) === revision)
        ? "disabling"
        : null;
    });
    const embeddingStatus = createMemo(() => {
      const mode = embeddingMode();
      if (!mode || mode === "saving") {
        return mode ? t("labsPage.localEmbeddings.preparing") : null;
      }
      epoch();
      generation();
      return <EmbeddingStatus mode={mode} />;
    });
    return (
      <>
        {props.feature.id === "decisionAssistance" && !decisionPreferenceKnown() ? (
          <SettingsRow
            info
            title={props.feature.title()}
            description={
              <>
                {props.feature.description()}{" "}
                <span role="status">
                  {t(
                    config.read().state.configLoading
                      ? "labsPage.decisionAssistance.loading"
                      : "labsPage.decisionAssistance.unavailable",
                  )}
                </span>
              </>
            }
            control={
              <button
                class="btn btn--sm"
                disabled={!config.read().state.connected || config.read().state.configLoading}
                onClick={() => void context.runtimeConfig.refresh()}
              >
                {t("labsPage.decisionAssistance.refresh")}
              </button>
            }
          />
        ) : (
          <SettingsToggleRow
            setting={
              props.feature.id === "decisionAssistance"
                ? "agents.defaults.experimental.decisionAssistance"
                : props.feature.id === "usageRankedToolIndex"
                  ? "agents.defaults.experimental.usageRankedToolIndex"
                  : props.feature.id === "composerPredictions"
                    ? "gateway.controlUi.experimental.composerPredictions.enabled"
                    : props.feature.id === "chatBubbles"
                      ? "gateway.controlUi.experimental.chatBubbles"
                      : props.feature.id === "audioRecordings"
                        ? "gateway.controlUi.experimental.audioRecordings"
                        : props.feature.id === "hostDesktop"
                          ? "desktop.host.enabled"
                          : props.feature.id === "openclawId"
                            ? "gateway.openclawId.enabled"
                            : props.feature.id === "localEmbeddings"
                              ? "agents.defaults.experimental.localEmbeddings"
                              : "cloudWorkers.desktop"
            }
            title={props.feature.title()}
            checked={checked()}
            disabled={
              !toggleAvailable() ||
              (savingFeatureId() !== null && savingFeatureId() !== props.feature.id)
            }
            saving={savingFeatureId() === props.feature.id}
            onChange={(enabled) => setFeatureEnabled(props.feature, enabled)}
            description={
              <>
                {embeddingStatus() ?? props.feature.description()}
                {props.feature.id === "decisionAssistance" && featureState().enabled ? (
                  <>
                    <br />
                    {t("labsPage.decisionAssistance.optedIn")}
                  </>
                ) : null}
              </>
            }
          />
        )}
        {props.feature.id === "composerPredictions" ? (
          <SettingsSelectRow
            setting="gateway.controlUi.experimental.composerPredictions.model"
            nested
            title={t("labsPage.composerPredictions.model")}
            description={t("labsPage.composerPredictions.modelDescription")}
            value={predictionModel()}
            disabled={presentation().saving() || !canToggle()}
            onChange={setPredictionModel}
            options={[
              { value: "utility", label: t("labsPage.composerPredictions.utility") },
              { value: "conversation", label: t("labsPage.composerPredictions.conversation") },
              { value: "default", label: t("labsPage.composerPredictions.default") },
            ]}
          />
        ) : null}
      </>
    );
  }
  function saveFailure(error: unknown) {
    return error instanceof EmbeddingSetupError ? (
      <EmbeddingMessage state={error.reason} />
    ) : (
      <ErrorDetails error={error} />
    );
  }
  function SaveOutcome() {
    const complete = createMemo(() => receipt().completion.then(() => true));
    return <>{complete() && null}</>;
  }
  return (
    <openclaw-labs-page>
      <SettingsPageHeader
        title={t("tabs.labs")}
        subtitle={
          <>
            {t("subtitles.labs")}{" "}
            <LearnMoreLink url="https://docs.openclaw.ai/concepts/experimental-features" />
          </>
        }
      />
      <SettingsWorkspace>
        <SettingsPage>
          <SettingsSection>
            <For each={LAB_FEATURES}>
              {(feature) => (
                <Show
                  when={feature.id !== "localEmbeddings" || canManageEmbeddings()}
                  fallback={
                    <SettingsRow
                      info
                      title={feature.title()}
                      description={t("labsPage.localEmbeddings.admin")}
                    />
                  }
                >
                  <FeatureRow feature={feature} />
                </Show>
              )}
            </For>
            <Loading on={receipt()}>
              <Errored
                fallback={(error) => (
                  <SettingsRow
                    info
                    role="alert"
                    title={t("labsPage.saveErrorTitle")}
                    description={saveFailure(error())}
                  />
                )}
              >
                <SaveOutcome />
              </Errored>
            </Loading>
          </SettingsSection>
        </SettingsPage>
      </SettingsWorkspace>
    </openclaw-labs-page>
  );
}
