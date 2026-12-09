/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo } from "solid-js";
import { SettingsRow } from "./components.tsx";
import type { Translator } from "./i18n/index.ts";
import type { NostrProfile as NostrProfileType } from "./types.ts";

export interface NostrProfileFormState {
  values: NostrProfileType;
  original: NostrProfileType;
  saving: boolean;
  importing: boolean;
  error: string | null;
  success: string | null;
  fieldErrors: Record<string, string>;
  showAdvanced: boolean;
}

export interface NostrProfileFormCallbacks {
  onFieldChange: (field: keyof NostrProfileType, value: string) => void;
  onSave: () => void;
  onImport: () => void;
  onCancel: () => void;
  onToggleAdvanced: () => void;
}

type ProfileField = readonly [
  key: keyof NostrProfileType,
  label: string,
  placeholder: string,
  help: string,
  type: "text" | "url" | "textarea",
];

const BASIC_FIELDS = [
  ["name", "username", "placeholders.username", "usernameHelp", "text"],
  ["displayName", "displayName", "placeholders.displayName", "displayNameHelp", "text"],
  ["about", "bio", "bioPlaceholder", "bioHelp", "textarea"],
  ["picture", "avatarUrl", "placeholders.avatarUrl", "avatarHelp", "url"],
] as const satisfies readonly ProfileField[];

const ADVANCED_FIELDS = [
  ["banner", "bannerUrl", "placeholders.bannerUrl", "bannerHelp", "url"],
  ["website", "website", "placeholders.website", "websiteHelp", "url"],
  ["nip05", "nip05Identifier", "placeholders.nip05", "nip05Help", "text"],
  ["lud16", "lightningAddress", "placeholders.lightningAddress", "lightningHelp", "text"],
] as const satisfies readonly ProfileField[];

export function linkedProfileFieldGroup(id: string) {
  const matches = ([field]: ProfileField) => id === `plugin.nostr.profile.${field}`;
  if (ADVANCED_FIELDS.some(matches)) {
    return "advanced";
  }
  return BASIC_FIELDS.some(matches) ? "basic" : null;
}

export function createNostrProfileForm(t: Translator) {
  return function NostrProfileForm(params: {
    state: NostrProfileFormState;
    callbacks: NostrProfileFormCallbacks;
    accountId: string;
    connected: boolean;
    usernameRef: (input: HTMLInputElement) => void;
  }): JSX.Element {
    const controls = new Map<keyof NostrProfileType, HTMLInputElement | HTMLTextAreaElement>();
    let saveButton!: HTMLButtonElement;
    createEffect(
      () => params.state.saving,
      (saving, wasSaving) => {
        if (saving || !wasSaving) {
          return;
        }
        const { activeElement, body } = saveButton.ownerDocument;
        if (activeElement !== body && activeElement !== saveButton) {
          return;
        }
        for (const [field] of [...BASIC_FIELDS, ...ADVANCED_FIELDS]) {
          const control = controls.get(field);
          if (params.state.fieldErrors[field] && control?.isConnected) {
            control.focus();
            break;
          }
        }
      },
    );
    const isDirty = createMemo(() =>
      [...BASIC_FIELDS, ...ADVANCED_FIELDS].some(
        ([field]) => params.state.values[field] !== params.state.original[field],
      ),
    );

    const renderField = ([field, labelKey, placeholderKey, helpKey, type]: ProfileField) => {
      const help = createMemo(() => t(`channels.nostr.${helpKey}`));
      const value = createMemo(() => params.state.values[field] ?? "");
      const error = createMemo(() => params.state.fieldErrors[field]);

      const inputId = `nostr-profile-${field}`;
      const helpId = `${inputId}-help`;
      const errorId = `${inputId}-error`;
      const descriptionIds = createMemo(() =>
        [help() ? helpId : "", error() ? errorId : ""].filter(Boolean).join(" "),
      );
      const multiline = type === "textarea";
      const control = multiline ? (
        <textarea
          ref={(element) => {
            controls.set(field, element);
          }}
          id={inputId}
          class="settings-input"
          value={value()}
          placeholder={t(`channels.nostr.${placeholderKey}`)}
          maxlength="2000"
          rows="3"
          aria-describedby={descriptionIds() || undefined}
          aria-invalid={error() ? "true" : undefined}
          onInput={(event) => params.callbacks.onFieldChange(field, event.currentTarget.value)}
          disabled={params.state.saving}
        />
      ) : (
        <input
          ref={(element) => {
            controls.set(field, element);
            if (field === "name") {
              params.usernameRef(element);
            }
          }}
          id={inputId}
          class="settings-input"
          type={type}
          value={value()}
          placeholder={t(`channels.nostr.${placeholderKey}`)}
          maxlength="256"
          aria-describedby={descriptionIds() || undefined}
          aria-invalid={error() ? "true" : undefined}
          onInput={(event) => params.callbacks.onFieldChange(field, event.currentTarget.value)}
          disabled={params.state.saving}
        />
      );

      return (
        <div class="settings-row settings-row--stacked" id={`plugin.nostr.profile.${field}`}>
          <div class="settings-row__text">
            <label
              class="settings-row__title"
              id={`plugin.nostr.profile.${field}-title`}
              for={inputId}
            >
              {t(`channels.nostr.${labelKey}`)}
            </label>
            {help() ? (
              <span id={helpId} class="settings-row__desc">
                {help()}
              </span>
            ) : undefined}
            {error() ? (
              <span id={errorId} class="settings-row__desc" style={{ color: "var(--danger)" }}>
                {error()}
              </span>
            ) : undefined}
          </div>
          <div class="settings-row__control">{control}</div>
        </div>
      );
    };

    return (
      <>
        <SettingsRow
          info
          title={t("channels.nostr.editProfile")}
          description={
            <>
              {t("channels.nostr.account")}: {params.accountId}
            </>
          }
        />
        {params.state.error ? (
          <div class="callout danger" role="alert">
            {params.state.error}
          </div>
        ) : undefined}
        {params.state.success ? (
          <div class="settings-row" role="status" data-settings-info>
            <div class="settings-row__text">
              <span class="settings-row__desc">{params.state.success}</span>
            </div>
          </div>
        ) : undefined}
        {params.state.values.picture ? (
          <SettingsRow
            info
            title={t("channels.nostr.profilePicturePreview")}
            control={
              <img
                src={params.state.values.picture}
                alt={t("channels.nostr.profilePicturePreview")}
                style={{
                  "max-width": "80px",
                  "max-height": "80px",
                  "border-radius": "50%",
                  "object-fit": "cover",
                }}
                onError={(event) => {
                  event.currentTarget.style.display = "none";
                }}
                onLoad={(event) => {
                  event.currentTarget.style.display = "block";
                }}
              />
            }
          />
        ) : undefined}
        {BASIC_FIELDS.map(renderField)}
        {params.state.showAdvanced ? (
          <>
            <SettingsRow info title={t("channels.nostr.advanced")} />
            {ADVANCED_FIELDS.map(renderField)}
          </>
        ) : undefined}

        <div class="settings-row settings-row--stacked" data-settings-info>
          <div class="settings-row__text">
            {isDirty() ? (
              <span class="settings-row__desc">{t("common.unsavedChanges")}</span>
            ) : undefined}
          </div>
          <div class="settings-row__control">
            <button
              class="btn primary"
              ref={(element) => {
                saveButton = element;
              }}
              onClick={() => params.callbacks.onSave()}
              disabled={
                !params.connected || params.state.saving || params.state.importing || !isDirty()
              }
            >
              {params.state.saving ? t("common.saving") : t("channels.nostr.saveAndPublish")}
            </button>

            <button
              class="btn"
              onClick={() => params.callbacks.onImport()}
              disabled={!params.connected || params.state.importing || params.state.saving}
            >
              {params.state.importing
                ? t("common.importing")
                : t("channels.nostr.importFromRelays")}
            </button>

            <button
              class="btn"
              aria-expanded={params.state.showAdvanced ? "true" : "false"}
              onClick={() => params.callbacks.onToggleAdvanced()}
            >
              {params.state.showAdvanced
                ? t("channels.nostr.hideAdvanced")
                : t("channels.nostr.showAdvanced")}
            </button>

            <button
              class="btn"
              onClick={() => params.callbacks.onCancel()}
              disabled={params.state.saving}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      </>
    );
  };
}

export function createNostrProfileFormState(
  profile: NostrProfileType | undefined,
): NostrProfileFormState {
  const values: NostrProfileType = Object.fromEntries(
    [...BASIC_FIELDS, ...ADVANCED_FIELDS].map(([field]) => [field, profile?.[field] ?? ""]),
  );

  return {
    values,
    original: { ...values },
    saving: false,
    importing: false,
    error: null,
    success: null,
    fieldErrors: {},
    showAdvanced: Boolean(profile?.banner || profile?.website || profile?.nip05 || profile?.lud16),
  };
}
