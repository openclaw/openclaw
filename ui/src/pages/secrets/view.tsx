import { createMemo, For, Loading, Show } from "solid-js";
import type { SecretStoreEntry } from "../../../../packages/gateway-protocol/src/index.js";
import { SensitiveInput } from "../../components/sensitive-input.tsx";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import "../../components/modal-dialog.tsx";
import { Radio } from "../../components/solid/radio.tsx";
import {
  DocsLink,
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsSection,
  SettingsStatus,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { formatRelativeTimestamp } from "../../lib/reactive/format.ts";
import { getLocale, t } from "../../lib/reactive/i18n.ts";
import type {
  SecretsStoreBulkPreviewEntry,
  SecretsStoreState,
} from "../../lib/secrets-store/index.ts";
import "../../styles/secrets-store.css";
import type { JSX as SolidJSX } from "../../types/solid-elements.d.ts";
import type { SecretsPageState } from "./state.ts";

type SecretsStoreViewProps = {
  state: SecretsPageState;
  scope: SecretsStoreState;
  read: () => readonly SecretStoreEntry[];
  busy: boolean;
  onSubmit: (bulk: boolean) => void;
  onRemove: (entry: SecretStoreEntry) => void;
  bulkEntries?: readonly SecretsStoreBulkPreviewEntry[];
  bulkSecretCount: number;
  bulkEntryCount: number;
  bulkInvalidNames: readonly string[];
};

const DOCS_URL = "https://docs.openclaw.ai/gateway/secrets#shared-secret-store";
const MASKED_PREVIEW_VALUE = "••••••••";

function TextAreaField(props: {
  view: SecretsStoreViewProps;
  field: "hosts" | "bulk";
  autofocus?: boolean;
  onInputRef?: (element: HTMLTextAreaElement) => void;
}) {
  const name = () => (props.field === "hosts" ? "allowed-hosts" : "bulk-values");
  const value = () =>
    props.field === "hosts" ? props.view.state.draft.allowedHosts : props.view.state.bulkRaw;
  const input = (next: string) => {
    if (props.field === "hosts") {
      props.view.state.act((state) => state.patchDraft({ allowedHosts: next }));
    } else {
      props.view.state.act((state) => {
        state.bulkRaw = next;
        state.formError = null;
      });
    }
  };
  return (
    <label class="secrets-store-field">
      <span>{t(props.field === "hosts" ? "secretsStore.allowedHosts" : "secretsStore.value")}</span>
      <textarea
        ref={props.onInputRef}
        class={[
          "settings-input",
          `secrets-store-dialog__${props.field}`,
          { mono: props.field === "hosts" },
        ]}
        name={name()}
        autocomplete="off"
        spellcheck="false"
        autofocus={props.autofocus ?? props.field === "bulk"}
        placeholder={
          props.field === "hosts" ? t("secretsStore.allowedHostsPlaceholder") : undefined
        }
        disabled={props.view.busy}
        value={value()}
        onInput={(event) => input(event.currentTarget.value)}
      />
      <Show when={props.field === "hosts"}>
        <small>{t("secretsStore.allowedHostsHint")}</small>
      </Show>
    </label>
  );
}

function SecretValueField(props: { view: SecretsStoreViewProps }) {
  return (
    <div class="secrets-store-field">
      <label for="secrets-store-value">{t("secretsStore.value")}</label>
      <SensitiveInput
        id="secrets-store-value"
        name="value"
        multiline
        value={props.view.state.draft.value}
        revealed={props.view.state.valueRevealed}
        disabled={props.view.busy}
        onInput={(next) => props.view.state.act((state) => state.patchDraft({ value: next }))}
        onToggle={() => props.view.state.act((state) => state.toggleValueRevealed())}
      />
    </div>
  );
}

function updatedLabel(entry: SecretStoreEntry): string {
  const relative = formatRelativeTimestamp(entry.updatedAtMs, { fallback: t("common.unknown") });
  return entry.updatedBy
    ? t("secretsStore.by", { time: relative, name: entry.updatedBy })
    : relative;
}

function EntryMenu(props: { view: SecretsStoreViewProps; entry: SecretStoreEntry }) {
  const canSet = () => props.view.state.canCall("secrets.store.set");
  const canHosts = () => props.entry.kind === "secret" && props.view.state.canEditAllowedHosts;
  const canDelete = () => props.view.state.canCall("secrets.store.delete");
  return (
    <Show when={canSet() || canHosts() || canDelete()}>
      <Menu
        id={`secret-actions-${props.entry.name}`}
        lazy
        class="secrets-store__menu"
        placement="bottom-end"
        label={`${t("secretsStore.actions")}: ${props.entry.name}`}
        triggerClass="btn btn--sm btn--ghost secrets-store__menu-trigger"
        triggerAttributes={{ title: t("secretsStore.actions") }}
        trigger={<Icon name="moreHorizontal" />}
        disabled={props.view.busy}
        items={[
          ...(canSet()
            ? [
                {
                  id: "edit",
                  label: t(
                    props.entry.kind === "secret"
                      ? "secretsStore.replaceValue"
                      : "secretsStore.edit",
                  ),
                },
              ]
            : []),
          ...(canHosts() ? [{ id: "hosts", label: t("secretsStore.editAllowedHosts") }] : []),
          ...(canDelete()
            ? [{ id: "delete", label: t("common.delete"), variant: "danger" as const }]
            : []),
        ]}
        onSelect={(item) => {
          if (item.id === "edit" && canSet()) {
            const entry = props.entry;
            props.view.state.act((state) => state.openEntry(entry));
          } else if (item.id === "hosts" && canHosts()) {
            const entry = props.entry;
            props.view.state.act((state) => state.openAllowedHosts(entry));
          } else if (item.id === "delete" && canDelete()) {
            props.view.onRemove(props.entry);
          }
        }}
      />
    </Show>
  );
}

function SecretsTable(props: SecretsStoreViewProps) {
  const timestamp = createMemo(
    () => {
      // Refresh the system timezone with the inventory.
      props.read();
      return new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" });
    },
    { lazy: true },
  );
  return (
    <Show
      when={props.state.canCall("secrets.store.list")}
      fallback={<SettingsUnavailable message={props.state.unavailableMessage()} />}
    >
      <Loading on={props.scope} fallback={<SettingsLoadingSkeleton />}>
        <Show
          when={props.read().length > 0}
          fallback={
            <Show when={props.state.store.loaded}>
              <SettingsEmpty
                message={
                  <>
                    {t("secretsStore.empty")} <DocsLink url={DOCS_URL}>{t("common.docs")}</DocsLink>
                  </>
                }
              />
            </Show>
          }
        >
          <div class="secrets-store__list" role="list">
            <For each={props.read()} keyed={(entry) => entry.name}>
              {(entry) => {
                const secret = () => entry().kind === "secret";
                const detail = () => {
                  const item = entry();
                  return item.kind === "env" ? item.value : item.allowedHosts?.join(", ");
                };
                const nameEnd = () => {
                  const name = entry().name,
                    underscore = name.lastIndexOf("_");
                  return underscore > 0 && name.length - underscore <= 16
                    ? underscore
                    : Math.max(0, name.length - 10);
                };
                return (
                  <div
                    class="settings-row secrets-store__row"
                    id={`secretsPage.entries.${entry().name}`}
                    role="listitem"
                    aria-label={entry().name}
                  >
                    <div class="settings-row__text">
                      <code class="settings-row__title secrets-store__name" title={entry().name}>
                        <Show when={!secret()} fallback={entry().name}>
                          <span class="secrets-store__env-name">
                            <span>{entry().name.slice(0, nameEnd())}</span>
                            <span>{entry().name.slice(nameEnd())}</span>
                          </span>
                        </Show>
                      </code>
                      <div
                        class={[
                          "settings-row__desc",
                          "secrets-store__meta",
                          {
                            "secrets-store__meta--flow": secret(),
                            "secrets-store__meta--attributed":
                              !secret() && Boolean(entry().updatedBy),
                          },
                        ]}
                      >
                        <Show when={detail()}>
                          {(text) => (
                            <>
                              <span
                                class={[
                                  "secrets-store__value",
                                  { "secrets-store__value--hosts": secret() },
                                ]}
                                title={text()}
                              >
                                {text()}
                              </span>
                              <span class="secrets-store__separator" aria-hidden="true">
                                ·
                              </span>
                            </>
                          )}
                        </Show>
                        <Show
                          when={!secret() && entry().updatedBy}
                          fallback={
                            <time
                              class="secrets-store__updated"
                              datetime={new Date(entry().updatedAtMs).toISOString()}
                              title={timestamp().format(entry().updatedAtMs)}
                            >
                              {updatedLabel(entry())}
                            </time>
                          }
                        >
                          <details class="secrets-store__updated secrets-store__attribution">
                            <summary title={updatedLabel(entry())}>
                              <time datetime={new Date(entry().updatedAtMs).toISOString()}>
                                {updatedLabel(entry())}
                              </time>
                            </summary>
                            <span>
                              {entry().updatedBy} · {timestamp().format(entry().updatedAtMs)}
                            </span>
                          </details>
                        </Show>
                      </div>
                    </div>
                    <div class="settings-row__control">
                      <SettingsStatus
                        kind={secret() ? "muted" : "warn"}
                        label={t(
                          secret() ? "secretsStore.protectedSecret" : "secretsStore.agentReadable",
                        )}
                      />
                      <EntryMenu view={props} entry={entry()} />
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </Loading>
    </Show>
  );
}

function bulkSubmitLabel(protectedCount: number, readableCount: number): string {
  if (protectedCount > 0 && readableCount > 0) {
    return t("secretsStore.bulkSaveMixed", {
      protected: String(protectedCount),
      readable: String(readableCount),
    });
  }
  if (protectedCount > 0) {
    return t(
      protectedCount === 1 ? "secretsStore.bulkSaveProtectedOne" : "secretsStore.bulkSaveProtected",
      { count: String(protectedCount) },
    );
  }
  if (readableCount > 0) {
    return t(
      readableCount === 1 ? "secretsStore.bulkSaveReadableOne" : "secretsStore.bulkSaveReadable",
      { count: String(readableCount) },
    );
  }
  return t("common.save");
}

function SecretDialog(props: {
  view: SecretsStoreViewProps;
  bulk?: boolean;
  initialFocus: () => HTMLElement;
  children: SolidJSX.Element;
}) {
  const title = () =>
    t(
      props.bulk
        ? "secretsStore.bulk"
        : props.view.state.dialogMode === "hosts"
          ? "secretsStore.editAllowedHosts"
          : props.view.state.dialogMode === "edit"
            ? props.view.state.editingEntryKind === "secret"
              ? "secretsStore.replaceDialogTitle"
              : "secretsStore.editDialogTitle"
            : "secretsStore.addDialogTitle",
    );
  const submitLabel = () => {
    if (props.view.busy) {
      return t("common.saving");
    }
    if (props.bulk) {
      const readableCount = Math.max(0, props.view.bulkEntryCount - props.view.bulkSecretCount);
      return bulkSubmitLabel(props.view.bulkSecretCount, readableCount);
    }
    return t("common.save");
  };
  const close = () => {
    const bulk = props.bulk;
    props.view.state.act((state) => state.closeDialog(bulk));
  };
  return (
    <openclaw-modal-dialog
      prop:initialFocus={props.initialFocus}
      label={title()}
      description={
        props.bulk || props.view.state.dialogMode === "hosts" ? undefined : t("secretsStore.hint")
      }
      onModal-cancel={close}
    >
      <form
        class="oc-dialog secrets-store-dialog"
        aria-busy={props.view.busy ? "true" : "false"}
        onSubmit={(event) => {
          event.preventDefault();
          props.view.onSubmit(Boolean(props.bulk));
        }}
      >
        <DialogHeader title={title()} closeDisabled={props.view.busy} onClose={close} />
        <div class="oc-dialog__body">
          {props.children}
          <Show when={props.view.state.formError}>
            <InlineAlert tone="danger" role="alert">
              {props.view.state.formError}
            </InlineAlert>
          </Show>
        </div>
        <openclaw-modal-actions class="oc-dialog__footer">
          <button class="btn" type="button" disabled={props.view.busy} onClick={close}>
            {t("common.cancel")}
          </button>
          <button
            class="btn primary"
            type="submit"
            disabled={
              props.view.busy ||
              (!props.bulk &&
                props.view.state.dialogMode === "hosts" &&
                !props.view.state.canEditAllowedHosts) ||
              Boolean(
                props.bulk &&
                (!props.view.state.canBulkImport ||
                  !props.view.bulkEntryCount ||
                  props.view.bulkInvalidNames.length > 0),
              )
            }
          >
            {submitLabel()}
          </button>
        </openclaw-modal-actions>
      </form>
    </openclaw-modal-dialog>
  );
}

function EntryDialog(props: SecretsStoreViewProps) {
  let nameInput!: HTMLInputElement;
  let hostsInput!: HTMLTextAreaElement;
  const hostsOnly = () => props.state.dialogMode === "hosts";
  return (
    <Show when={props.state.dialogMode}>
      <SecretDialog view={props} initialFocus={() => (hostsOnly() ? hostsInput : nameInput)}>
        <label class="secrets-store-field">
          <span>{t("secretsStore.name")}</span>
          <input
            ref={(element) => {
              nameInput = element;
            }}
            class="settings-input mono"
            name="name"
            autocomplete="off"
            spellcheck="false"
            autofocus={!hostsOnly()}
            readonly={props.state.dialogMode !== "add"}
            disabled={props.busy}
            value={props.state.draft.name}
            onInput={(event) =>
              props.state.act((state) => state.patchDraft({ name: event.currentTarget.value }))
            }
          />
        </label>
        <Show
          when={!hostsOnly()}
          fallback={
            <TextAreaField
              view={props}
              field="hosts"
              autofocus
              onInputRef={(element) => {
                hostsInput = element;
              }}
            />
          }
        >
          <SecretValueField view={props} />
          <Show
            when={
              props.state.dialogMode === "edit" &&
              props.state.editingEntryKind === "secret" &&
              props.state.canEditAllowedHosts
            }
          >
            <button
              class="settings-row__desc-action secrets-store-dialog__hosts-link"
              type="button"
              disabled={props.busy}
              onClick={() => props.state.act((state) => state.switchEditToAllowedHosts())}
            >
              {t("secretsStore.editAllowedHostsOnly")}
            </button>
          </Show>
          <fieldset class="secrets-store-modes">
            <legend>{t("secretsStore.accessMode")}</legend>
            <For each={["secret", "env"] as const} keyed={false}>
              {(kind) => (
                <Radio
                  class={[
                    "secrets-store-mode",
                    {
                      "secrets-store-mode--selected": props.state.draft.kind === kind(),
                      "secrets-store-mode--risk":
                        props.state.draft.kind === kind() && kind() === "env",
                    },
                  ]}
                  name="access-mode"
                  value={kind()}
                  checked={props.state.draft.kind === kind()}
                  disabled={props.busy}
                  onChange={() => {
                    const selectedKind = kind();
                    props.state.act((state) => state.patchDraft({ kind: selectedKind }));
                  }}
                >
                  <span>
                    <strong>
                      {t(
                        kind() === "secret"
                          ? "secretsStore.protectedSecret"
                          : "secretsStore.agentReadable",
                      )}
                    </strong>
                    <small>
                      {t(
                        kind() === "secret"
                          ? "secretsStore.protectedSecretHint"
                          : "secretsStore.agentReadableHint",
                      )}
                    </small>
                  </span>
                </Radio>
              )}
            </For>
          </fieldset>
          <Show when={props.state.draft.kind === "secret"}>
            <TextAreaField view={props} field="hosts" />
          </Show>
        </Show>
      </SecretDialog>
    </Show>
  );
}

function BulkPreviewGroup(props: {
  title: string;
  entries: readonly SecretsStoreBulkPreviewEntry[];
  kind: "secret" | "env";
}) {
  return (
    <div class="secrets-store-bulk__group" data-bulk-preview-group={props.kind}>
      <span class="secrets-store-bulk__group-title">{props.title}</span>
      <ul class="secrets-store-bulk__list">
        <For each={props.entries} keyed={(entry) => entry.name}>
          {(entry) => (
            <li class="secrets-store-bulk__item">
              <code class="secrets-store-bulk__item-name">{entry().name}</code>
              <span class="secrets-store-bulk__item-meta">
                <Show when={entry().preservedKind}>
                  <span class="secrets-store-bulk__kept">
                    {t(
                      entry().kind === "secret"
                        ? "secretsStore.bulkPreviewKeptProtected"
                        : "secretsStore.bulkPreviewKeptReadable",
                    )}
                  </span>{" "}
                </Show>
                <span class="secrets-store-bulk__mask">
                  {entry().value.length > 0
                    ? MASKED_PREVIEW_VALUE
                    : t("secretsStore.bulkPreviewEmptyValue")}
                </span>
              </span>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

function BulkDialog(props: SecretsStoreViewProps) {
  let bulkInput!: HTMLTextAreaElement;
  const entries = createMemo(() => props.bulkEntries ?? props.state.bulkParsed.entries);
  const readableEntries = createMemo(() => entries().filter((entry) => entry.kind === "env"));
  const protectedEntries = createMemo(() => entries().filter((entry) => entry.kind === "secret"));
  return (
    <Show when={props.state.bulkOpen}>
      <SecretDialog view={props} bulk initialFocus={() => bulkInput}>
        <TextAreaField
          view={props}
          field="bulk"
          onInputRef={(element) => {
            bulkInput = element;
          }}
        />
        <Show when={props.state.canBulkImport}>
          <div class="secrets-store-bulk__summary" aria-live="polite">
            {t(props.bulkSecretCount === 1 ? "secretsStore.detectedOne" : "secretsStore.detected", {
              count: String(props.bulkSecretCount),
            })}
          </div>
        </Show>
        <label class="secrets-store-checkbox">
          <Checkbox
            checked={props.state.bulkAutoDetect}
            disabled={props.busy}
            onChange={(event) =>
              props.state.act((state) => {
                state.bulkAutoDetect = event.currentTarget.checked;
                state.formError = null;
              })
            }
          />
          <span>
            <strong>{t("secretsStore.detect")}</strong>
          </span>
        </label>
        <Show
          when={
            props.state.canBulkImport && entries().length > 0 && props.bulkInvalidNames.length === 0
          }
        >
          <div class="secrets-store-bulk__preview" aria-label={t("secretsStore.bulkPreviewTitle")}>
            <Show when={readableEntries().length > 0}>
              <InlineAlert tone="warning">
                {t("secretsStore.bulkPreviewAgentReadableWarning")}
              </InlineAlert>
              <BulkPreviewGroup
                kind="env"
                title={t("secretsStore.bulkPreviewAgentReadable", {
                  count: String(readableEntries().length),
                })}
                entries={readableEntries()}
              />
            </Show>
            <Show when={protectedEntries().length > 0}>
              <BulkPreviewGroup
                kind="secret"
                title={t("secretsStore.bulkPreviewProtected", {
                  count: String(protectedEntries().length),
                })}
                entries={protectedEntries()}
              />
            </Show>
          </div>
        </Show>
        <Show when={props.bulkInvalidNames.length > 0}>
          <InlineAlert tone="danger" role="alert">
            {t("secretsStore.badName")} {props.bulkInvalidNames.join(", ")}
          </InlineAlert>
        </Show>
      </SecretDialog>
    </Show>
  );
}

export function SecretsStore(props: SecretsStoreViewProps) {
  return (
    <>
      <SettingsPage wide>
        <Show when={props.state.store.error}>
          <InlineAlert tone="danger" class="secrets-store__message" role="alert">
            <span>{props.state.store.error}</span>
            <Show when={props.state.canCall("secrets.store.list")}>
              <button
                class="btn btn--sm"
                type="button"
                onClick={() => {
                  if (props.state.canCall("secrets.store.list")) {
                    props.state.reload();
                  }
                }}
              >
                {t("common.retry")}
              </button>
            </Show>
          </InlineAlert>
        </Show>
        <Show when={props.state.notice}>
          <InlineAlert
            tone="success"
            class="secrets-store__message"
            role="status"
            aria-live="polite"
          >
            {props.state.notice}
          </InlineAlert>
        </Show>
        <SettingsSection
          actions={
            <Show when={props.state.canCall("secrets.store.set")}>
              <>
                <button
                  class="btn btn--sm"
                  type="button"
                  disabled={props.busy || !props.state.canBulkImport}
                  onClick={() => props.state.act((state) => state.openBulk())}
                >
                  {t("secretsStore.bulk")}
                </button>
                <button
                  class="btn btn--sm primary"
                  type="button"
                  disabled={props.busy}
                  onClick={() => props.state.act((state) => state.openEntry())}
                >
                  <Icon name="plus" /> {t("secretsStore.add")}
                </button>
              </>
            </Show>
          }
        >
          <SecretsTable {...props} />
        </SettingsSection>
      </SettingsPage>
      <EntryDialog {...props} />
      <BulkDialog {...props} />
    </>
  );
}
