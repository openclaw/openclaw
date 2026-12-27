import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import type { SessionsStorageStatusResult } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import {
  Errored,
  For,
  Loading,
  Show,
  action,
  createMemo,
  createOptimistic,
  createSignal,
  onSettled,
} from "solid-js";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import { SettingsDisclosure } from "../../components/solid/settings-disclosure.tsx";
import {
  LearnMoreLink,
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
  SettingsToggleRow,
  SettingsValue,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatByteSize, formatDateTimeMs } from "../../lib/format.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { liveValue as createLiveValue } from "../../lib/reactive/live-value.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { showToast } from "../../lib/toast.ts";
import { resolveUiRequestTimeoutMs } from "../../lib/ui-timeouts.ts";
import { BackupsSettings } from "./backups-settings.tsx";
import { createSettingsStatus } from "./settings-status.ts";
import { SESSION_STORAGE_SETTINGS_TARGET_ID } from "./settings-targets.ts";

registerEnglishCatalog(registerSettingsEnglish);

const DEFAULT_ARCHIVE_DAYS = 30;

function storageSize(bytes: number) {
  return formatByteSize(bytes, {
    style: "iec",
    maxUnit: "tera",
    separator: " ",
    fractionDigits: (_value, unit) => (unit === "byte" ? 0 : 1),
  });
}

function externalizedTranscripts(count: number): string {
  return count > 0 ? t("configView.sessionStorage.externalized", { count: String(count) }) : "";
}

type SettingsProps = {
  mutationDisabled?: boolean;
  buildEditor?: () => JSX.Element;
  advancedExpanded?: boolean;
};
export function SessionStorageSettings(props: SettingsProps) {
  const context = useApplication();
  const {
    client,
    pending,
    read: readStatus,
    scopeKey,
    requestKey,
    result,
    refresh: refreshStatus,
    capture,
    gatewayProjection,
    configProjection,
  } = createSettingsStatus<SessionsStorageStatusResult>(context, {
    method: "sessions.storage.status",
    access: hasOperatorAdminAccess,
    configHash: "appliedConfigHash",
    onConnectionChange: retireRequests,
    onStatus: observeMaintenance,
    onError: () => {
      stopPolling();
      setRunOutcome(null);
    },
  });
  const [ageDraft, setAgeDraft] = createSignal<string | null>(null);
  const [runOutcome, setRunOutcome] = createSignal<string | null>(null);
  const [submitting, setSubmitting] = createOptimistic(false);
  let runOperation: AbortController | null = null;
  let followingRun = false;
  const maintenancePoll = useVisiblePoll(2_000, () => {
    if (!client()) {
      stopPolling();
    } else if (!pending()) {
      refreshStatus();
    }
  });
  const stopPolling = maintenancePoll.stop;
  function retireRequests(identityChanged: boolean) {
    stopPolling();
    runOperation?.abort();
    runOperation = null;
    if (identityChanged) {
      followingRun = false;
      setAgeDraft(null);
      setRunOutcome(null);
    }
  }
  onSettled(() => () => {
    stopPolling();
    runOperation?.abort();
  });
  function observeMaintenance(status: SessionsStorageStatusResult) {
    if (status.maintenance.running) {
      followingRun = true;
      maintenancePoll.start();
      return;
    }
    stopPolling();
    if (followingRun) {
      setRunOutcome(
        status.maintenance.lastError
          ? null
          : [
              t("configView.sessionStorage.runCompleted", {
                count: String(status.maintenance.archivedTranscripts),
              }),
              externalizedTranscripts(status.maintenance.externalizedTranscripts),
            ]
              .filter(Boolean)
              .join(" "),
      );
      followingRun = false;
    }
  }
  function disabled() {
    configProjection.read();
    gatewayProjection.read();
    const config = context.runtimeConfig;
    return (
      props.mutationDisabled ||
      submissionPending() ||
      runOperation !== null ||
      !client() ||
      !config.canSet ||
      !config.state.connected ||
      config.state.configLoading ||
      config.state.configSaving ||
      config.state.configApplying ||
      (config.state.configFormMode === "raw" && config.state.configFormDirty)
    );
  }
  function submissionPending() {
    gatewayProjection.read();
    return submitting() && runOperation !== null;
  }
  function storageConfig() {
    configProjection.read();
    gatewayProjection.read();
    const config = context.runtimeConfig.state;
    const session = asNullableRecord(
      asNullableRecord(config.configForm ?? config.configSnapshot?.config)?.session,
    );
    const coldStorage = asNullableRecord(asNullableRecord(session?.maintenance)?.coldStorage);
    return {
      enabled: coldStorage?.enabled !== false,
      afterDays: typeof coldStorage?.afterDays === "number" ? coldStorage.afterDays : undefined,
    };
  }
  function canRun() {
    configProjection.read();
    gatewayProjection.read();
    const config = context.runtimeConfig.state;
    const session = asNullableRecord(asNullableRecord(config.configSnapshot?.config)?.session);
    const coldStorage = asNullableRecord(asNullableRecord(session?.maintenance)?.coldStorage);
    const currentResult = result();
    return (
      !disabled() &&
      ageDraft() === null &&
      !config.configFormDirty &&
      !config.configNeedsApply &&
      typeof config.configSnapshot?.appliedConfigHash === "string" &&
      coldStorage?.enabled !== false &&
      !pending() &&
      currentResult?.isCurrent() === true &&
      !currentResult.status.maintenance.running
    );
  }
  const archiveDays = () => storageConfig().afterDays ?? DEFAULT_ARCHIVE_DAYS;
  const ageValue = createLiveValue(() => ageDraft() ?? String(archiveDays()));
  function runNow() {
    const currentClient = client();
    const ownsConnection = capture();
    if (!canRun() || !currentClient || !ownsConnection()) {
      return;
    }
    const operation = new AbortController();
    runOperation = operation;
    const completion = currentClient.request<SessionsStorageStatusResult>(
      "sessions.storage.run",
      {},
      {
        signal: operation.signal,
        ...resolveUiRequestTimeoutMs("ui.gateway.request", DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS),
      },
    );
    void presentRun(completion, operation, ownsConnection);
  }
  const presentRun = action(function* (
    completion: Promise<SessionsStorageStatusResult>,
    operation: AbortController,
    ownsConnection: () => boolean,
  ) {
    const isCurrent = () => runOperation === operation && ownsConnection();
    try {
      if (isCurrent()) {
        setSubmitting(true);
        setRunOutcome(null);
      }
      const response: SessionsStorageStatusResult = yield completion;
      if (!isCurrent()) {
        return;
      }
      followingRun = true;
      setRunOutcome(
        response.maintenance.running ? t("configView.sessionStorage.runStarted") : null,
      );
      observeMaintenance(response);
      refreshStatus();
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      const message = formatUiError(error);
      if (isGatewayProtocolResponseError(error)) {
        if (message && message !== status()?.maintenance.lastError) {
          showToast({ severity: "error", message });
        }
      } else {
        const hint = t("configView.sessionStorage.refreshAfterError");
        showToast({
          severity: "error",
          message: message || hint,
          description: message ? hint : undefined,
        });
        refreshStatus();
      }
    } finally {
      if (isCurrent()) {
        runOperation = null;
      }
    }
  });
  function setAge(event: Event) {
    // SAFETY: The native number input calls this synchronously from its own change binding.
    const input = event.currentTarget as HTMLInputElement;
    if (ageDraft() !== null && !disabled() && input.reportValidity()) {
      context.runtimeConfig.patchForm(
        ["session", "maintenance", "coldStorage", "afterDays"],
        input.valueAsNumber,
      );
      setAgeDraft(null);
    }
  }
  function StorageInventory(inventoryProps: { status: SessionsStorageStatusResult }) {
    const totals = createMemo(() =>
      inventoryProps.status.agents.reduce(
        (sum, agent) => ({
          transcripts: sum.transcripts + agent.hotTranscripts + agent.coldTranscripts,
          cold: sum.cold + agent.coldTranscripts,
          database: sum.database + agent.databaseBytes,
          wal: sum.wal + agent.walBytes,
          archives: sum.archives + agent.archiveBytes,
          embedded: sum.embedded + agent.embeddedArchiveBytes,
        }),
        { transcripts: 0, cold: 0, database: 0, wal: 0, archives: 0, embedded: 0 },
      ),
    );
    const externalized = () =>
      externalizedTranscripts(inventoryProps.status.maintenance.externalizedTranscripts);
    return (
      <>
        <For each={inventoryProps.status.sessionMaintenanceWarnings ?? []}>
          {(warning) => (
            <SettingsRow
              info
              role="status"
              title={t("configView.sessionStorage.limits")}
              description={warning}
            />
          )}
        </For>
        <SettingsRow
          info
          title={t("configView.sessionStorage.transcripts")}
          description={t("configView.sessionStorage.transcriptCounts", {
            hot: String(totals().transcripts - totals().cold),
            cold: String(totals().cold),
          })}
          control={<SettingsValue value={String(totals().transcripts)} />}
        />
        <SettingsRow
          info
          title={t("configView.sessionStorage.database")}
          description={t("configView.sessionStorage.walSize", { size: storageSize(totals().wal) })}
          control={<SettingsValue value={storageSize(totals().database)} />}
        />
        <SettingsRow
          info
          title={t("configView.sessionStorage.archives")}
          stackedOnNarrow
          control={<SettingsValue value={storageSize(totals().archives)} />}
        />
        <SettingsRow
          info
          title={t("configView.sessionStorage.embeddedArchives")}
          description={t("configView.sessionStorage.embeddedArchivesHint")}
          control={<SettingsValue value={storageSize(totals().embedded)} />}
        />
        {inventoryProps.status.agents.length > 1 ? (
          <SettingsDisclosure
            setting="aiAgents.sessionStorageByAgent"
            quiet
            title={t("configView.sessionStorage.byAgent")}
          >
            <For each={inventoryProps.status.agents} keyed={(agent) => agent.agentId}>
              {(agent) => (
                <SettingsRow
                  info
                  title={agent().agentId}
                  description={t("configView.sessionStorage.agentCounts", {
                    hot: String(agent().hotTranscripts),
                    cold: String(agent().coldTranscripts),
                    database: storageSize(agent().databaseBytes),
                    wal: storageSize(agent().walBytes),
                    archives: storageSize(agent().archiveBytes),
                    embedded: storageSize(agent().embeddedArchiveBytes),
                  })}
                />
              )}
            </For>
          </SettingsDisclosure>
        ) : undefined}
        <SettingsRow
          info
          title={t("configView.sessionStorage.worker")}
          description={
            inventoryProps.status.maintenance.running
              ? t("configView.sessionStorage.runningProgress", {
                  archived: String(inventoryProps.status.maintenance.archivedTranscripts),
                  externalized: String(inventoryProps.status.maintenance.externalizedTranscripts),
                })
              : inventoryProps.status.maintenance.lastCompletedAt
                ? [
                    t("configView.sessionStorage.completed", {
                      time: formatDateTimeMs(inventoryProps.status.maintenance.lastCompletedAt),
                      count: String(inventoryProps.status.maintenance.archivedTranscripts),
                    }),
                    externalized(),
                  ]
                    .filter(Boolean)
                    .join(" ")
                : t("configView.sessionStorage.notRun")
          }
          control={
            <SettingsStatus
              kind={
                inventoryProps.status.maintenance.lastError
                  ? "danger"
                  : inventoryProps.status.maintenance.running
                    ? "accent"
                    : "muted"
              }
              label={t(
                inventoryProps.status.maintenance.running
                  ? "configView.sessionStorage.running"
                  : inventoryProps.status.maintenance.lastError
                    ? "configView.sessionStorage.failed"
                    : "configView.sessionStorage.idle",
              )}
            />
          }
        />
        {inventoryProps.status.maintenance.lastError ? (
          <SettingsEmpty
            message={<span role="alert">{inventoryProps.status.maintenance.lastError}</span>}
          />
        ) : undefined}
      </>
    );
  }

  const status = () => result()?.status;
  return (
    <openclaw-session-storage-settings>
      <SettingsPage>
        <div class="settings-stack" id={SESSION_STORAGE_SETTINGS_TARGET_ID}>
          <SettingsSection
            title={t("configView.sessionStorage.title")}
            description={t("configView.sessionStorage.description")}
            actions={
              <RefreshButton
                label={t("common.refresh")}
                busy={pending()}
                disabled={!client()}
                onClick={() => refreshStatus()}
              />
            }
          >
            <Errored
              fallback={(error) => (
                <SettingsEmpty
                  message={
                    pending() ? (
                      t("common.loading")
                    ) : (
                      <span role="alert">
                        {formatUiError(error())} {t("configView.sessionStorage.refreshAfterError")}
                      </span>
                    )
                  }
                />
              )}
            >
              <Loading
                on={[scopeKey(), result() ? undefined : requestKey()]}
                fallback={<SettingsLoadingSkeleton rows={5} />}
              >
                <Show
                  when={readStatus()?.status}
                  fallback={
                    client() ? (
                      <SettingsLoadingSkeleton rows={5} />
                    ) : (
                      <SettingsUnavailable
                        message={t(
                          context.gateway.snapshot.phase === "connected"
                            ? "configView.sessionStorage.adminRequired"
                            : "configView.sessionStorage.disconnected",
                        )}
                      />
                    )
                  }
                >
                  {(currentStatus) => <StorageInventory status={currentStatus()} />}
                </Show>
              </Loading>
            </Errored>
          </SettingsSection>
          <SettingsSection title={t("configView.sessionStorage.automatic")}>
            <>
              <SettingsToggleRow
                setting="session.maintenance.coldStorage.enabled"
                title={t("configView.sessionStorage.enabled")}
                description={t("configView.sessionStorage.enabledHint")}
                checked={storageConfig().enabled}
                disabled={disabled()}
                onChange={(enabled) => {
                  if (!disabled()) {
                    context.runtimeConfig.patchForm(
                      ["session", "maintenance", "coldStorage", "enabled"],
                      enabled,
                    );
                  }
                }}
              />
              <SettingsRow
                setting="session.maintenance.coldStorage.afterDays"
                title={t("configView.sessionStorage.afterDays")}
                description={t("configView.sessionStorage.afterDaysHint")}
                control={
                  <>
                    <input
                      type="number"
                      class="settings-input"
                      aria-label={t("configView.sessionStorage.afterDays")}
                      min="1"
                      max={Number.MAX_SAFE_INTEGER}
                      step="1"
                      required
                      disabled={disabled()}
                      ref={ageValue}
                      onInput={(event: Event) => {
                        // SAFETY: This handler is bound directly to the native number input.
                        setAgeDraft((event.currentTarget as HTMLInputElement).value);
                      }}
                      onChange={(event: Event) => setAge(event)}
                      onBlur={() => {
                        if (ageDraft() === String(archiveDays())) {
                          setAgeDraft(null);
                        }
                      }}
                    />
                    <Show when={storageConfig().afterDays !== undefined}>
                      <button
                        type="button"
                        class="btn btn--sm"
                        aria-describedby="session.maintenance.coldStorage.afterDays-title"
                        disabled={disabled()}
                        onClick={() => {
                          setAgeDraft(null);
                          context.runtimeConfig.removeFormValue([
                            "session",
                            "maintenance",
                            "coldStorage",
                            "afterDays",
                          ]);
                        }}
                      >
                        {t("configForm.useDefaultValue", { value: String(DEFAULT_ARCHIVE_DAYS) })}
                      </button>
                    </Show>
                  </>
                }
              />
              <SettingsRow
                setting="aiAgents.sessionStorageRunNow"
                title={t("configView.sessionStorage.runNow")}
                description={t("configView.sessionStorage.runHint")}
                control={
                  <button class="btn" disabled={!canRun()} onClick={runNow}>
                    {t(
                      submissionPending() || status()?.maintenance.running
                        ? "configView.sessionStorage.running"
                        : "configView.sessionStorage.runNow",
                    )}
                  </button>
                }
              />
              {!submissionPending() && runOutcome() ? (
                <SettingsEmpty message={<span role="status">{runOutcome()}</span>} />
              ) : undefined}
            </>
          </SettingsSection>
          <p class="settings-page__intro">{t("configView.sessionStorage.backupHint")}</p>
          <LearnMoreLink
            url={"https://docs.openclaw.ai/gateway/config-agents/sessions#cold-storage"}
          />
          <BackupsSettings />
        </div>
      </SettingsPage>
      <div class="settings-page">
        <SettingsDisclosure
          setting="aiAgents.sessionStorageAdvanced"
          sections
          title={t("configView.sessionStorage.advanced")}
          open={props.advancedExpanded}
        >
          {props.buildEditor?.()}
        </SettingsDisclosure>
      </div>
    </openclaw-session-storage-settings>
  );
}
