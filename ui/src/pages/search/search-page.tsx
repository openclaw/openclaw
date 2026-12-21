import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  Errored,
  For,
  Loading,
  Show,
  action,
  createMemo,
  createOptimistic,
  createSignal,
  isPending,
  onSettled,
} from "solid-js";
import type {
  WebSearchStatusParams,
  WebSearchStatusResult,
  WebSearchTestResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { ModelCatalogEntry } from "../../api/types.ts";
import { hasOperatorReadAccess, readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { ModelPicker } from "../../components/solid/model-picker.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  RetryAction,
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsNavRow,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
  SettingsToggleRow,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { i18n } from "../../i18n/lib/translate.ts";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import type { ConfigFieldFailureReporter } from "../../lib/config/config-gateway-operations.ts";
import { configSecretFields } from "../../lib/config/config-secret-fields.ts";
import {
  currentConfigObject,
  isConfigSaveFailureStatus,
} from "../../lib/config/config-state-model.ts";
import { formatUiError, UserFacingError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { isComposingKeyboardEvent, recordCompositionEnd } from "../../lib/ime.ts";
import { ModelCatalogReader } from "../../lib/model-catalog-reader.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { projectAgentSelection } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectAgents, projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createSettingsTargetId } from "../../lib/reactive/settings-target-arrival.ts";
import { showToast } from "../../lib/toast.ts";
import { SettingsSelectRow } from "../config/settings-select-row.tsx";
import { newSessionModelSearch } from "../new-session/model-location.ts";
import { createCredentialPresentation } from "../plugins/credential-presentation.ts";
import {
  linkedSearchProvider,
  providerToOpen,
  readConfigValue,
  routeStatusKind,
  searchConfigRevision,
  searchModelOptions,
  isSearchConfigSettled,
} from "./search-config.ts";
import {
  SearchTestDetail,
  SearchTestStatus,
  type SearchTestOutcome,
  type SearchTestOutcomeProps,
} from "./search-results.tsx";
import "./search-page.css";
import { AdvancedSearchSettings, SearchProviderRow } from "./search-setup.tsx";

registerRouteSubtitlesEnglish();

registerEnglishCatalog(registerSettingsEnglish);

const maxSearchQueryCodePoints = 500;
// Search loads the windowing code on first open. At 200 models the extra scripting
// outweighed the render savings. At 500 both first and repeat opens were faster.
const minWindowedModels = 500;

function isSearchQueryTooLong(value: string): boolean {
  return (
    value.length > 2 * maxSearchQueryCodePoints ||
    Array.from(value).length > maxSearchQueryCodePoints
  );
}

function isSearchStatus(value: unknown): value is WebSearchStatusResult {
  const status = asNullableRecord(value);
  return Boolean(
    asNullableRecord(status?.route) &&
    asNullableRecord(status?.model) &&
    Array.isArray(status?.providers),
  );
}

export function SearchPage() {
  const context = useApplication();
  let disposed = false;
  const active = () => !disposed;
  const [result, setResult] = createSignal<
    (WebSearchStatusResult & { requestedModel: string }) | null
  >(null);
  const [loadRequest, setLoadRequest] = createSignal<{ promise: Promise<void> } | null>(null);
  const loadCompletion = createMemo(() => loadRequest()?.promise.then(() => null) ?? null);
  const loading = () => isPending(loadCompletion);
  const [testing, setTesting] = createOptimistic(false);
  const [testRequest, setTestRequest] = createSignal<Promise<SearchTestOutcome | null> | null>(
    null,
  );
  const testResult = createMemo(() => testRequest());
  const [models, setModels] = createSignal<ModelCatalogEntry[]>([]);
  const modelCatalog = new ModelCatalogReader(() => setModels(modelCatalog.snapshot.models), {
    isPresented: active,
  });
  const [model, setModel] = createSignal("");
  const [selectedProvider, setSelectedProvider] = createSignal<string | null>(null);
  const [setupTarget, setSetupTarget] = createSignal(createSettingsTargetId());
  const setupProvider = createMemo(
    () => linkedSearchProvider(result(), setupTarget()) ?? selectedProvider(),
  );
  const credentialPresentation = createCredentialPresentation(context.router);
  function selectSetupProvider(provider: string) {
    if (provider !== setupProvider()) {
      credentialPresentation.retire();
    }
    setSetupTarget(null);
    setSelectedProvider(provider);
  }
  const initialQuery = i18n.t("searchPage.queryDefault");
  const [query, setQuery] = createSignal(initialQuery);
  const queryTooLong = createMemo(() => isSearchQueryTooLong(query()));
  let selectedAgent = "";
  let configRevision = searchConfigRevision(context.runtimeConfig.state);
  let loadingActive = false;
  let activeTest:
    | (ReturnType<typeof Promise.withResolvers<void>> & { draftChanged: boolean })
    | undefined;
  let queryInput: HTMLInputElement | undefined;
  let resetModelOnConnect = false;
  const runtimeView = projectRuntimeConfig(context.runtimeConfig);
  const agents = projectAgents(context.agents);
  const selectionProjection = projectAgentSelection(context.settingsAgentSelection);
  const gateway = useGatewayPage({
    getGateway: () => context.gateway,
    onIdentityChange: () => {
      resetModelOnConnect = true;
      setModel("");
      setSelectedProvider(null);
    },
    invalidateRequests: () => {
      if (active()) {
        invalidate();
      }
    },
    ensureInitialData: () => {
      const agentChanged = syncAgent();
      void load(agentChanged || resetModelOnConnect ? "" : model());
      resetModelOnConnect = false;
    },
  });
  function syncRuntime() {
    const state = context.runtimeConfig.state;
    if (!isSearchConfigSettled(state)) {
      invalidateTest();
    }
    const nextRevision = searchConfigRevision(state);
    if (nextRevision !== configRevision) {
      configRevision = nextRevision;
      void load();
    }
  }
  onSettled(() => {
    const stopRuntime = runtimeView.subscribe(syncRuntime);
    const stopSelection = selectionProjection.subscribe(syncAgent);
    return () => {
      disposed = true;
      modelCatalog.clear();
      stopRuntime();
      stopSelection();
    };
  });

  function invalidateTest() {
    const previous = activeTest;
    activeTest = undefined;
    previous?.resolve();
    setTestRequest(null);
  }

  function invalidate() {
    credentialPresentation.retire();
    invalidateTest();
    setResult(null);
    modelCatalog.clear();
    setModels([]);
  }

  function syncAgent() {
    const id = context.settingsAgentSelection.state.selectedId ?? "";
    if (id === selectedAgent) {
      return false;
    }
    selectedAgent = id;
    setModel("");
    invalidate();
    void load("");
    return true;
  }

  function selection(modelValue = model()): WebSearchStatusParams {
    const parsedModel = parseModelCatalogRef(modelValue);
    return {
      ...(selectedAgent ? { agentId: selectedAgent } : {}),
      ...(parsedModel ? { modelProvider: parsedModel.provider, modelId: parsedModel.modelId } : {}),
    };
  }

  function canEdit() {
    runtimeView.read();
    return (
      gateway.connected &&
      readGatewayOperatorAccess(context.gateway.snapshot).canAdmin &&
      context.runtimeConfig.canPatch !== false
    );
  }

  function busy() {
    runtimeView.read();
    const configState = context.runtimeConfig.state;
    return configState.configLoading || configState.configSaving || configState.configApplying;
  }

  function load(modelValue = model()): Promise<void> {
    const scope = gateway.capture();
    if (!scope || loadingActive) {
      return Promise.resolve();
    }
    invalidateTest();
    loadingActive = true;
    const selected = selection(modelValue);
    const requestedConfigRevision = configRevision;
    const current = () =>
      active() &&
      gateway.isCurrent(scope) &&
      requestedConfigRevision === configRevision &&
      JSON.stringify(selection()) === JSON.stringify(selected);
    if (canEdit()) {
      const runtime = context.runtimeConfig;
      void runtime
        .ensureLoaded()
        .then(() => runtime.ensureSchemaLoaded())
        .catch(() => undefined);
    }
    modelCatalog.bind(context.gateway, { agentId: selected.agentId });
    void modelCatalog.read();
    const request = (async () => {
      try {
        if (!hasOperatorReadAccess(context.gateway.snapshot.hello?.auth ?? null)) {
          throw new UserFacingError(formatMissingOperatorReadScopeMessage("web search"));
        }
        const status = await scope.client.request("webSearch.status", selected);
        if (current()) {
          if (!isSearchStatus(status)) {
            throw new UserFacingError(t("searchPage.statusNotReady"));
          }
          setResult({
            ...status,
            requestedModel: modelValue,
          });
          setSelectedProvider((provider) => provider ?? providerToOpen(status));
        }
      } catch (cause) {
        if (current()) {
          throw cause;
        }
      } finally {
        loadingActive = false;
        if (active()) {
          if (!current() && gateway.connected) {
            void load();
          }
        }
      }
    })();
    setLoadRequest({ promise: request });
    return request.catch(() => undefined);
  }

  async function patch(
    scope: GatewayConnectionScope | null,
    path: Array<string | number>,
    value: unknown,
    reportFailure?: ConfigFieldFailureReporter,
  ): Promise<boolean> {
    if (!scope || !gateway.isCurrent(scope) || !canEdit() || busy()) {
      return false;
    }
    const runtime = context.runtimeConfig;
    invalidateTest();
    if (value === undefined) {
      runtime.removeFormValue(path);
    } else {
      runtime.patchForm(path, value);
    }
    const saved = await runtime.flushFormChanges(reportFailure);
    if (gateway.isCurrent(scope) && saved) {
      await load();
    }
    return saved;
  }

  async function retryConfig(scope: GatewayConnectionScope | null) {
    if (!scope || !gateway.isCurrent(scope)) {
      return;
    }
    const runtime = context.runtimeConfig;
    if (runtime.state.configFormDirty && !runtime.state.configReadFailed) {
      await runtime.retry();
      return;
    }
    await runtime.refresh();
    if (gateway.isCurrent(scope)) {
      await runtime.refreshSchema();
    }
  }

  const presentTest = action(function* (completed: Promise<void>) {
    setTesting(true);
    yield completed;
  });

  async function test(scope: GatewayConnectionScope | null) {
    const draft = queryInput?.value ?? query();
    const queryText = draft.trim();
    const runtime = context.runtimeConfig;
    if (
      !scope ||
      !gateway.isCurrent(scope) ||
      !canEdit() ||
      !queryText ||
      isSearchQueryTooLong(draft) ||
      !canTestHere() ||
      activeTest ||
      !isSearchConfigSettled(runtime.state) ||
      loadingActive
    ) {
      return;
    }
    const selected = selection();
    const presentation = { ...Promise.withResolvers<void>(), draftChanged: false };
    const current = (): boolean =>
      activeTest === presentation &&
      active() &&
      gateway.isCurrent(scope) &&
      JSON.stringify(selection()) === JSON.stringify(selected);
    activeTest = presentation;
    const completed = (async (): Promise<SearchTestOutcome | null> => {
      try {
        const response = await scope.client.request<WebSearchTestResult>("webSearch.test", {
          ...selected,
          ...(result()?.testProvider ? { providerId: result()!.testProvider!.id } : {}),
          query: queryText,
        });
        if (current() && !presentation.draftChanged) {
          if (response.status === "error") {
            showToast({
              severity: "error",
              message: response.error || t("searchPage.testProviderFailed"),
            });
          }
          return response;
        }
      } catch (cause) {
        if (current() && !presentation.draftChanged) {
          const fallback = t("searchPage.testRequestFailed");
          showToast({
            severity: "error",
            message: isGatewayProtocolResponseError(cause)
              ? formatUiError(cause, fallback)
              : fallback,
          });
          return { status: "no-result" };
        }
      } finally {
        if (activeTest === presentation) {
          activeTest = undefined;
        }
        presentation.resolve();
      }
      return null;
    })();
    void setTestRequest(completed);
    await Promise.resolve();
    if (current()) {
      return presentTest(presentation.promise);
    }
  }

  const configState = () => runtimeView.read().state;
  const configFailure = createMemo(() => {
    const state = configState();
    if (
      !state.lastError ||
      state.configRecoveryError ||
      (!state.configReadFailed && isConfigSaveFailureStatus(state.configAutoSaveStatus))
    ) {
      return null;
    }
    if (state.configReadFailed || !state.configFormDirty) {
      return {
        title: t("searchPage.configReadTitle"),
        description: t("searchPage.configReadDescription"),
      };
    }
    if (state.configAutoSaveStatus === "conflict") {
      return {
        title: t("configView.autoSaveConflict"),
        description: t("searchPage.configConflictDescription"),
      };
    }
    return {
      title: t("searchPage.configSaveTitle"),
      description: t("searchPage.configSaveDescription"),
    };
  });
  const config = () => currentConfigObject(configState());
  const search = () => asNullableRecord(readConfigValue(config(), ["tools", "web", "search"]));
  const providers = createMemo(() =>
    (result()?.providers ?? []).toSorted((a, b) => a.label.localeCompare(b.label)),
  );
  const providerOptions = () => providers().map(({ id, label }) => ({ value: id, label }));
  const configuredProvider = () => {
    const value = search()?.provider;
    return config() ? (typeof value === "string" ? value : "") : (result()?.provider ?? "");
  };
  const enabled = () => {
    const value = search()?.enabled;
    return typeof value === "boolean" ? value : result()!.enabled;
  };
  const configuredOptions = () => [
    { value: "", label: t("searchPage.automatic") },
    ...providerOptions(),
    ...(configuredProvider() &&
    !providers().some((provider) => provider.id === configuredProvider())
      ? [{ value: configuredProvider(), label: configuredProvider() }]
      : []),
  ];
  const providerLabel = (id: string) =>
    providers().find((provider) => provider.id === id)?.label ?? id;
  function TestOutcome(props: { part: "status" | "detail" }) {
    const View = (view: Omit<SearchTestOutcomeProps, "route" | "providerLabel">) => {
      const Part = props.part === "status" ? SearchTestStatus : SearchTestDetail;
      return (
        <Part
          pending={Boolean(testRequest()) && view.pending}
          result={view.result}
          route={result()?.testProvider?.label ?? result()?.route.label ?? ""}
          providerLabel={providerLabel}
        />
      );
    };
    return (
      <Loading on={testRequest()} fallback={<View pending />}>
        <View pending={testing()} result={testResult()} />
      </Loading>
    );
  }
  const modelStatus = createMemo(() => (result()?.requestedModel === model() ? result() : null));
  const canTestHere = () => Boolean(modelStatus()?.testProvider || modelStatus()?.route.testable);
  const canTestInChat = () =>
    modelStatus()?.route.kind === "native" || modelStatus()?.route.kind === "external";
  const providerInUse = (id: string) =>
    id === configuredProvider() || id === modelStatus()?.route.provider;
  const agentOptions = () =>
    (agents.read().agentsList?.agents ?? [])
      .filter((agent) => agent.kind !== "system")
      .map((agent) => ({ value: agent.id, label: agent.name || agent.id }));
  const disabled = () => !canEdit() || busy() || !configState().configSnapshot;

  function StatusFeedback() {
    return (
      <Show when={loadRequest()} keyed>
        {(request) => (
          <Errored
            fallback={(error) =>
              gateway.connected ? (
                <InlineAlert
                  tone="danger"
                  role="alert"
                  title={t("searchPage.statusFailedTitle")}
                  action={<RetryAction onRetry={() => void load()} />}
                >
                  {error() instanceof UserFacingError
                    ? formatUiError(error())
                    : t("searchPage.statusFailedDescription")}
                </InlineAlert>
              ) : undefined
            }
          >
            <Loading
              on={request}
              fallback={
                !result() ? (
                  <SettingsLoadingSkeleton rows={4} />
                ) : !modelStatus() ? (
                  <SettingsRow info title={t("searchPage.loading")} />
                ) : undefined
              }
            >
              {loadCompletion()}
            </Loading>
          </Errored>
        )}
      </Show>
    );
  }

  return (
    <openclaw-search-page>
      <SettingsPageHeader title={t("tabs.search")} subtitle={t("subtitles.search")} />
      <SettingsWorkspace>
        <SettingsPage>
          {!gateway.connected ? <SettingsEmpty message={t("searchPage.offline")} /> : undefined}
          <Show when={!result() || modelStatus()}>
            <StatusFeedback />
          </Show>
          <Show when={configFailure()}>
            {(failure) => (
              <InlineAlert
                tone="danger"
                role="alert"
                title={failure().title}
                action={<RetryAction onRetry={() => void retryConfig(gateway.capture())} />}
              >
                {failure().description}
              </InlineAlert>
            )}
          </Show>
          <Loading>
            <Show when={result()}>
              {(current) => {
                const renderScope = gateway.capture();
                return (
                  <>
                    <SettingsSection
                      description={t("searchPage.scopeHint")}
                      notice={
                        !canEdit() ? <p class="callout">{t("searchPage.readOnly")}</p> : undefined
                      }
                    >
                      <SettingsToggleRow
                        setting="tools.web.search.enabled"
                        title={t("searchPage.enabled")}
                        description={t("searchPage.enabledHint")}
                        checked={enabled()}
                        disabled={disabled()}
                        onChange={(value) => {
                          void patch(renderScope, ["tools", "web", "search", "enabled"], value);
                        }}
                      />
                      <SettingsSelectRow
                        setting="tools.web.search.provider"
                        title={t("searchPage.provider")}
                        description={t("searchPage.automaticHint")}
                        value={configuredProvider()}
                        options={configuredOptions()}
                        disabled={disabled()}
                        onChange={(provider) => {
                          if (provider) {
                            selectSetupProvider(provider);
                          }
                          void patch(
                            renderScope,
                            ["tools", "web", "search", "provider"],
                            provider || undefined,
                          );
                        }}
                      />
                    </SettingsSection>
                    <SettingsSection
                      title={t("searchPage.route")}
                      actions={
                        <RefreshButton
                          label={t("searchPage.refresh")}
                          busy={loading()}
                          disabled={testing() || !gateway.connected}
                          onClick={() => void load()}
                        />
                      }
                    >
                      <SettingsSelectRow
                        setting="search.agent"
                        title={t("searchPage.agent")}
                        value={selectionProjection.read().state.selectedId ?? ""}
                        options={agentOptions()}
                        onChange={(agent) => context.settingsAgentSelection.set(agent)}
                        disabled={!gateway.connected}
                      />
                      <SettingsRow
                        setting="search.model"
                        title={t("searchPage.model")}
                        description={modelStatus()?.model.runtimeLabel}
                        control={
                          <ModelPicker
                            windowed={models().length >= minWindowedModels}
                            label={t("searchPage.model")}
                            value={model()}
                            options={searchModelOptions(
                              models(),
                              current().requestedModel
                                ? undefined
                                : `${current().model.provider}/${current().model.id}`,
                              t("searchPage.agentDefault"),
                            )}
                            disabled={!gateway.connected}
                            onChange={(value) => {
                              setModel(value);
                              void load(value);
                            }}
                          />
                        }
                      />
                      <Show when={modelStatus()} fallback={<StatusFeedback />}>
                        <SettingsRow
                          info
                          title={current().route.label}
                          description={current().route.reason}
                          control={
                            <SettingsStatus
                              kind={routeStatusKind(current())}
                              label={
                                loading()
                                  ? t("searchPage.loading")
                                  : t(`searchPage.routeKinds.${current().route.kind}`)
                              }
                            />
                          }
                        />
                      </Show>
                    </SettingsSection>
                    <Show when={canTestHere() || canTestInChat()}>
                      <SettingsSection
                        title={t("searchPage.health")}
                        description={canTestHere() ? t("searchPage.untestedHint") : undefined}
                      >
                        <Show when={canTestHere()}>
                          <SettingsRow
                            setting="search.testQuery"
                            title={t("searchPage.query")}
                            description={
                              <Show when={queryTooLong()}>
                                <span id="search-query-length-error">
                                  {t("searchPage.queryTooLong", {
                                    limit: String(maxSearchQueryCodePoints),
                                  })}
                                </span>
                              </Show>
                            }
                            control={
                              <input
                                ref={(element) => {
                                  queryInput = element;
                                }}
                                class="settings-input"
                                aria-label={t("searchPage.query")}
                                aria-invalid={queryTooLong() ? "true" : undefined}
                                aria-describedby={
                                  queryTooLong() ? "search-query-length-error" : undefined
                                }
                                value={query()}
                                placeholder={t("searchPage.queryPlaceholder")}
                                onInput={(event) => {
                                  setQuery(event.currentTarget.value);
                                  if (activeTest) {
                                    activeTest.draftChanged = true;
                                  }
                                  setTestRequest(null);
                                }}
                                onCompositionEnd={recordCompositionEnd}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" && !isComposingKeyboardEvent(event)) {
                                    void test(renderScope);
                                  }
                                }}
                              />
                            }
                          />
                          <SettingsRow
                            info
                            title={<TestOutcome part="status" />}
                            description={<TestOutcome part="detail" />}
                            control={
                              <button
                                class="btn search-test-button"
                                disabled={
                                  !canEdit() ||
                                  !query().trim() ||
                                  queryTooLong() ||
                                  testing() ||
                                  loading() ||
                                  !isSearchConfigSettled(configState()) ||
                                  !gateway.connected
                                }
                                onClick={() => void test(renderScope)}
                              >
                                {testing()
                                  ? t("searchPage.testing")
                                  : current().testProvider
                                    ? t("searchPage.testProvider", {
                                        provider: current().testProvider!.label,
                                      })
                                    : t("searchPage.test")}
                              </button>
                            }
                          />
                        </Show>
                        <Show when={canTestInChat()}>
                          <SettingsNavRow
                            info
                            title={t("searchPage.testInChat")}
                            description={t("searchPage.testInChatHint")}
                            onClick={() => {
                              if (
                                renderScope &&
                                gateway.isCurrent(renderScope) &&
                                canTestInChat() &&
                                !loading()
                              ) {
                                context.navigate("new-session", {
                                  search: newSessionModelSearch(
                                    current().agentId,
                                    `${current().model.provider}/${current().model.id}`,
                                  ),
                                });
                              }
                            }}
                          />
                        </Show>
                      </SettingsSection>
                    </Show>
                    <SettingsSection
                      title={t("searchPage.setup")}
                      description={t("searchPage.setupHint")}
                    >
                      <For each={providers()} keyed={(provider) => provider.id}>
                        {(provider) => (
                          <SearchProviderRow
                            provider={provider()}
                            open={setupProvider() === provider().id}
                            inUse={providerInUse(provider().id)}
                            onToggle={() =>
                              selectSetupProvider(
                                setupProvider() === provider().id ? "" : provider().id,
                              )
                            }
                            state={configState}
                            context={context}
                            gateway={gateway}
                            getPresentationLifetime={() => credentialPresentation.lifetime}
                            canEdit={canEdit}
                            busy={busy}
                            secretFields={configSecretFields(context)}
                            commit={(path, value, reportFailure) =>
                              provider().id === setupProvider()
                                ? patch(renderScope, path, value, reportFailure)
                                : Promise.resolve(false)
                            }
                          />
                        )}
                      </For>
                      <SettingsNavRow
                        setting="search.moreProviders"
                        title={t("searchPage.moreProviders")}
                        description={t("searchPage.moreProvidersHint")}
                        onClick={() => context.navigate("plugins")}
                      />
                    </SettingsSection>
                    <AdvancedSearchSettings
                      state={configState}
                      canEdit={canEdit}
                      busy={busy}
                      secretFields={configSecretFields(context)}
                      commit={(path, value) => patch(renderScope, path, value)}
                    />
                  </>
                );
              }}
            </Show>
          </Loading>
        </SettingsPage>
      </SettingsWorkspace>
    </openclaw-search-page>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-search-page": HTMLAttributes<HTMLElement>;
    }
  }
}
