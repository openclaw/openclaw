import { createSignal, onSettled, Show } from "solid-js";
import type {
  UsersPersonalFileGetResult,
  UsersPersonalFileSetResult,
} from "../../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import {
  RetryAction,
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsSection,
} from "../../components/solid/settings-ui.tsx";
import { registerPersonalInstructionsEnglish } from "../../i18n/locales/en-personal-instructions.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectAgents } from "../../lib/reactive/domain-capabilities.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { PROFILE_SETTINGS_TARGET_IDS } from "../config/settings-targets.ts";

registerEnglishCatalog(registerPersonalInstructionsEnglish);

type PersonalFileReceipt = { operation: "load" | "save" };

class PersonalInstructionsState {
  agentId = "";
  file: UsersPersonalFileGetResult | null = null;
  draft = "";
  private activeRequest: PersonalFileReceipt | null = null;
  private detachedSaves = new Map<string, PersonalFileReceipt>();
  error: string | null = null;
  saved = false;
  client: GatewayBrowserClient | null = null;
  profileId: string | null = null;
  connectionId: string | null = null;
  gatewayUrl: string | null = null;
  available = false;
  multipleProfiles = false;
  drafts = new Map<string, { file: UsersPersonalFileGetResult; content: string }>();

  constructor(
    readonly context: ApplicationContext,
    readonly publish: () => void,
  ) {}

  get agents() {
    return this.context.agents.state?.agentsList?.agents ?? [];
  }
  get dirty() {
    return this.file !== null && this.draft !== this.file.content;
  }

  get pending() {
    return this.activeRequest?.operation ?? null;
  }

  get canSave() {
    return (
      this.available &&
      !this.pending &&
      this.dirty &&
      this.file?.agentId === this.agentId &&
      this.draft.length <= 4000 &&
      this.agents.some((agent) => agent.id === this.agentId)
    );
  }

  get unavailableMessage() {
    const snapshot = this.context.gateway.snapshot;
    return snapshot.phase !== "connected"
      ? t("profilePage.personalInstructions.offline")
      : !this.multipleProfiles || !snapshot.selfUser?.id
        ? t("profilePage.personalInstructions.signIn")
        : t("profilePage.personalInstructions.accessRequired");
  }

  dispose() {
    this.client = null;
    this.available = false;
    this.activeRequest = null;
    this.detachedSaves.clear();
  }

  syncContext() {
    const snapshot = this.context.gateway.snapshot;
    const connected = snapshot.phase === "connected";
    // Hello can arrive before profile resolution. Keep the draft private until
    // identity is known, then restore it only for the same person and Gateway.
    // A reconnect keeps the old hash so concurrent edits still conflict.
    const profileId = snapshot.selfUser?.id ?? this.profileId;
    const gatewayUrl = this.context.gateway.connection.gatewayUrl;
    const connectionId = snapshot.hello?.server?.connId ?? null;
    this.multipleProfiles = snapshot.hello?.policy?.hasMultipleSessionSharingIdentities === true;
    const available =
      connected &&
      this.multipleProfiles &&
      Boolean(snapshot.selfUser?.id) &&
      hasOperatorSelfReadAccess(snapshot.hello?.auth ?? null);
    const identityChanged = profileId !== this.profileId || gatewayUrl !== this.gatewayUrl;
    const sourceChanged =
      identityChanged ||
      snapshot.client !== this.client ||
      connectionId !== this.connectionId ||
      available !== this.available;
    if (sourceChanged) {
      this.client = snapshot.client;
      this.connectionId = connectionId;
      this.gatewayUrl = gatewayUrl;
      this.profileId = profileId;
      this.available = available;
      if (identityChanged) {
        this.file = null;
        this.draft = "";
        this.agentId = "";
        this.drafts.clear();
      }
    }
    // Settings owns the target. Keep unsaved drafts scoped to this person,
    // Gateway and agent rather than blocking or reverting the global selector.
    const selectedId = this.context.settingsAgentSelection.state.selectedId;
    const nextAgentId = this.agents.some((agent) => agent.id === selectedId) ? selectedId! : "";
    const previousAgentId = this.agentId;
    const agentChanged = nextAgentId !== previousAgentId;
    if (agentChanged) {
      if (this.dirty && this.file) {
        this.drafts.set(this.agentId, { file: this.file, content: this.draft });
      } else {
        this.drafts.delete(this.agentId);
      }
      this.agentId = nextAgentId;
      const pending = this.drafts.get(nextAgentId);
      this.drafts.delete(nextAgentId);
      this.file = pending?.file ?? null;
      this.draft = pending?.content ?? "";
    }
    if (sourceChanged || agentChanged) {
      if (sourceChanged) {
        this.detachedSaves.clear();
      } else if (this.activeRequest?.operation === "save") {
        this.detachedSaves.set(previousAgentId, this.activeRequest);
      }
      this.activeRequest = null;
      this.error = null;
      this.saved = false;
    }
    if (this.available && this.agentId && !this.dirty && (sourceChanged || agentChanged)) {
      this.load();
    }
    this.publish();
  }

  load() {
    const client = this.client;
    const agentId = this.agentId;
    const profileId = this.profileId;
    if (!client || !this.available || !agentId || this.pending) {
      return;
    }
    void this.requestFile("load", { agentId, profileId }, () =>
      client.request<UsersPersonalFileGetResult>("users.personalFile.get", { agentId }),
    );
  }

  save() {
    const client = this.client;
    const file = this.file;
    if (!client || !file || !this.canSave) {
      return;
    }
    const content = this.draft;
    void this.requestFile("save", file, () =>
      client.request<UsersPersonalFileSetResult>("users.personalFile.set", {
        agentId: file.agentId,
        content,
        expectedHash: file.hash,
      }),
    );
  }

  async requestFile(
    operation: PersonalFileReceipt["operation"],
    target: { agentId: string; profileId: string | null },
    request: () => Promise<UsersPersonalFileGetResult>,
  ) {
    const receipt = { operation };
    const draft = this.draft;
    const isCurrent = () =>
      this.agentId === target.agentId &&
      (this.activeRequest === receipt || this.detachedSaves.get(target.agentId) === receipt);
    this.detachedSaves.delete(target.agentId);
    this.activeRequest = receipt;
    this.error = null;
    this.saved = false;
    this.publish();
    try {
      const result = await request();
      if (!isCurrent()) {
        return;
      }
      if (result.agentId !== target.agentId || result.profileId !== target.profileId) {
        throw new Error(t("profilePage.personalInstructions.contextChanged"));
      }
      this.file = result;
      if (this.draft === draft) {
        this.draft = result.content;
      }
      this.drafts.delete(result.agentId);
      this.saved = operation === "save" && this.draft === result.content;
    } catch (error) {
      if (isCurrent()) {
        this.error = formatUiError(error);
      }
    } finally {
      const shouldPublish = isCurrent();
      if (this.activeRequest === receipt) {
        this.activeRequest = null;
      }
      if (this.detachedSaves.get(target.agentId) === receipt) {
        this.detachedSaves.delete(target.agentId);
      }
      if (shouldPublish) {
        this.publish();
      }
    }
  }

  async reload() {
    if (
      this.dirty &&
      !(await showConfirmDialog({
        title: t("profilePage.personalInstructions.discard"),
        message: t("profilePage.personalInstructions.discardBody"),
        confirmLabel: t("profilePage.personalInstructions.discardAction"),
        danger: true,
      }))
    ) {
      return;
    }
    this.load();
  }
}

export function PersonalInstructions(props: { hidden?: boolean }) {
  const context = useApplication();
  const roster = projectAgents(context.agents);
  const [revision, setRevision] = createSignal(0, { ownedWrite: true });
  const state = new PersonalInstructionsState(context, () => setRevision((value) => value + 1));
  const view = () => {
    revision();
    return state;
  };
  onSettled(() => {
    const sync = () => state.syncContext();
    const stops = [
      // Connection changes retire personal-file requests and isolate drafts by person and Gateway.
      context.gateway.subscribe(sync),
      // Roster changes reconcile the personal-file target before another read or save.
      context.agents.subscribe(sync),
      // Selection receipts preserve the old agent's draft and retire its pending file work.
      context.settingsAgentSelection.subscribe(sync),
    ];
    state.syncContext();
    void context.agents.ensureList();
    return () => {
      stops.forEach((stop) => stop());
      state.dispose();
    };
  });

  function Editor() {
    return (
      <div class="personal-instructions" aria-busy={view().pending ? "true" : "false"}>
        <Show when={view().file}>
          <textarea
            id="personal-instructions-content"
            class="settings-input personal-instructions__editor"
            rows={7}
            value={view().draft}
            disabled={view().pending !== null}
            aria-label={t("profilePage.personalInstructions.title")}
            aria-describedby="personal-instructions-guidance"
            onInput={(event) => {
              state.draft = event.currentTarget.value;
              state.saved = false;
              state.publish();
            }}
          />
          <div id="personal-instructions-guidance" class="settings-row__desc">
            {t("profilePage.personalInstructions.guidance", {
              count: String(view().draft.length),
            })}
            {view().file?.missing ? ` ${t("profilePage.personalInstructions.missing")}` : null}
          </div>
          <Show when={view().draft.length > 4000}>
            <div role="alert">{t("profilePage.personalInstructions.tooLong")}</div>
          </Show>
        </Show>
        <Show when={view().error}>
          <div class="personal-instructions__error" role="alert">
            {view().error}{" "}
            <Show when={view().dirty}>{t("profilePage.personalInstructions.failureHint")}</Show>
          </div>
        </Show>
        <div class="personal-instructions__actions">
          <button
            class="btn"
            type="button"
            disabled={!view().file}
            aria-disabled={view().canSave ? undefined : "true"}
            tabindex={view().canSave ? undefined : -1}
            onClick={() => state.save()}
          >
            {view().pending === "save" ? t("common.saving") : t("common.save")}
          </button>
          <Show when={view().error}>
            <button
              class="btn"
              disabled={view().pending !== null}
              onClick={() => void state.reload()}
            >
              {t("profilePage.personalInstructions.reload")}
            </button>
          </Show>
          <span class="settings-row__desc" role="status">
            {view().dirty
              ? t("profilePage.personalInstructions.dirty")
              : view().saved
                ? t("profilePage.personalInstructions.saved")
                : null}
          </span>
        </div>
      </div>
    );
  }

  return (
    <openclaw-personal-instructions hidden={props.hidden}>
      <Show when={view().multipleProfiles}>
        <div id={PROFILE_SETTINGS_TARGET_IDS.personalInstructions}>
          <SettingsSection
            title={t("profilePage.personalInstructions.title")}
            description={t("profilePage.personalInstructions.description")}
          >
            <Show
              when={view().available}
              fallback={<SettingsEmpty message={view().unavailableMessage} />}
            >
              <Show when={roster.read().agentsError}>
                <SettingsEmpty
                  message={
                    <span role="alert">
                      {formatUiError(roster.read().agentsError)}{" "}
                      <RetryAction type="button" onRetry={() => void context.agents.ensureList()} />
                    </span>
                  }
                />
              </Show>
              <Show
                when={view().agents.length}
                fallback={
                  <Show when={!roster.read().agentsError}>
                    <Show
                      when={roster.read().agentsList && !roster.read().agentsLoading}
                      fallback={<SettingsLoadingSkeleton label={t("common.loading")} rows={1} />}
                    >
                      <SettingsEmpty message={t("profilePage.personalInstructions.noAgents")} />
                    </Show>
                  </Show>
                }
              >
                <Editor />
              </Show>
            </Show>
          </SettingsSection>
        </div>
      </Show>
    </openclaw-personal-instructions>
  );
}
