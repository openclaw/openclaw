import type {
  ControlUiChannelSettingsContext,
  ControlUiChannelSettingsSnapshot,
} from "openclaw/plugin-sdk/control-ui";
import { asNullableRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Translator } from "./i18n/index.ts";
import {
  createNostrProfileFormState,
  linkedProfileFieldGroup,
  type NostrProfileFormState,
} from "./profile-form.tsx";
import type { NostrProfile, NostrStatus } from "./types.ts";

const NOSTR_PROFILE_REQUEST_TIMEOUT_MS = 30_000;

function primaryProfile(snapshot: ControlUiChannelSettingsSnapshot) {
  const account = snapshot.accounts[0];
  // SAFETY: The plugin owns the status payload and copies its schema-validated profile to account metadata.
  const status = snapshot.status as NostrStatus | undefined;
  const accountProfile = asNullableRecord(account)?.profile as NostrProfile | null | undefined;
  return {
    status,
    accountId: account?.accountId ?? "default",
    configured: status?.configured ?? account?.configured ?? false,
    profile: accountProfile ?? status?.profile ?? undefined,
  };
}

function parseValidationErrors(
  details: unknown,
  formatExternalText: (text: string) => string,
): Record<string, string> {
  if (!Array.isArray(details)) {
    return {};
  }
  const errors: Record<string, string> = {};
  for (const entry of details) {
    if (typeof entry !== "string") {
      continue;
    }
    const [rawField, ...rest] = entry.split(":");
    if (!rawField || rest.length === 0) {
      continue;
    }
    const field = rawField.trim();
    const message = rest.join(":").trim();
    if (field && message) {
      errors[field] = formatExternalText(message);
    }
  }
  return errors;
}

function isNostrProfile(value: unknown): value is NostrProfile {
  return (
    isRecord(value) &&
    ["name", "displayName", "about", "picture", "banner", "website", "nip05", "lud16"].every(
      (field) =>
        value[field] === undefined || value[field] === null || typeof value[field] === "string",
    )
  );
}

/** Form identity settles synchronously; rendering consumes this plugin-owned state. */
export function createProfileController(
  context: ControlUiChannelSettingsContext,
  notify: () => void,
  t: Translator,
) {
  let snapshot = context.props;
  let primary = primaryProfile(snapshot);
  let form: NostrProfileFormState | null = null;
  let accountId: string | null = null;
  let operation: AbortController | undefined;
  let disposed = false;
  function cancelOperation() {
    operation?.abort();
    operation = undefined;
  }
  function openEditor() {
    cancelOperation();
    accountId = primary.accountId;
    form = createNostrProfileFormState(primary.profile);
    return form;
  }
  // A route is intent to reveal once, not a persistent override of Cancel or Hide advanced.
  let revealedSetting: string | undefined;
  function revealLinkedField() {
    const id = snapshot.linkedSettingId;
    if (id === revealedSetting) {
      return;
    }
    revealedSetting = undefined;
    if (!id || !snapshot.presented || !snapshot.canAdmin || !primary.configured) {
      return;
    }
    const group = linkedProfileFieldGroup(id);
    if (group) {
      const draft = form && accountId === primary.accountId ? form : openEditor();
      if (group === "advanced" && !draft.showAdvanced) {
        form = { ...draft, showAdvanced: true };
      }
      revealedSetting = id;
    }
  }
  function editForm(update: (current: NostrProfileFormState) => NostrProfileFormState) {
    if (!disposed && form) {
      form = update(form);
      notify();
    }
  }
  async function updateProfile(action: "save" | "import") {
    if (
      disposed ||
      context.signal.aborted ||
      !snapshot.connected ||
      !snapshot.canAdmin ||
      !form ||
      form.saving ||
      form.importing
    ) {
      return;
    }
    cancelOperation();
    const current = new AbortController();
    operation = current;
    const submitted = form;
    const isCurrent = () => !disposed && !context.signal.aborted && operation === current;
    const busy = action === "save" ? "saving" : "importing";
    const failureMessage = () =>
      t(
        action === "save"
          ? "channels.nostr.notices.updateFailed"
          : "channels.nostr.notices.importFailed",
      );
    editForm((value) => ({
      ...value,
      [busy]: true,
      error: null,
      success: null,
      ...(action === "save" ? { fieldErrors: {} } : {}),
    }));
    try {
      const targetAccountId = accountId ?? snapshot.accounts[0]?.accountId ?? "default";
      async function requestProfile(
        method: "PUT" | "POST",
        body: unknown,
        suffix: readonly string[] = [],
      ) {
        const controller = new AbortController();
        const timeout = setTimeout(
          () =>
            controller.abort(
              new DOMException("Nostr profile request timed out after 30 seconds", "TimeoutError"),
            ),
          NOSTR_PROFILE_REQUEST_TIMEOUT_MS,
        );
        try {
          return await context.request({
            accountId: targetAccountId,
            path: ["profile", ...suffix],
            method,
            body,
            signal: AbortSignal.any([current.signal, controller.signal]),
          });
        } finally {
          clearTimeout(timeout);
        }
      }
      async function importProfile() {
        const result = await requestProfile("POST", { autoMerge: true }, ["import"]);
        return {
          ...result,
          data: result.data && {
            ...result.data,
            ok: result.data.ok,
            saved: result.data.saved,
            imported: isNostrProfile(result.data.imported) ? result.data.imported : undefined,
            merged: isNostrProfile(result.data.merged) ? result.data.merged : undefined,
          },
        };
      }
      const result =
        action === "save"
          ? { action, ...(await requestProfile("PUT", submitted.values)) }
          : { action, ...(await importProfile()) };
      if (!isCurrent() || !form) {
        return;
      }
      const settled = { ...form, [busy]: false, error: null, success: null };
      if (!result.ok || result.data?.ok === false || !result.data) {
        const fieldErrors =
          result.action === "save"
            ? parseValidationErrors(result.data?.details, context.formatExternalText)
            : settled.fieldErrors;
        form = {
          ...settled,
          fieldErrors,
          error:
            result.status === 429
              ? t("channels.nostr.notices.rateLimited")
              : result.action === "save" && Object.keys(fieldErrors).length > 0
                ? t("channels.nostr.notices.validationFailed")
                : failureMessage(),
        };
      } else if (result.action === "save") {
        form = result.data.persisted
          ? {
              ...settled,
              success: t("channels.nostr.notices.published"),
              fieldErrors: {},
              original: { ...submitted.values },
            }
          : { ...settled, error: t("channels.nostr.notices.publishFailed") };
      } else {
        const merged = result.data.merged ?? result.data.imported ?? null;
        const values = merged ? { ...form.values, ...merged } : form.values;
        form = {
          ...settled,
          values,
          success: t(
            result.data.saved
              ? "channels.nostr.notices.importedFromRelays"
              : "channels.nostr.notices.imported",
          ),
          showAdvanced: Boolean(values.banner || values.website || values.nip05 || values.lud16),
        };
      }
      notify();
      if (!form.error && (result.action === "save" || result.data?.saved)) {
        await context.refresh(true);
      }
    } catch (error) {
      // A retired request cannot replace the current form's notice.
      if (!isCurrent()) {
        return;
      }
      editForm((value) => ({
        ...value,
        [busy]: false,
        success: null,
        error:
          error instanceof DOMException && error.name === "TimeoutError"
            ? t(
                action === "save"
                  ? "channels.nostr.notices.saveTimedOut"
                  : "channels.nostr.notices.importTimedOut",
              )
            : context.formatError(error) || failureMessage(),
      }));
    }
  }
  function dispose() {
    disposed = true;
    cancelOperation();
    context.signal.removeEventListener("abort", dispose);
  }
  context.signal.addEventListener("abort", dispose, { once: true });
  revealLinkedField();
  return {
    read: () => ({ snapshot, primary, form: accountId === primary.accountId ? form : null }),
    update(next: ControlUiChannelSettingsSnapshot) {
      if (disposed) {
        return;
      }
      if (
        snapshot.connectionEpoch !== next.connectionEpoch ||
        snapshot.connected !== next.connected
      ) {
        cancelOperation();
        if (form) {
          form = { ...form, saving: false, importing: false };
        }
      }
      snapshot = next;
      primary = primaryProfile(next);
      revealLinkedField();
      notify();
    },
    edit() {
      if (disposed) {
        return;
      }
      openEditor();
      notify();
    },
    cancel() {
      if (!disposed) {
        cancelOperation();
        form = null;
        accountId = null;
        notify();
      }
    },
    field(field: keyof NostrProfile, value: string) {
      editForm((state) => ({
        ...state,
        values: { ...state.values, [field]: value },
        fieldErrors: { ...state.fieldErrors, [field]: "" },
      }));
    },
    toggleAdvanced() {
      editForm((state) => ({ ...state, showAdvanced: !state.showAdvanced }));
    },
    save: () => updateProfile("save"),
    import: () => updateProfile("import"),
    dispose,
  };
}
