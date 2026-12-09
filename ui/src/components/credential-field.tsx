import {
  createMemo,
  createSignal,
  createUniqueId,
  Errored,
  For,
  Loading,
  refresh,
  Show,
} from "solid-js";
import type { SecretsStoreReferencesResult } from "../../../packages/gateway-protocol/src/index.ts";
import { isSecretRef } from "../../../src/config/types.secrets.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { hasOperatorAdminAccess } from "../app/operator-access.ts";
import { REDACTED_SENTINEL } from "../lib/config-form-utils.ts";
import { formatUiError } from "../lib/format-error.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import {
  isNewStoredCredential,
  type CredentialDraft,
} from "../lib/secrets-store/credential-draft.ts";
import { secretInputProps } from "./config-form.secret-field.tsx";
import { Icon } from "./solid/icon.tsx";
import { Popover, type PopoverHandle } from "./solid/popover.tsx";
import "./credential-field.css";

export function CredentialField(props: {
  client?: Pick<GatewayBrowserClient, "request"> | null;
  value: CredentialDraft;
  label: string;
  compact?: boolean;
  secretNames?: readonly string[];
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  required?: boolean;
  readonly?: boolean;
  readonlyReferenceName?: string;
  placeholder?: string;
  inputRef?: (input: HTMLInputElement) => void;
  onInput: (value: CredentialDraft) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
}) {
  const app = useOptionalApplication();
  const gateway = app ? projectOwner(app.gateway, (owner) => owner.snapshot) : undefined;
  const client = createMemo(() => {
    if (props.client !== undefined) {
      return props.client;
    }
    const snapshot = gateway?.read();
    return snapshot?.phase === "connected" && hasOperatorAdminAccess(snapshot.hello?.auth ?? null)
      ? snapshot.client
      : null;
  });
  const catalog = createMemo(
    () =>
      client()?.request<SecretsStoreReferencesResult>("secrets.store.references", {}) ?? {
        provider: "default",
        entries: [],
      },
  );
  const [query, setQuery] = createSignal("");
  const [revealed, setRevealed] = createSignal(false);
  const id = createUniqueId();
  const secretProps = secretInputProps(() => true);
  let popover: PopoverHandle | undefined;
  const reference = () => (isSecretRef(props.value) ? props.value : undefined);
  const referenceName = () => {
    const name = reference()?.id;
    return name === REDACTED_SENTINEL
      ? (props.readonlyReferenceName ?? t("configForm.structuredSecretFile"))
      : (name ?? props.readonlyReferenceName);
  };
  const draft = () => (isNewStoredCredential(props.value) ? props.value : undefined);
  const text = () => (typeof props.value === "string" ? props.value : (draft()?.value ?? ""));
  const disabled = () => props.disabled || props.readonly;
  const choose = (value: CredentialDraft) => {
    setRevealed(false);
    props.onInput(value);
    popover?.hide();
  };
  const matches = (data: SecretsStoreReferencesResult) => {
    const filter = query().trim().toLowerCase();
    const suggested = new Set(props.secretNames ?? []);
    return data.entries
      .filter((entry) => entry.name.toLowerCase().includes(filter))
      .toSorted(
        (a, b) =>
          Number(suggested.has(b.name)) - Number(suggested.has(a.name)) ||
          a.name.localeCompare(b.name),
      );
  };
  const reloadCatalog = () => {
    void refresh(catalog).catch(() => undefined);
  };
  const failed = (error: () => unknown, retry: () => void) => (
    <div class="field credential-field__message" role="alert">
      {formatUiError(error())}
      <button
        type="button"
        class="btn btn--sm"
        onClick={() => {
          reloadCatalog();
          retry();
        }}
      >
        {t("common.retry")}
      </button>
    </div>
  );
  return (
    <div class="field credential-field">
      <div class="row credential-field__control">
        <Show
          when={referenceName()}
          fallback={
            <input
              class="input settings-input"
              id={`credential-input-${id}`}
              type={revealed() ? "text" : "password"}
              {...secretProps}
              aria-label={props.label}
              aria-invalid={props.invalid ? "true" : undefined}
              aria-describedby={props.describedBy}
              required={props.required}
              placeholder={props.placeholder}
              readonly={props.readonly}
              disabled={props.disabled}
              ref={(element) => props.inputRef?.(element)}
              value={text()}
              onKeyDown={(event) => props.onKeyDown?.(event)}
              onInput={(event) => {
                if (!text() || !event.currentTarget.value) {
                  setRevealed(false);
                }
                props.onInput(
                  draft()
                    ? { ...draft()!, value: event.currentTarget.value }
                    : event.currentTarget.value,
                );
              }}
            />
          }
        >
          {(ref) => (
            <output
              class="input settings-input credential-field__reference"
              aria-label={props.label}
              aria-invalid={props.invalid ? "true" : undefined}
              aria-describedby={props.describedBy}
            >
              <code>{ref()}</code>
            </output>
          )}
        </Show>
        <Show when={!reference() && text() && !props.readonly}>
          <button
            type="button"
            class="btn btn--sm credential-field__reveal"
            aria-label={t(revealed() ? "configForm.hideValue" : "configForm.revealValue")}
            aria-controls={`credential-input-${id}`}
            aria-pressed={revealed() ? "true" : "false"}
            disabled={props.disabled}
            onClick={() => setRevealed((value) => !value)}
          >
            <Icon name={revealed() ? "eyeOff" : "eye"} />
          </button>
        </Show>
        <Show when={client()}>
          <Popover
            id={`credential-${id}`}
            label={t("secretsStore.credential.choose")}
            triggerTitle={t("secretsStore.credential.choose")}
            triggerClass="btn btn--sm credential-field__picker"
            disabled={disabled()}
            ref={(handle) => {
              popover = handle;
            }}
            onOpenChange={(open) => {
              if (open) {
                reloadCatalog();
              }
            }}
            trigger={
              <>
                <Icon name="key" />
                <Show when={!props.compact}>
                  <span>{t("secretsStore.credential.saved")}</span>
                </Show>
                <Icon name="chevronDown" />
              </>
            }
            class="credential-field__popover"
          >
            <div class="field credential-field">
              <label class="field">
                <span>{t("secretsStore.credential.search")}</span>
                <input
                  class="input"
                  type="search"
                  aria-label={t("secretsStore.credential.search")}
                  value={query()}
                  onInput={(event) => setQuery(event.currentTarget.value)}
                />
              </label>
              <Errored fallback={failed}>
                <Loading fallback={<p role="status">{t("common.loading")}</p>}>
                  <Show when={catalog()}>
                    {(data) => (
                      <div class="field credential-field__entries">
                        <For
                          each={matches(data())}
                          keyed={(entry) => entry.name}
                          fallback={<p>{t("secretsStore.credential.noMatch")}</p>}
                        >
                          {(entry) => (
                            <button
                              type="button"
                              class="btn btn--sm btn--ghost credential-field__entry"
                              onClick={() =>
                                choose({
                                  source: "store",
                                  provider: data().provider,
                                  id: entry().name,
                                })
                              }
                            >
                              <code>{entry().name}</code>
                              <Show when={props.secretNames?.includes(entry().name)}>
                                <small class="muted">
                                  {t("secretsStore.credential.exactMatch")}
                                </small>
                              </Show>
                            </button>
                          )}
                        </For>
                      </div>
                    )}
                  </Show>
                </Loading>
              </Errored>
              <button type="button" class="btn btn--sm" onClick={() => choose("")}>
                {t("secretsStore.credential.manual")}
              </button>
              <small class="muted credential-field__hint">
                {t("secretsStore.credential.namesOnly")}
              </small>
            </div>
          </Popover>
        </Show>
      </div>
      <Show when={client() && !reference() && !props.readonly}>
        <div class="field credential-field__storage">
          <Errored
            fallback={() => (
              <small class="muted credential-field__hint" role="status">
                {t("secretsStore.credential.unavailable")}
              </small>
            )}
          >
            <Loading
              fallback={<span class="muted credential-field__hint">{t("common.loading")}</span>}
            >
              <Show when={catalog()}>
                {(data) => (
                  <div class="field credential-field__save">
                    <label class="field checkbox credential-field__opt-in">
                      <input
                        type="checkbox"
                        disabled={props.disabled}
                        checked={Boolean(draft())}
                        onChange={(event) =>
                          props.onInput(
                            event.currentTarget.checked
                              ? {
                                  value: text(),
                                  saveAs: {
                                    source: "store",
                                    provider: data().provider,
                                    id: props.secretNames?.[0] ?? "",
                                  },
                                }
                              : text(),
                          )
                        }
                      />
                      <span>{t("secretsStore.credential.save")}</span>
                    </label>
                    <Show when={draft()}>
                      {(value) => (
                        <>
                          <label class="field">
                            <span>{t("secretsStore.credential.name")}</span>
                            <input
                              class="input"
                              aria-label={t("secretsStore.credential.name")}
                              value={value().saveAs.id}
                              disabled={props.disabled}
                              pattern="[A-Z][A-Z0-9_]{0,127}"
                              onInput={(event) =>
                                props.onInput({
                                  ...value(),
                                  saveAs: { ...value().saveAs, id: event.currentTarget.value },
                                })
                              }
                            />
                          </label>
                          <small class="muted credential-field__hint">
                            {t("secretsStore.credential.destination")}
                          </small>
                          <Show
                            when={data().entries.some((entry) => entry.name === value().saveAs.id)}
                          >
                            <div class="field credential-field__message" role="alert">
                              {t("secretsStore.credential.exists")}
                              <button
                                type="button"
                                class="btn btn--sm"
                                onClick={() => props.onInput(value().saveAs)}
                              >
                                {t("secretsStore.credential.useExisting")}
                              </button>
                            </div>
                          </Show>
                        </>
                      )}
                    </Show>
                  </div>
                )}
              </Show>
            </Loading>
          </Errored>
        </div>
      </Show>
      <Show when={reference()}>
        <small class="muted credential-field__hint">{t("secretsStore.credential.reference")}</small>
      </Show>
    </div>
  );
}
