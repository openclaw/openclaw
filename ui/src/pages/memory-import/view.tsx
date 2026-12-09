import { createEffect, createMemo, Errored, For, Loading, Show } from "solid-js";
import type {
  MemoryMigrationItem,
  MemoryMigrationProviderPlan,
  MigrationsMemoryApplyResult,
} from "../../../../packages/gateway-protocol/src/schema/migrations.js";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import "../../components/agent-select-registration.ts";
import "../../components/modal-dialog.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  SettingsEmpty,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
  SettingsToggleRow,
  SettingsValue,
} from "../../components/solid/settings-ui.tsx";
import { registerMemoryImportEnglish } from "../../i18n/locales/en-memory-import.ts";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { ModelProviderIcon } from "../../lib/reactive/provider-presentation.tsx";
import { BackfillNotices } from "./backfill-notices.tsx";
import { ImportFileLabel } from "./import-file-label.tsx";
import "../../styles/memory-import.css";
import type { MemoryImportViewProps } from "./view-types.ts";

registerEnglishCatalog(registerMemoryImportEnglish);

type MemoryCollection = {
  id: string;
  label: string;
  items: MemoryMigrationItem[];
};

function renderReadError(error: () => unknown) {
  return (
    <InlineAlert tone="danger" role="alert">
      <div>{t("memoryImport.loadFailed")}</div>
      {formatUiError(error())}
    </InlineAlert>
  );
}

function detailString(item: MemoryMigrationItem, key: string): string | undefined {
  const value = item.details?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function groupMemoryItems(items: readonly MemoryMigrationItem[]): MemoryCollection[] {
  const groups = new Map<string, MemoryCollection>();
  for (const item of items) {
    const id = detailString(item, "collectionId") ?? item.id;
    const label =
      detailString(item, "collectionLabel") ??
      detailString(item, "sourceLabel") ??
      t("memoryImport.unknownCollection");
    const group = groups.get(id) ?? { id, label, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  return [...groups.values()].toSorted((left, right) => left.label.localeCompare(right.label));
}

function providerLabel(provider: MemoryMigrationProviderPlan): string {
  return provider.providerId === "claude" ? t("memoryImport.claudeCode") : provider.label;
}

function countLabel(key: "fileCount" | "backfill.processedDayCount", count: number): string {
  return t(`memoryImport.${key}${count === 1 ? "One" : ""}`, {
    count: String(count),
  });
}

function artifactLabel(item: MemoryMigrationItem): string {
  const relativePath = detailString(item, "relativePath");
  if (relativePath) {
    return relativePath;
  }
  const pathValue = item.target ?? item.source ?? item.id;
  return pathValue.split(/[\\/]/u).at(-1) ?? pathValue;
}

function conflictReason(item: MemoryMigrationItem): string {
  if (item.status !== "conflict") {
    return "";
  }
  switch (item.reason) {
    case "target exists":
      return t("memoryImport.destinationExists");
    case "target is not a regular file":
      return t("memoryImport.destinationNotFile");
    default:
      return formatUiExternalText(item.reason);
  }
}

function Collection(props: {
  provider: MemoryMigrationProviderPlan;
  collection: MemoryCollection;
  selectedIds: ReadonlySet<string>;
  onToggle: MemoryImportViewProps["onToggleCollection"];
  readers: MemoryImportViewProps["collectionReaders"];
  disabled: boolean;
}) {
  const selectableIds = createMemo(() =>
    props.collection.items.filter((item) => item.status === "planned").map((item) => item.id),
  );
  const checked = () =>
    selectableIds().length > 0 && selectableIds().every((id) => props.selectedIds.has(id));
  const conflicts = () =>
    props.collection.items.filter((item) => item.status === "conflict").length;
  const initiallyOpen = () => props.collection.items.length <= 4;
  let details!: HTMLDetailsElement;
  let list!: HTMLUListElement;
  const fingerprint = createMemo(() => props.provider.planFingerprint);
  createEffect(
    () => {
      const readers = props.readers;
      const plan = fingerprint();
      return readers && plan
        ? {
            readers,
            entry: readers.entryKey(),
            scope: readers.scopeKey(),
            plan,
            open: initiallyOpen(),
          }
        : undefined;
    },
    (position) =>
      position?.readers.present({
        entry: position.entry,
        scope: position.scope,
        providerId: props.provider.providerId,
        collectionId: props.collection.id,
        fingerprint: position.plan,
        defaultOpen: position.open,
        details,
        list,
      }),
  );
  return (
    <div class="settings-row settings-row--stacked memory-import__collection">
      <div class="memory-import__collection-header">
        <label class="memory-import__collection-choice">
          <Checkbox
            checked={checked()}
            disabled={selectableIds().length === 0 || props.disabled}
            onChange={(event) =>
              props.onToggle(
                props.provider.providerId,
                selectableIds(),
                event.currentTarget.checked,
              )
            }
          />
          <span>
            <strong>{props.collection.label}</strong>
            <small>{countLabel("fileCount", props.collection.items.length)}</small>
          </span>
        </label>
        <Show when={conflicts() > 0}>
          <SettingsStatus
            kind="warn"
            label={t("memoryImport.alreadyImported", { count: String(conflicts()) })}
          />
        </Show>
      </div>
      <details
        ref={(element) => {
          details = element;
        }}
        open={initiallyOpen()}
      >
        <summary>{t("memoryImport.reviewFiles")}</summary>
        <ul
          ref={(element) => {
            list = element;
          }}
          class="memory-import__files"
        >
          <For each={props.collection.items} keyed={(item) => item.id}>
            {(item) => (
              <li>
                <span class="memory-import__file-icon" aria-hidden="true">
                  <Icon name="fileText" />
                </span>
                <ImportFileLabel path={artifactLabel(item())} source={item().source} />
                <span
                  class={[
                    "memory-import__file-status",
                    `memory-import__file-status--${item().status}`,
                  ]}
                >
                  {item().status === "planned"
                    ? t("memoryImport.ready")
                    : item().status === "conflict"
                      ? t("memoryImport.existing")
                      : item().status}
                </span>
                <Show when={conflictReason(item())}>
                  {(reason) => (
                    <small class="settings-row__value" style={{ "grid-column": "2" }}>
                      {reason()}
                    </small>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ul>
      </details>
    </div>
  );
}

function Result(props: { result: MigrationsMemoryApplyResult }) {
  const incomplete = () => props.result.summary.errors > 0 || props.result.summary.conflicts > 0;
  const details = () =>
    props.result.items.filter(
      (item) =>
        item.status === "error" ||
        item.status === "conflict" ||
        detailString(item, "recoveryRecordPath") !== undefined,
    );
  return (
    <div
      class={[
        "settings-row settings-row--stacked memory-import__result",
        { "memory-import__result--incomplete": incomplete() },
      ]}
      role={incomplete() ? "alert" : "status"}
    >
      <span aria-hidden="true">
        <Icon name={incomplete() ? "alertTriangle" : "check"} />
      </span>
      <div>
        <strong>
          {t(incomplete() ? "memoryImport.importIncomplete" : "memoryImport.importComplete")}
        </strong>
        <span>
          {incomplete()
            ? t("memoryImport.importedWithIssues", {
                conflicts: String(props.result.summary.conflicts),
                errors: String(props.result.summary.errors),
                migrated: String(props.result.summary.migrated),
              })
            : t("memoryImport.importedCount", { count: String(props.result.summary.migrated) })}
        </span>
        <Show when={props.result.reportDir}>
          <span class="memory-import__result-path">
            {t("memoryImport.reportSaved")}:{" "}
            <code title={props.result.reportDir}>{props.result.reportDir}</code>
          </span>
        </Show>
        <Show when={details().length > 0}>
          <ul class="memory-import__result-issues">
            <For each={details()} keyed={(item) => item.id}>
              {(item) => (
                <li>
                  <strong>{artifactLabel(item())}</strong>
                  <span>
                    {formatUiExternalText(item().reason ?? item().message, item().status)}
                  </span>
                  <For
                    each={
                      [
                        ["memoryImport.recoveryFile", "recoveryPath"],
                        ["memoryImport.recoveryJournal", "recoveryRecordPath"],
                        ["memoryImport.itemBackup", "backupPath"],
                      ] as const
                    }
                  >
                    {(pair) => (
                      <Show when={detailString(item(), pair[1])}>
                        {(path) => (
                          <span class="memory-import__result-artifact">
                            <span>{t(pair[0])}</span>
                            <code title={path()}>{path()}</code>
                          </span>
                        )}
                      </Show>
                    )}
                  </For>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </div>
  );
}

function Provider(props: { view: MemoryImportViewProps; provider: MemoryMigrationProviderPlan }) {
  const selectedIds = createMemo(
    () => new Set(props.view.selectedByProvider[props.provider.providerId] ?? []),
  );
  const groups = createMemo(() => groupMemoryItems(props.provider.items));
  const disabled = () =>
    props.view.loading ||
    props.view.applyingProviderId !== null ||
    props.view.error !== null ||
    props.view.backfillBusy === "apply" ||
    props.view.backfillBusy === "rollback" ||
    props.view.backfillRollbackPending;
  return (
    <div data-provider-id={props.provider.providerId}>
      <SettingsSection
        title={
          <span class="memory-import__provider-title">
            <ModelProviderIcon
              provider={props.provider.providerId}
              class="memory-import__provider-icon"
            />
            {providerLabel(props.provider)}
          </span>
        }
        description={t(
          props.provider.providerId === "codex"
            ? "memoryImport.codexDescription"
            : props.provider.providerId === "claude"
              ? "memoryImport.claudeDescription"
              : "memoryImport.providerFallback",
        )}
        actions={
          <Show when={!props.provider.error}>
            <SettingsStatus
              kind={props.provider.found ? "ok" : "muted"}
              label={
                props.provider.found
                  ? countLabel("fileCount", props.provider.items.length)
                  : t("memoryImport.notFound")
              }
            />
          </Show>
        }
      >
        <Show
          when={!props.provider.error}
          fallback={
            <InlineAlert tone="danger" role="alert">
              {formatUiExternalText(props.provider.error)}
            </InlineAlert>
          }
        >
          <Show
            when={props.provider.found}
            fallback={
              <SettingsEmpty message={props.provider.message ?? t("memoryImport.noMemoryFound")} />
            }
          >
            <Show when={props.provider.source}>
              <SettingsRow
                title={t("memoryImport.source")}
                control={<SettingsValue value={props.provider.source} mono />}
              />
            </Show>
            <Show when={props.provider.target}>
              <SettingsRow
                title={t("memoryImport.destination")}
                control={<SettingsValue value={`${props.provider.target}/memory/imports/`} mono />}
              />
            </Show>
            <For each={groups()}>
              {(group) => (
                <Collection
                  provider={props.provider}
                  collection={group}
                  selectedIds={selectedIds()}
                  onToggle={props.view.onToggleCollection}
                  readers={props.view.collectionReaders}
                  disabled={disabled()}
                />
              )}
            </For>
            <SettingsRow
              title={
                selectedIds().size > 0
                  ? t("memoryImport.selectedCount", { count: String(selectedIds().size) })
                  : t("memoryImport.selectAtLeastOne")
              }
              control={
                <button
                  class="btn primary"
                  data-test-id="memory-import-provider-button"
                  disabled={!props.view.connected || selectedIds().size === 0 || disabled()}
                  onClick={() => props.view.onRequestImport(props.provider.providerId)}
                >
                  {props.view.applyingProviderId === props.provider.providerId
                    ? t("common.importing")
                    : t("memoryImport.importSelected")}
                </button>
              }
            />
          </Show>
        </Show>
        <Show when={props.view.lastResults[props.provider.providerId]}>
          {(result) => <Result result={result()} />}
        </Show>
      </SettingsSection>
    </div>
  );
}

function Confirmation(props: { view: MemoryImportViewProps; backfill?: boolean }) {
  const provider = () =>
    props.backfill
      ? undefined
      : props.view.plan?.providers.find(
          (candidate) => candidate.providerId === props.view.pendingProviderId,
        );
  const title = () =>
    provider()
      ? t("memoryImport.confirmTitle", { provider: providerLabel(provider()!) })
      : t("memoryImport.backfill.rollbackConfirmTitle");
  const description = () =>
    provider()
      ? t("memoryImport.confirmDescription", {
          count: String(props.view.selectedByProvider[provider()!.providerId]?.length ?? 0),
        })
      : t("memoryImport.backfill.rollbackConfirmDescription");
  const busy = () =>
    props.view.applyingProviderId !== null || (props.backfill && props.view.backfillBusy !== null);
  const cancel = () => {
    if (props.backfill) {
      props.view.onBackfillRollbackCancel();
    } else if (props.view.applyingProviderId === null) {
      props.view.onCancelImport();
    }
  };
  return (
    <Show when={props.backfill ? props.view.backfillRollbackPending : provider()}>
      <openclaw-modal-dialog label={title()} description={description()} onModal-cancel={cancel}>
        <div class="oc-dialog memory-import__confirm">
          <DialogHeader
            title={title()}
            description={<p>{description()}</p>}
            closeDisabled={busy()}
            onClose={cancel}
          />
          <div class="oc-dialog__body">
            <div class={["callout", { warn: props.backfill || props.view.replaceExisting }]}>
              {t(
                props.backfill
                  ? "memoryImport.backfill.rollbackWarning"
                  : props.view.replaceExisting
                    ? "memoryImport.confirmReplace"
                    : "memoryImport.confirmBackup",
              )}
            </div>
            <Show when={!props.backfill && props.view.applyError}>
              <InlineAlert tone="danger" role="alert">
                <div>{t("memoryImport.importFailed")}</div>
                {props.view.applyError}
              </InlineAlert>
            </Show>
          </div>
          <openclaw-modal-actions class="oc-dialog__footer">
            <button class="btn" disabled={busy()} onClick={cancel}>
              {t("common.cancel")}
            </button>
            <button
              class={["btn", props.backfill || props.view.replaceExisting ? "danger" : "primary"]}
              data-test-id={
                props.backfill ? "memory-backfill-rollback-confirm" : "memory-import-confirm"
              }
              disabled={!props.view.connected || busy()}
              onClick={() =>
                props.backfill
                  ? props.view.onBackfillRollbackConfirm()
                  : props.view.onConfirmImport()
              }
            >
              {t(props.backfill ? "memoryImport.backfill.rollback" : "memoryImport.confirmImport")}
            </button>
          </openclaw-modal-actions>
        </div>
      </openclaw-modal-dialog>
    </Show>
  );
}

function IntroSection(props: { view: MemoryImportViewProps }) {
  const busy = () =>
    props.view.loading ||
    props.view.applyingProviderId !== null ||
    props.view.backfillBusy !== null;
  return (
    <SettingsSection
      title={t("memoryImport.title")}
      description={t("memoryImport.subtitle")}
      actions={
        <RefreshButton
          label={t("common.refresh")}
          busy={props.view.loading}
          disabled={!props.view.connected || busy()}
          onClick={() => props.view.onRefresh()}
        />
      }
    >
      <Show
        when={
          props.view.agents.length > 1 ||
          (props.view.agents.length === 1 && !props.view.selectedAgentId)
        }
      >
        <SettingsRow
          title={t("memoryImport.agent")}
          control={
            <openclaw-agent-select
              class="agent-select--settings"
              name="memory-import-agent"
              prop:options={props.view.agents.map((agent) => ({
                value: agent.id,
                label: normalizeAgentLabel(agent),
                agent,
              }))}
              prop:value={props.view.selectedAgentId ?? ""}
              prop:placeholder={t("memoryImport.chooseAgent")}
              prop:accessibleLabel={t("memoryImport.agent")}
              prop:disabled={busy()}
              prop:onSelect={props.view.onSelectAgent}
            />
          }
        />
      </Show>
      <SettingsToggleRow
        title={t("memoryImport.replaceExisting")}
        description={t("memoryImport.replaceHint")}
        checked={props.view.replaceExisting}
        disabled={busy()}
        onChange={props.view.onReplaceExisting}
      />
    </SettingsSection>
  );
}

function BackfillSection(props: { view: MemoryImportViewProps }) {
  const busy = () => props.view.backfillBusy !== null || props.view.applyingProviderId !== null;
  return (
    <div data-test-id="memory-session-backfill">
      <SettingsSection
        title={t("memoryImport.backfill.title")}
        description={t("memoryImport.backfill.subtitle")}
      >
        <Show
          when={props.view.backfillAvailable}
          fallback={<SettingsEmpty message={t("memoryImport.backfill.unavailable")} />}
        >
          <SettingsRow
            title={t("memoryImport.backfill.dateRange")}
            description={t("memoryImport.backfill.dateRangeHint")}
            control={
              <div class="memory-import__backfill-dates">
                <label>
                  <span>{t("memoryImport.backfill.from")}</span>
                  <input
                    class="input"
                    type="date"
                    value={props.view.backfillFrom}
                    disabled={busy()}
                    onInput={(event) => props.view.onBackfillFromChange(event.currentTarget.value)}
                  />
                </label>
                <label>
                  <span>{t("memoryImport.backfill.to")}</span>
                  <input
                    class="input"
                    type="date"
                    value={props.view.backfillTo}
                    disabled={busy()}
                    onInput={(event) => props.view.onBackfillToChange(event.currentTarget.value)}
                  />
                </label>
              </div>
            }
          />
          <SettingsRow
            title={t("memoryImport.backfill.actions")}
            control={
              <div class="memory-import__backfill-actions">
                <button
                  class="btn"
                  data-test-id="memory-backfill-preview"
                  disabled={!props.view.connected || busy()}
                  onClick={() => props.view.onBackfillPreview()}
                >
                  {t(
                    props.view.backfillBusy === "preview"
                      ? "memoryImport.backfill.previewing"
                      : "memoryImport.backfill.preview",
                  )}
                </button>
                <button
                  class="btn primary"
                  data-test-id="memory-backfill-apply"
                  disabled={!props.view.connected || busy()}
                  onClick={() => props.view.onBackfillApply()}
                >
                  {t(
                    props.view.backfillBusy === "apply"
                      ? "memoryImport.backfill.applying"
                      : "memoryImport.backfill.apply",
                  )}
                </button>
                <button
                  class="btn danger"
                  data-test-id="memory-backfill-rollback"
                  disabled={!props.view.connected || busy()}
                  onClick={() => props.view.onBackfillRollbackRequest()}
                >
                  {t("memoryImport.backfill.rollback")}
                </button>
              </div>
            }
          />
          <Show when={props.view.backfillError}>
            <InlineAlert tone="danger" role="alert">
              <div>{t("memoryImport.backfillFailed")}</div>
              {props.view.backfillError}
            </InlineAlert>
          </Show>
          <Errored fallback={renderReadError}>
            <Loading on={props.view.readScope}>
              <Show when={props.view.readPreview()}>
                {(result) => (
                  <div class="settings-row settings-row--stacked memory-import__backfill-preview">
                    <strong role="status">
                      {t("memoryImport.backfill.previewSummary", {
                        candidates: String(result().candidates),
                        days: String(result().days),
                      })}
                    </strong>
                    <Show
                      when={result().perDay.length > 0}
                      fallback={<span>{t("memoryImport.backfill.noCandidates")}</span>}
                    >
                      <ul>
                        <For each={result().perDay} keyed={(day) => day.day}>
                          {(day) => (
                            <li>
                              <div>
                                <strong>{day().day}</strong>
                                <span>
                                  {t("memoryImport.backfill.candidateCount", {
                                    count: String(day().candidateCount),
                                  })}
                                </span>
                              </div>
                              <Show when={day().sample.length > 0}>
                                <ul>
                                  <For each={day().sample}>{(sample) => <li>{sample}</li>}</For>
                                </ul>
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                    <BackfillNotices
                      hasLegacyMatches={Boolean(result().legacyProgress?.length)}
                      truncated={result().truncated}
                    />
                  </div>
                )}
              </Show>
            </Loading>
          </Errored>
          <Show when={props.view.backfillProgress}>
            {(progress) => (
              <div
                class="settings-row settings-row--stacked memory-import__backfill-progress"
                role="status"
              >
                <strong>
                  {progress().complete
                    ? t("memoryImport.backfill.complete", { count: String(progress().staged) })
                    : t("memoryImport.backfill.progress", {
                        days: String(progress().days),
                        staged: String(progress().staged),
                      })}
                </strong>
                <span>
                  {t("memoryImport.backfill.processedCandidates", {
                    count: String(progress().candidates),
                  })}{" "}
                  · {countLabel("backfill.processedDayCount", progress().days)}
                </span>
                <BackfillNotices hasLegacyMatches={progress().hasLegacyMatches} />
              </div>
            )}
          </Show>
          <Show when={props.view.backfillRollbackResult}>
            {(rollback) => (
              <div class="settings-row settings-row--stacked" role="status">
                <strong>{t("memoryImport.backfill.rollbackComplete")}</strong>
                <span>
                  {t("memoryImport.backfill.rollbackCounts", {
                    diary: String(rollback().removedDiaryEntries),
                    staged: String(rollback().removedStagedEntries),
                  })}
                </span>
              </div>
            )}
          </Show>
        </Show>
      </SettingsSection>
      <Confirmation view={props.view} backfill />
    </div>
  );
}

export function MemoryImport(props: MemoryImportViewProps) {
  return (
    <Show
      when={props.canAdmin}
      fallback={
        <SettingsPage>
          <SettingsEmpty
            message={t(
              props.actorAuth && !hasOperatorAdminAccess(props.actorAuth)
                ? "memoryImport.adminRequired"
                : "memoryImport.disconnected",
            )}
          />
        </SettingsPage>
      }
    >
      <div class="memory-import" data-test-id="memory-import-page">
        <SettingsPage>
          <IntroSection view={props} />
          <Show when={props.selectedAgentId}>
            <BackfillSection view={props} />
          </Show>
          <Show when={props.error}>
            <InlineAlert tone="danger" role="alert">
              <div>{t("memoryImport.loadFailed")}</div>
              {props.error}
            </InlineAlert>
          </Show>
          <Show when={props.applyError && !props.pendingProviderId}>
            <InlineAlert tone="danger" role="alert">
              <div>{t("memoryImport.importFailed")}</div>
              {props.applyError}
            </InlineAlert>
          </Show>
          <Errored fallback={renderReadError}>
            <Loading
              on={[props.readScope, props.loading && !props.plan]}
              fallback={
                <div class="settings-group memory-import__loading" aria-busy="true">
                  <div class="skeleton memory-import__skeleton" />
                  <div class="skeleton memory-import__skeleton" />
                </div>
              }
            >
              <For
                each={props.readPlan()?.providers ?? []}
                keyed={(provider) => provider.providerId}
              >
                {(provider) => <Provider view={props} provider={provider()} />}
              </For>
            </Loading>
          </Errored>
          <Confirmation view={props} />
        </SettingsPage>
      </div>
    </Show>
  );
}
