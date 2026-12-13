import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import type { ConfigUiHints } from "../api/types.ts";
import { isSecretConfigField } from "../lib/config-form-utils.ts";
import type {
  ConfigSecretFields,
  StoredSecretSources,
} from "../lib/config/config-secret-fields.ts";
import { formatUiError } from "../lib/format-error.ts";
import { isComposingKeyboardEvent, recordCompositionEnd } from "../lib/ime.ts";
import { t } from "../lib/reactive/i18n.ts";
import { Icon } from "./solid/icon.tsx";

const SAVED_VISIBLE_MS = 2500;

type SecretFieldSource = {
  path: Array<string | number>;
  hints: ConfigUiHints;
  secretFields: ConfigSecretFields | undefined;
  stored: () => boolean;
  reference: () => boolean;
  label: () => string;
};

export function createSecretFieldHold(read: () => SecretFieldSource) {
  const active = createMemo(() => {
    const source = read();
    return (
      source.secretFields !== undefined &&
      (source.stored() || isSecretConfigField(source.path, source.hints))
    );
  });
  const [revision, setRevision] = createSignal(0, { ownedWrite: true });
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [showsTyped, setShowsTyped] = createSignal(false);
  const writable = createMemo(() => {
    revision();
    const source = read();
    return (
      !source.reference() &&
      (!source.stored() || source.secretFields?.source(source.path).kind === "literal")
    );
  });
  const text = createMemo(() => {
    revision();
    const source = read();
    return active() && writable() ? source.secretFields?.read(source.path) : undefined;
  });
  let error = "";
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  const clearSaved = () => {
    clearTimeout(savedTimer);
    setSaved(false);
  };
  onSettled(() => {
    const stop = read().secretFields?.subscribe(() => setRevision((value) => value + 1));
    return () => {
      stop?.();
      clearTimeout(savedTimer);
    };
  });
  return {
    active,
    writable,
    text,
    saving,
    saved,
    error: () => error,
    revealed: () => text() !== undefined && showsTyped(),
    toggleRevealed: () => setShowsTyped((value) => !value),
    edit(next: string, stored: string) {
      const source = read();
      error = "";
      if (text() === undefined) {
        setShowsTyped(false);
      }
      clearSaved();
      if (next === stored) {
        source.secretFields?.release(source.path);
      } else {
        source.secretFields?.hold(source.path, next, source.label());
      }
    },
    cancel() {
      const source = read();
      error = "";
      source.secretFields?.release(source.path);
    },
    async save(value: unknown): Promise<boolean> {
      const source = read();
      const secretFields = source.secretFields;
      const path = source.path;
      if (!secretFields || saving()) {
        return false;
      }
      error = "";
      setSaving(true);
      const result = await secretFields
        .save(path, value)
        .catch((cause: unknown) => ({ ok: false as const, error: formatUiError(cause) }));
      setSaving(false);
      if (!result.ok) {
        error = result.error;
        return false;
      }
      secretFields.release(path);
      setSaved(true);
      savedTimer = setTimeout(() => setSaved(false), SAVED_VISIBLE_MS);
      return true;
    },
  };
}

export type SecretFieldHold = ReturnType<typeof createSecretFieldHold>;

function SecretFieldActions(props: {
  hold: SecretFieldHold;
  label: string;
  disabled: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  const held = () => props.hold.text() !== undefined;
  return (
    <Show when={held() || props.hold.saved()}>
      <span class="cfg-secret-actions state-stack">
        <span class="cfg-secret-actions__buttons" aria-hidden={held() ? undefined : "true"}>
          <button
            type="button"
            class="btn btn--sm primary state-stack"
            aria-label={`${t("common.save")}: ${props.label}`}
            aria-busy={props.hold.saving() ? "true" : undefined}
            disabled={!held() || props.disabled || props.hold.saving()}
            onClick={() => props.onSave()}
          >
            <span aria-hidden={props.hold.saving() ? "true" : undefined}>{t("common.save")}</span>
            <span aria-hidden={props.hold.saving() ? undefined : "true"}>{t("common.saving")}</span>
          </button>
          <button
            type="button"
            class="btn btn--sm"
            aria-label={`${t("common.cancel")}: ${props.label}`}
            disabled={!held() || props.hold.saving()}
            onClick={() => props.onCancel()}
          >
            {t("common.cancel")}
          </button>
        </span>
        <Show when={!held()}>
          <span class="cfg-secret-actions__saved" role="status">
            {t("configForm.secretSaved")}
          </span>
        </Show>
      </span>
    </Show>
  );
}

function HeldSecretToggle(props: {
  hold: SecretFieldHold;
  hidesText: boolean;
  fallback: JSX.Element;
}) {
  const label = () => t(props.hold.revealed() ? "configForm.hideValue" : "configForm.revealValue");
  return (
    <Show when={props.hold.text() !== undefined} fallback={props.fallback}>
      <Show when={props.hidesText}>
        <button
          type="button"
          class="settings-secret__toggle"
          aria-label={label()}
          aria-pressed={props.hold.revealed() ? "true" : "false"}
          onClick={() => props.hold.toggleRevealed()}
        >
          <Icon name={props.hold.revealed() ? "eye" : "eyeOff"} />
        </button>
      </Show>
    </Show>
  );
}

export function storedSecretState(
  hold: SecretFieldHold,
  params: {
    stored: boolean;
    path: Array<string | number>;
    secretFields: StoredSecretSources | undefined;
    replaceStoredSecrets: StoredSecretSources | undefined;
  },
) {
  const source = params.stored
    ? (params.secretFields ?? params.replaceStoredSecrets)?.source(params.path)
    : undefined;
  return {
    envVar: source?.kind === "environment" ? source.name : null,
    replaceable:
      params.stored &&
      (hold.active()
        ? hold.writable()
        : params.replaceStoredSecrets !== undefined && source?.kind === "literal"),
  };
}

export function secretInputProps(isSecret: () => boolean) {
  const when = <T,>(value: T) => (isSecret() ? value : undefined);
  return {
    get autocomplete() {
      return when("off");
    },
    get spellcheck() {
      return when(false);
    },
    get autocapitalize() {
      return when("off");
    },
    get "data-1p-ignore"() {
      return when("");
    },
    get "data-lpignore"() {
      return when("true");
    },
    get "data-bwignore"() {
      return when("");
    },
    get "data-form-type"() {
      return when("other");
    },
    onCompositionEnd: recordCompositionEnd,
  };
}

export function handleHeldSecretKey(
  event: KeyboardEvent,
  hold: SecretFieldHold,
  options: { multiline: boolean; onSave: () => void; onCancel: () => void },
): boolean {
  if (hold.text() === undefined || (event.key !== "Enter" && event.key !== "Escape")) {
    return false;
  }
  if (isComposingKeyboardEvent(event)) {
    return false;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    options.onCancel();
  } else if (!options.multiline && !hold.saving()) {
    event.preventDefault();
    options.onSave();
  }
  return true;
}

export function SecretFieldFrame(props: {
  hold: SecretFieldHold;
  control: JSX.Element;
  eye: () => JSX.Element;
  hidesText: boolean;
  label: string;
  disabled: boolean;
  multiline?: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  const field = () => (
    <span class="settings-secret">
      {props.control}
      <HeldSecretToggle hold={props.hold} hidesText={props.hidesText} fallback={props.eye()} />
    </span>
  );
  return (
    <Show when={props.hold.active()} fallback={field()}>
      <span class={props.multiline ? "cfg-secret cfg-secret--multiline" : "cfg-secret"}>
        {field()}
        <SecretFieldActions
          hold={props.hold}
          label={props.label}
          disabled={props.disabled}
          onSave={props.onSave}
          onCancel={props.onCancel}
        />
      </span>
    </Show>
  );
}
