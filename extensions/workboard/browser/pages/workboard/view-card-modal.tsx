/** @jsxImportSource @solidjs/web */
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
import {
  AgentPicker,
  Dialog,
  DictationControl,
  SelectPicker,
} from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { WorkboardErrorToast } from "../../components/toast.tsx";
import { workboardHost } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import {
  applyWorkboardCardDraft,
  changedDraftPayload,
  draftPayload,
  resetDraftState,
  selectedWorkboardBoardParams,
  workboardCardSessionKey,
} from "../../lib/workboard/card-state.ts";
import { addWorkboardCardComment, saveWorkboardCardDraft } from "../../lib/workboard/mutations.ts";
import { getWorkboardState } from "../../lib/workboard/runtime.ts";
import {
  WORKBOARD_PRIORITIES,
  type WorkboardCard,
  type WorkboardPriority,
  type WorkboardStatus,
  type WorkboardTemplateId,
  type WorkboardUiState,
} from "../../lib/workboard/types.ts";
import { formatError } from "../../lib/workboard/normalization-utils.ts";
import { normalizeCardDraftPayload } from "../../lib/workboard/normalization.ts";
import { buildAssignableAgentPickerOptions } from "./agent-filter.ts";
import { DraftChoices } from "./view-draft-choices.tsx";
import {
  canMutate,
  formatPriorityLabel,
  workboardErrorMessage,
  workboardMutationContext,
  workboardViewState,
  renderPriorityIcon,
  formatStatusLabel,
  isWorkboardSessionChoice,
  workboardLinkedSessionTitle,
  type WorkboardProps,
} from "./view-helpers.tsx";
import { liveInputValue } from "./view-input-value.ts";
import { LabelChoices } from "./view-label-choices.tsx";

const workboardCardModalTitleId = "workboard-card-modal-title";
const workboardCardModalDescriptionId = "workboard-card-modal-description";
export const workboardCardModalId = "workboard-card-modal";
const initialDrafts = new WeakMap<WorkboardUiState, string>();

type VoiceDraftStatus = { drafting: true } | { drafting: false; filled: boolean; hints: string[] };

function draftFingerprint(state: WorkboardUiState): string {
  const payload = draftPayload(state);
  return JSON.stringify({ ...payload, title: payload.title.trim(), notes: payload.notes.trim() });
}

// Keep keystrokes in the form's presentation scope while updating the draft owner
// synchronously for dismissal and submission.
function syncDraftTextInput(
  state: WorkboardUiState,
  input: HTMLInputElement | HTMLTextAreaElement,
) {
  if (input.classList.contains("workboard-draft__title")) {
    state.draftTitle = input.value;
  } else if (input.classList.contains("workboard-draft__notes")) {
    state.draftNotes = input.value;
  } else if (input.classList.contains("workboard-comments__input")) {
    state.draftCommentBody = input.value;
  } else {
    return false;
  }

  return true;
}

function defineTemplate(
  id: WorkboardTemplateId,
  draftKey: string,
  labels: string[],
  priority: WorkboardPriority,
) {
  return { id, draftKey, labels, priority };
}

const workboardTemplates = [
  defineTemplate("bugfix", "bugfix", ["fix", "test"], "high"),
  defineTemplate("docs", "docs", ["docs"], "normal"),
  defineTemplate("release", "release", ["release"], "urgent"),
  defineTemplate("pr_review", "prReview", ["review"], "normal"),
  defineTemplate("plugin", "plugin", ["plugin"], "normal"),
];

export function openCreateModal(
  state: WorkboardUiState,
  props: Pick<WorkboardProps, "agentsList" | "defaultAgentId" | "scopeAgentId">,
  status: WorkboardStatus = "todo",
) {
  resetDraftState(state);
  state.draftStatus = status;
  const scopedAgentId = props.scopeAgentId?.trim();
  const defaultAgentId = props.agentsList?.defaultId?.trim() ?? props.defaultAgentId?.trim();
  const selectedAgentId = scopedAgentId
    ? scopedAgentId === defaultAgentId
      ? ""
      : scopedAgentId
    : state.agentFilter === "all" || state.agentFilter === "default"
      ? ""
      : state.agentFilter;
  if (
    selectedAgentId &&
    (props.agentsList
      ? buildAssignableAgentPickerOptions(props.agentsList, "").some(
          (agent) => agent.value === selectedAgentId,
        )
      : Boolean(scopedAgentId))
  ) {
    state.draftAgentId = selectedAgentId;
  }
  initialDrafts.set(state, draftFingerprint(state));
  state.draftOpen = true;
}

export function openEditModal(state: WorkboardUiState, card: WorkboardCard) {
  state.draftDiscardOpen = false;
  state.draftOpen = true;
  state.editingCardId = card.id;
  state.editingCardBase = card;
  state.draftTitle = card.title;
  state.draftNotes = card.notes ?? "";
  state.draftStatus = card.status;
  state.draftPriority = card.priority;
  state.draftLabels = [...card.labels];
  state.draftAgentId = card.agentId ?? "";
  state.draftSessionKey = workboardCardSessionKey(card) ?? "";
  state.draftTemplateId = card.metadata?.templateId ?? "";
  state.draftCommentBody = "";
}

function applyTemplate(state: WorkboardUiState, templateId: WorkboardTemplateId) {
  const template = workboardTemplates.find((entry) => entry.id === templateId);
  if (!template) {
    return;
  }
  state.draftTemplateId = template.id;
  state.draftTitle = t(`workboard.templateDraft.${template.draftKey}Title`);
  state.draftNotes = t(`workboard.templateDraft.${template.draftKey}Notes`);
  state.draftLabels = [...template.labels];
  state.draftPriority = template.priority;
}

export function CardModal(props: WorkboardProps) {
  const open = () => {
    void props.revision;
    return getWorkboardState(props.host).draftOpen;
  };
  return (
    <Show when={open()}>
      <CardModalContent {...props} />
    </Show>
  );
}

function CardModalContent(props: WorkboardProps) {
  const initialActiveElement = document.activeElement;
  const initialReturnFocusTarget =
    initialActiveElement instanceof HTMLElement && initialActiveElement !== document.body
      ? initialActiveElement
      : undefined;
  const [draftRevision, setDraftRevision] = createSignal(0);
  const state = workboardViewState(() => props);
  const draftTitle = () => {
    draftRevision();
    return state().draftTitle;
  };
  const commentBody = () => {
    draftRevision();
    return state().draftCommentBody;
  };
  const titleValue = liveInputValue(draftTitle);
  const notesValue = liveInputValue(() => state().draftNotes);
  const commentValue = liveInputValue(commentBody);
  const visibleError = () => workboardErrorMessage(state(), props.pageError);
  const statusOptions = () =>
    state().statuses.map((status) => ({
      value: status,
      label: formatStatusLabel(status),
    }));
  const priorityOptions = () =>
    WORKBOARD_PRIORITIES.map((priority) => ({
      value: priority,
      label: formatPriorityLabel(priority),
    }));
  const defaultAgentId = () => props.agentsList?.defaultId ?? props.defaultAgentId ?? "";
  const assignableAgentOptions = () =>
    buildAssignableAgentPickerOptions(props.agentsList, state().draftAgentId, defaultAgentId());
  const roster = createMemo(() => props.sessions);
  const sessionResolution = createMemo(() => props.sessionResolution);
  const draftSessionKey = createMemo(() => state().draftSessionKey);
  const sessionOptions = createMemo(() => {
    const resolution = sessionResolution();
    const candidates =
      resolution?.status === "resolved" ? [resolution.session] : (resolution?.candidates ?? []);
    const rows = new Map(roster());
    const normalizeKey = workboardHost().sessions.normalizeKey;
    for (const session of candidates) {
      rows.set(normalizeKey(session.key), session);
    }
    const linkedKey = draftSessionKey();
    const options: Parameters<typeof SelectPicker>[0]["options"][number][] = [
      { value: "", label: t("workboard.noLinkedSession") },
    ];
    let includesLinked = false;
    for (const session of rows.values()) {
      if (!isWorkboardSessionChoice(session, session.key === linkedKey)) {
        continue;
      }
      includesLinked ||= session.key === linkedKey;
      const name = workboardLinkedSessionTitle(session);
      options.push({
        value: session.key,
        label: session.archived ? t("workboard.archivedSessionOption", { name }) : name,
        description: session.key,
      });
    }
    if (linkedKey && !includesLinked) {
      options.push({
        value: linkedKey,
        label: workboardLinkedSessionTitle(null),
        description: linkedKey,
      });
    }
    return options;
  });
  const editing = () => Boolean(state().editingCardId);
  const editingCard = () =>
    state().editingCardId
      ? (state().cards.find((card) => card.id === state().editingCardId) ?? null)
      : null;
  const comments = () => [...(editingCard()?.metadata?.comments ?? [])];
  const draftCommentBusy = () => editing() && state().busyCardIds.has(state().editingCardId ?? "");
  const draftFieldsBusy = () =>
    !canMutate(props) ||
    state().loading ||
    (editing() && state().dispatching) ||
    state().draftSaving ||
    draftCommentBusy();
  // Speech only prefills this form: one `workboard.cards.draft` request per utterance,
  // written into the draft fields. Create stays the one path that writes a card.
  const [voiceDraft, setVoiceDraft] = createSignal<VoiceDraftStatus>();
  let mounted = true;
  onCleanup(() => {
    mounted = false;
  });
  const voiceDrafting = () => voiceDraft()?.drafting === true;
  const voiceStatusText = () => {
    const status = voiceDraft();
    if (!status) {
      return "";
    }
    if (status.drafting) {
      return t("workboard.voice.newCardDrafting");
    }
    return status.filled
      ? t("workboard.voice.newCardPrefilled")
      : t("workboard.voice.newCardNothing");
  };
  const voiceHints = () => {
    const status = voiceDraft();
    return status && !status.drafting ? status.hints : [];
  };
  const draftFromVoice = async (voiceText: string) => {
    const client = props.client;
    if (!client) {
      return;
    }
    setVoiceDraft({ drafting: true });
    try {
      const result = normalizeCardDraftPayload(
        await client.request("workboard.cards.draft", {
          voiceText,
          ...selectedWorkboardBoardParams(state()),
        }),
      );
      // A dismissed dialog's answer must not land in the next card's draft.
      if (!mounted) {
        return;
      }
      applyWorkboardCardDraft(state(), result.draft, defaultAgentId());
      setVoiceDraft({
        drafting: false,
        filled: Object.keys(result.draft).length > 0,
        hints: result.hints,
      });
      setDraftRevision((revision) => revision + 1);
    } catch (error) {
      if (!mounted) {
        return;
      }
      setVoiceDraft(undefined);
      state().error = t("workboard.voice.newCardFailed", { error: formatError(error) });
    }
    props.onRequestUpdate?.();
  };
  const draftWriteBusy = () => state().dispatching || draftFieldsBusy();
  // Save completion resets this shared draft. Lock every edit and dismissal path
  // only for that write so stale drafts can still use Cancel to recover readiness.
  const draftDismissalBusy = () => state().draftSaving;
  const dismissDraft = () => {
    if (draftDismissalBusy()) {
      return false;
    }
    const changed =
      state().draftCommentBody.trim() ||
      (editing()
        ? Object.keys(changedDraftPayload(state())).length > 0
        : draftFingerprint(state()) !== initialDrafts.get(state()));
    if (changed) {
      state().draftDiscardOpen = true;
      props.onRequestUpdate?.();
      return false;
    }
    resetDraftState(state());
    props.onRequestUpdate?.();
    return true;
  };
  const draftDialog = (
    <Dialog
      {...{
        returnFocusTarget: initialReturnFocusTarget,
        label: editing() ? t("workboard.editCard") : t("workboard.newCard"),
        description: editing() ? t("workboard.editCardHelp") : t("workboard.newCardHelp"),
        style:
          "--openclaw-modal-width: 700px; --openclaw-modal-max-height: calc(100dvh - 40px); --openclaw-modal-backdrop-filter: blur(1px); --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.32);",
        onCancel: dismissDraft,
      }}
    >
      <>
        <form
          id={workboardCardModalId}
          class="workboard-draft workboard-card-draft"
          aria-busy={draftFieldsBusy() ? "true" : "false"}
          onInput={(event: InputEvent) => {
            const input = event.target;
            if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
              if (syncDraftTextInput(state(), input)) {
                setDraftRevision((revision) => revision + 1);
              }
            }
          }}
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            if (draftWriteBusy()) {
              return;
            }
            void saveWorkboardCardDraft(workboardMutationContext(props));
          }}
        >
          <div class="workboard-modal__header">
            <div>
              <h2 id={workboardCardModalTitleId}>
                {editing() ? t("workboard.editCard") : t("workboard.newCard")}
              </h2>
              <p id={workboardCardModalDescriptionId} class="workboard-draft__accessible-label">
                {editing() ? t("workboard.editCardHelp") : t("workboard.newCardHelp")}
              </p>
            </div>
            <div class="workboard-modal__header-actions">
              {!editing() ? (
                <DictationControl
                  enabled={Boolean(props.client) && !draftFieldsBusy() && !voiceDrafting()}
                  disabledReason={
                    voiceDrafting()
                      ? t("workboard.voice.newCardDrafting")
                      : t("workboard.voice.newCardUnavailable")
                  }
                  accessibleLabel={t("workboard.voice.newCardLabel")}
                  onStart={() => setVoiceDraft(undefined)}
                  onTranscript={(text) => void draftFromVoice(text)}
                  onError={(message) => {
                    state().error = message;
                    props.onRequestUpdate?.();
                  }}
                  class="workboard-draft__voice"
                />
              ) : undefined}
              <span title={t("common.cancel")}>
                <button
                  class="btn btn--icon workboard-modal__close"
                  type="button"
                  aria-label={t("common.cancel")}
                  disabled={draftDismissalBusy()}
                  onClick={dismissDraft}
                >
                  {icons.x}
                </button>
              </span>
            </div>
          </div>
          <div class="workboard-draft__body">
            <div class="workboard-draft__main">
              <div class="workboard-draft__title-block">
                {!editing() ? (
                  // Stays mounted while empty so the first message is announced.
                  <div class="workboard-draft__voice-status" aria-live="polite">
                    <Show when={voiceStatusText()}>
                      <p>{voiceStatusText()}</p>
                    </Show>
                    <Show when={voiceHints().length}>
                      <ul>
                        <For each={voiceHints()}>{(hint) => <li>{hint}</li>}</For>
                      </ul>
                    </Show>
                  </div>
                ) : undefined}
                <label class="workboard-field">
                  <span class="workboard-draft__accessible-label">{t("workboard.fieldTitle")}</span>
                  <input
                    class="settings-input workboard-draft__title"
                    autofocus
                    placeholder={t("workboard.titlePlaceholder")}
                    disabled={draftFieldsBusy()}
                    ref={titleValue}
                  />
                </label>
              </div>
              {!editing() ? (
                <div class="workboard-template-strip" aria-label={t("workboard.templatesLabel")}>
                  <span class="workboard-template-strip__label">
                    {t("workboard.suggestionsLabel")}
                  </span>
                  <For each={workboardTemplates} keyed={(template) => template.id}>
                    {(template) => (
                      <button
                        class="workboard-template-strip__suggestion"
                        type="button"
                        disabled={draftFieldsBusy()}
                        onClick={() => {
                          applyTemplate(state(), template().id);
                          props.onRequestUpdate?.();
                        }}
                      >
                        {icons.plus} {t(`workboard.template.${template().id}`)}
                      </button>
                    )}
                  </For>
                </div>
              ) : undefined}
              <label class="workboard-field">
                <span class="workboard-draft__accessible-label">{t("workboard.fieldNotes")}</span>
                <textarea
                  class="settings-input workboard-draft__notes"
                  rows="3"
                  placeholder={t("workboard.notesPlaceholder")}
                  disabled={draftFieldsBusy()}
                  ref={notesValue}
                />
              </label>
            </div>
            <div class="workboard-draft__meta">
              <DraftChoices<WorkboardStatus>
                {...{
                  name: "status",
                  value: state().draftStatus,
                  options: statusOptions(),
                  label: t("workboard.fieldStatus"),
                  onChange: (value) => {
                    state().draftStatus = value;
                    props.onRequestUpdate?.();
                  },
                  disabled: draftFieldsBusy(),
                }}
              />
              <div class="workboard-field">
                <span>{t("workboard.fieldAgent")}</span>
                <AgentPicker
                  {...{
                    options: assignableAgentOptions(),
                    value: state().draftAgentId,
                    accessibleLabel: t("workboard.fieldAgent"),
                    disabled: draftFieldsBusy(),
                    onSelect: (value: string) => {
                      state().draftAgentId = value;
                      props.onRequestUpdate?.();
                    },
                  }}
                  class="workboard-agent-select"
                />
              </div>
              <div class="workboard-field">
                <span>{t("workboard.fieldSession")}</span>
                <SelectPicker
                  {...{
                    value: state().draftSessionKey,
                    options: sessionOptions(),
                    accessibleLabel: t("workboard.fieldSession"),
                    searchable: true,
                    onSelect: (value) => {
                      state().draftSessionKey = value;
                      props.onRequestUpdate?.();
                    },
                    disabled: draftFieldsBusy(),
                  }}
                  class="workboard-session-select"
                />
              </div>
              <DraftChoices<WorkboardPriority>
                {...{
                  name: "priority",
                  value: state().draftPriority,
                  options: priorityOptions(),
                  renderIcon: renderPriorityIcon,
                  label: t("workboard.fieldPriority"),
                  onChange: (value) => {
                    state().draftPriority = value;
                    props.onRequestUpdate?.();
                  },
                  disabled: draftFieldsBusy(),
                }}
              />
              <div class="workboard-field">
                <span>{t("workboard.fieldLabels")}</span>
                <LabelChoices
                  owner={props}
                  value={state().draftLabels}
                  limit={12}
                  disabled={draftFieldsBusy()}
                  onChange={(labels) => {
                    state().draftLabels = labels;
                    props.onRequestUpdate?.();
                  }}
                />
              </div>
            </div>
            {editing() ? (
              <section
                class="workboard-field workboard-field--wide"
                aria-labelledby="workboard-card-comments-title"
              >
                <span id="workboard-card-comments-title">
                  {t("workboard.badgeComments", { count: String(comments().length) })}
                </span>
                {comments().length ? (
                  <ol>
                    <For each={[...comments()]} keyed={(comment) => comment.id}>
                      {(comment) => <li>{comment().body}</li>}
                    </For>
                  </ol>
                ) : undefined}
                <textarea
                  class="settings-input workboard-comments__input"
                  aria-labelledby="workboard-card-comments-title"
                  disabled={draftFieldsBusy()}
                  ref={commentValue}
                />
                <div class="workboard-modal__actions">
                  <button
                    class="btn workboard-comments__submit"
                    type="button"
                    disabled={draftWriteBusy() || !commentBody().trim()}
                    onClick={() => {
                      void addWorkboardCardComment(workboardMutationContext(props));
                    }}
                  >
                    {icons.plus} {t("common.create")}
                  </button>
                </div>
              </section>
            ) : undefined}
          </div>
          <openclaw-modal-actions class="workboard-modal__actions">
            <button
              class="btn"
              type="button"
              disabled={draftDismissalBusy()}
              onClick={dismissDraft}
            >
              {t("common.cancel")}
            </button>
            <button
              class="btn primary workboard-draft__submit"
              disabled={draftWriteBusy() || !draftTitle().trim()}
            >
              {editing() ? t("common.save") : t("common.create")}
            </button>
          </openclaw-modal-actions>
        </form>
        <WorkboardErrorToast
          owner={state()}
          error={visibleError()}
          {...{
            hidden: state().draftDiscardOpen,
          }}
        />
      </>
    </Dialog>
  );
  const keepEditing = () => {
    state().draftDiscardOpen = false;
    props.onRequestUpdate?.();
  };
  const discardTitle = () =>
    editing() ? t("workboard.discardChangesTitle") : t("workboard.discardCardTitle");
  return (
    <>
      {draftDialog}
      {state().draftDiscardOpen ? (
        <CardDiscardDialog
          {...{
            title: discardTitle(),
            onKeepEditing: keepEditing,
            onDiscard: () => {
              if (state().draftSaving) {
                return;
              }
              resetDraftState(state());
              props.onRequestUpdate?.();
            },
            error: <WorkboardErrorToast owner={state()} error={visibleError()} />,
          }}
        />
      ) : undefined}
    </>
  );
}

export function CardDiscardDialog(props: {
  title: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
  error?: import("@solidjs/web").JSX.Element;
}) {
  return (
    <Dialog
      {...{
        label: props.title,
        description: t("workboard.discardDraftHelp"),
        style:
          "--openclaw-modal-width: 400px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
        onCancel: () => {
          props.onKeepEditing();
          return true;
        },
      }}
    >
      <>
        <section class="workboard-discard">
          <h2>{props.title}</h2>
          <p>{t("workboard.discardDraftHelp")}</p>
          <openclaw-modal-actions class="workboard-discard__actions">
            <button class="btn" type="button" autofocus onClick={() => props.onKeepEditing()}>
              {t("workboard.keepEditing")}
            </button>
            <button class="btn danger" type="button" onClick={() => props.onDiscard()}>
              {t("workboard.discardDraft")}
            </button>
          </openclaw-modal-actions>
        </section>
        {props.error ?? undefined}
      </>
    </Dialog>
  );
}
