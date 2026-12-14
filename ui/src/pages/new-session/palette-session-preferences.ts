import type { ApplicationContext } from "../../app/context.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import type { NewSessionDraft } from "./draft.ts";
import type { PaletteIdentityPreferences } from "./palette-identity-preferences.ts";
import type { PaletteSessionPreference } from "./preferences.ts";

export class PaletteSessionPreferences {
  remember = false;
  saving = false;
  failed = false;
  selection: PaletteSessionPreference | null = null;
  private edited = false;
  private observed: PaletteSessionPreference | null | undefined;
  private binding: PaletteIdentityPreferences | undefined;
  private scope = "";
  private source: ApplicationContext["gateway"] | undefined;
  private generation = 0;
  private pending: PaletteSessionPreference | null = null;
  private presentation = Promise.withResolvers<void>();

  get presentationLifetime() {
    return this.presentation.promise;
  }

  retirePresentation() {
    this.presentation.resolve();
    this.presentation = Promise.withResolvers<void>();
  }

  constructor(
    private readonly read: () => {
      draft: NewSessionDraft | undefined;
      context: ApplicationContext | undefined;
      hasPrompt: boolean;
    },
    private readonly restore: (preference: PaletteSessionPreference | null) => void,
    private readonly notify: () => void,
  ) {}

  get available() {
    const { draft } = this.read();
    return draft?.gateway.connected === true && draft.gateway.preferenceState?.mode === "remote";
  }

  begin() {
    if (this.saving || this.failed) {
      this.restore(this.selection);
      return;
    }
    this.edited = false;
    this.observed = undefined;
    this.selection = null;
    this.remember = false;
    this.failed = false;
    this.synchronize();
  }

  synchronize() {
    const { draft, context, hasPrompt } = this.read();
    if (!draft || !context) {
      return;
    }
    const gateway = context.gateway;
    const scope = JSON.stringify([
      gateway.connection.gatewayUrl,
      gateway.snapshot.selfUser?.id ?? "",
      gateway.snapshot.hello?.auth?.recoveryScope ?? "",
    ]);
    if (
      gateway.snapshot.phase === "connected" &&
      (this.scope !== scope || this.source !== gateway)
    ) {
      this.retirePresentation();
      this.scope = scope;
      this.source = gateway;
      this.generation += 1;
      this.edited = false;
      this.observed = undefined;
      this.saving = false;
      this.failed = false;
      this.remember = false;
      this.selection = null;
      this.pending = null;
    }
    const binding = draft.gateway.preferenceState;
    if (binding !== this.binding) {
      this.retirePresentation();
      const interrupted = this.saving;
      this.binding = binding;
      this.observed = undefined;
      this.generation += 1;
      this.saving = false;
      if (interrupted) {
        this.failed = true;
        this.remember = false;
        this.notify();
      }
    }
    const preference = binding?.mode === "remote" ? binding.palettePreference : null;
    if (this.observed === preference || binding?.mode === "loading" || !draft.agentsReady()) {
      return;
    }
    const preserveDraft = this.edited || (hasPrompt && this.observed !== undefined);
    this.observed = preference;
    if (
      draft.submission.submitting ||
      draft.submission.pendingPlacement.sessionKey ||
      draft.submission.submissionOutcomeUnknown
    ) {
      return;
    }
    if (preserveDraft) {
      if (
        this.remember &&
        !this.saving &&
        !this.failed &&
        this.selection &&
        preference &&
        draft.place.canReconcileExternalWhere(preference.selection.where, hasPrompt) &&
        normalizeAgentId(this.selection.agentId) === normalizeAgentId(preference.agentId) &&
        normalizeAgentId(draft.place.agentId) === normalizeAgentId(preference.agentId) &&
        JSON.stringify(this.selection.selection.where) !==
          JSON.stringify(preference.selection.where)
      ) {
        this.selection = {
          ...this.selection,
          selection: {
            ...this.selection.selection,
            where: preference.selection.where,
          },
        };
        draft.place.reconcileExternalPreferences(hasPrompt);
        this.notify();
      }
      return;
    }
    this.selection = preference;
    this.remember = this.selection !== null;
    this.restore(this.selection);
    this.notify();
  }

  changed() {
    this.edited = true;
    const active = this.remember || ((this.saving || this.failed) && this.pending !== null);
    this.selection = active ? this.capture() : null;
    if (this.failed && this.pending) {
      this.pending = this.selection;
    }
    if (this.remember) {
      void this.save(this.selection);
    }
    this.notify();
  }

  setRemember(value: boolean) {
    if (!this.available) {
      return undefined;
    }
    this.edited = true;
    this.remember = value;
    this.selection = value ? this.capture() : null;
    if (!value) {
      this.restore(null);
    }
    const pending = this.save(this.selection);
    this.notify();
    return pending;
  }

  retry() {
    if (this.failed && this.available) {
      return this.save(this.pending);
    }
    return undefined;
  }

  reportFailure() {
    this.failed = true;
    this.notify();
  }

  private capture(): PaletteSessionPreference | null {
    const place = this.read().draft?.place;
    if (!place?.agentId) {
      return null;
    }
    const selection = place.preferenceSelection();
    delete selection.worktreeName;
    return { agentId: place.agentId, selection };
  }

  private async save(preference: PaletteSessionPreference | null) {
    const { draft } = this.read();
    if (!draft) {
      return;
    }
    const generation = ++this.generation;
    const binding = draft.gateway.preferenceState;
    this.pending = preference;
    this.saving = true;
    this.failed = false;
    const saved = await draft.gateway.savePalettePreference(preference).catch(() => false);
    if (generation !== this.generation || binding !== draft.gateway.preferenceState) {
      return;
    }
    this.saving = false;
    this.failed = !saved;
    if (!saved && preference && !binding?.palettePreference) {
      this.remember = false;
    }
    if (saved) {
      this.remember = preference !== null;
    }
    this.notify();
  }
}
