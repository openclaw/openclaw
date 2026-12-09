import { createMemo, Show } from "solid-js";
import { isSecretRef } from "../../../src/config/types.secrets.ts";
import { REDACTED_SENTINEL } from "../lib/config-form-utils.ts";
import { t } from "../lib/reactive/i18n.ts";
import {
  isNewStoredCredential,
  type CredentialDraft,
} from "../lib/secrets-store/credential-draft.ts";
import {
  resolveConfigFieldPresentation,
  type ConfigNodeRenderParams,
} from "./config-form.node.shared.ts";
import { FieldRow } from "./config-form.node.shared.tsx";
import { createSecretFieldHold, handleHeldSecretKey } from "./config-form.secret-field.tsx";
import { hintForPath } from "./config-form.shared.ts";
import { CredentialField } from "./credential-field.tsx";

export function ConfigCredentialField(props: { params: ConfigNodeRenderParams }) {
  const field = createMemo(() => resolveConfigFieldPresentation(props.params));
  const owner = () => props.params.secretFields ?? props.params.replaceStoredSecrets;
  const storedReference = () =>
    owner()?.isReference?.(props.params.path) ?? isSecretRef(props.params.value);
  const source = () => owner()?.source(props.params.path);
  const readonly = () =>
    storedReference() || (props.params.value === REDACTED_SENTINEL && source()?.kind !== "literal");
  const hold = createSecretFieldHold(() => ({
    path: props.params.path,
    hints: props.params.hints,
    secretFields: props.params.secretFields,
    secretInput: true,
    stored: () => props.params.value === REDACTED_SENTINEL,
    reference: storedReference,
    label: () => field().label,
  }));
  const value = (): CredentialDraft => {
    const held = hold.draft();
    if (held !== undefined) {
      return held;
    }
    const savedSource = source();
    if (savedSource?.kind === "store") {
      return savedSource.reference;
    }
    const current = props.params.value;
    return isSecretRef(current)
      ? current
      : typeof current === "string" && current !== REDACTED_SENTINEL
        ? current
        : "";
  };
  const change = (next: CredentialDraft) => {
    if (hold.active()) {
      if (
        props.params.secretFields?.saveWithForm &&
        props.params.onPatch(props.params.path, isNewStoredCredential(next) ? next.value : next) ===
          false
      ) {
        return;
      }
      hold.edit(next, props.params.value);
    } else {
      props.params.onPatch(props.params.path, next);
    }
  };
  return (
    <FieldRow
      {...field()}
      control={
        <div class="field credential-field">
          <CredentialField
            compact
            client={owner()?.credentialClient?.()}
            value={value()}
            label={field().label}
            secretNames={hintForPath(props.params.path, props.params.hints)?.secretNames}
            disabled={props.params.disabled || hold.saving()}
            readonly={readonly()}
            readonlyReferenceName={(() => {
              const savedSource = source();
              return savedSource?.kind === "environment" ? savedSource.name : undefined;
            })()}
            placeholder={
              props.params.value === REDACTED_SENTINEL
                ? t("secretsStore.credential.storedValue")
                : undefined
            }
            onInput={change}
            onKeyDown={(event) => {
              if (!props.params.secretFields?.saveWithForm) {
                handleHeldSecretKey(event, hold, {
                  multiline: false,
                  onSave: () => void hold.save(value()),
                  onCancel: () => hold.cancel(),
                });
              }
            }}
          />
          <Show when={!props.params.secretFields?.saveWithForm && hold.draft() !== undefined}>
            <div class="cfg-secret-actions__buttons">
              <button
                type="button"
                class="btn btn--sm primary"
                disabled={props.params.disabled || hold.saving()}
                onClick={() => {
                  void hold.save(value());
                }}
              >
                {t(hold.saving() ? "common.saving" : "common.save")}
              </button>
              <button
                type="button"
                class="btn btn--sm"
                disabled={hold.saving()}
                onClick={() => hold.cancel()}
              >
                {t("common.cancel")}
              </button>
            </div>
          </Show>
          <Show when={!hold.saving() && hold.error()}>
            <p role="alert">{hold.error()}</p>
          </Show>
          <Show when={hold.saved()}>
            <span role="status">{t("configForm.secretSaved")}</span>
          </Show>
        </div>
      }
    />
  );
}
