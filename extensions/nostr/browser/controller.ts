import type {
  ControlUiChannelSettingsContext,
  ControlUiChannelSettingsSnapshot,
} from "openclaw/plugin-sdk/control-ui";
import { asNullableRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Translator } from "./i18n/index.ts";
import { createNostrProfileFormState, linkedProfileFieldGroup } from "./profile-form.tsx";
import type { NostrProfile, NostrStatus } from "./types.ts";

const NOSTR_PROFILE_REQUEST_TIMEOUT_MS = 30_000;
const PROFILE_FIELDS = [
  "name",
  "displayName",
  "about",
  "picture",
  "banner",
  "website",
  "nip05",
  "lud16",
] as const;

type NostrProfilePhase =
  | { kind: "idle" }
  | { kind: "saving" | "importing"; abort: AbortController }
  | { kind: "error" | "success"; message: string };

export interface NostrProfileFormState {
  values: NostrProfile;
  original: NostrProfile;
  phase: NostrProfilePhase;
  fieldErrors: Record<string, string>;
  showAdvanced: boolean;
}

type Editor = NostrProfileFormState & { accountId: string };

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
    PROFILE_FIELDS.every(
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
  let form: Editor | null = null;
  let disposed = false;
  function cancelOperation() {
    if (form && (form.phase.kind === "saving" || form.phase.kind === "importing")) {
      form.phase.abort.abort();
      form = { ...form, phase: { kind: "idle" } };
    }
  }
  function openEditor() {
    cancelOperation();
    form = { ...createNostrProfileFormState(primary.profile), accountId: primary.accountId };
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
      const draft = form?.accountId === primary.accountId ? form : openEditor();
      if (group === "advanced" && !draft.showAdvanced) {
        form = { ...draft, showAdvanced: true };
      }
      revealedSetting = id;
    }
  }
  function editForm(update: (current: Editor) => Editor) {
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
      form.phase.kind === "saving" ||
      form.phase.kind === "importing"
    ) {
      return;
    }
    const saving = action === "save";
    const submitted = form;
    const current: NostrProfilePhase = {
      kind: saving ? "saving" : "importing",
      abort: new AbortController(),
    };
    const isCurrent = () => !disposed && !context.signal.aborted && form?.phase === current;
    const failureMessage = () =>
      t(saving ? "channels.nostr.notices.updateFailed" : "channels.nostr.notices.importFailed");
    form = { ...submitted, phase: current, fieldErrors: saving ? {} : submitted.fieldErrors };
    notify();
    const deadline = new AbortController();
    const timeout = setTimeout(
      () => deadline.abort(new DOMException("Nostr profile request timed out", "TimeoutError")),
      NOSTR_PROFILE_REQUEST_TIMEOUT_MS,
    );
    try {
      const { ok, status, data } = await context.request({
        accountId: submitted.accountId,
        path: saving ? ["profile"] : ["profile", "import"],
        method: saving ? "PUT" : "POST",
        body: saving ? submitted.values : { autoMerge: true },
        signal: AbortSignal.any([current.abort.signal, deadline.signal]),
      });
      if (!isCurrent() || !form) {
        return;
      }
      if (!ok || !data || data.ok === false) {
        const fieldErrors = saving
          ? parseValidationErrors(data?.details, context.formatExternalText)
          : form.fieldErrors;
        form = {
          ...form,
          fieldErrors,
          phase: {
            kind: "error",
            message:
              status === 429
                ? t("channels.nostr.notices.rateLimited")
                : saving && Object.keys(fieldErrors).length > 0
                  ? t("channels.nostr.notices.validationFailed")
                  : failureMessage(),
          },
        };
      } else if (saving) {
        form = data.persisted
          ? {
              ...form,
              phase: { kind: "success", message: t("channels.nostr.notices.published") },
              original: submitted.values,
            }
          : {
              ...form,
              phase: { kind: "error", message: t("channels.nostr.notices.publishFailed") },
            };
      } else {
        const imported = isNostrProfile(data.merged)
          ? data.merged
          : isNostrProfile(data.imported)
            ? data.imported
            : undefined;
        const values = { ...form.values, ...imported };
        // An import can fill fields, but it must not replace edits made while it was pending.
        for (const field of PROFILE_FIELDS) {
          const edit = form.values[field];
          if (edit !== undefined && edit !== submitted.values[field]) {
            values[field] = edit;
          }
        }
        form = {
          ...form,
          values,
          phase: {
            kind: "success",
            message: t(
              data.saved
                ? "channels.nostr.notices.importedFromRelays"
                : "channels.nostr.notices.imported",
            ),
          },
          showAdvanced: Boolean(values.banner || values.website || values.nip05 || values.lud16),
        };
      }
      notify();
      if (form.phase.kind === "success" && (saving || data?.saved)) {
        await context.refresh(true);
      }
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      editForm((value) => ({
        ...value,
        phase: {
          kind: "error",
          message:
            error instanceof DOMException && error.name === "TimeoutError"
              ? t(
                  saving
                    ? "channels.nostr.notices.saveTimedOut"
                    : "channels.nostr.notices.importTimedOut",
                )
              : failureMessage(),
        },
      }));
    } finally {
      clearTimeout(timeout);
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
    read: () => ({ snapshot, primary, form: form?.accountId === primary.accountId ? form : null }),
    update(next: ControlUiChannelSettingsSnapshot) {
      if (disposed) {
        return;
      }
      if (
        snapshot.connectionEpoch !== next.connectionEpoch ||
        snapshot.connected !== next.connected
      ) {
        cancelOperation();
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
