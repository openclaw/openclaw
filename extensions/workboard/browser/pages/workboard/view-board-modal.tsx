/** @jsxImportSource @solidjs/web */
import {
  normalizeWorkboardSessionsBoardSpec,
  type WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  For,
  Loading,
  onSettled,
} from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { AppearancePicker, Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { WorkboardErrorToast, WorkboardToast } from "../../components/toast.tsx";
import { WorkboardBoardGlyph } from "../../components/workboard-board-glyph.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { WorkboardBoardMetadata, WorkboardBoardSummary } from "../../lib/workboard/types.ts";
import { liveInputValue } from "./view-input-value.ts";
import {
  SessionsScopeEditor,
  hasSessionsScopeFilters,
  editedScopeFields,
  sessionsScopeForSave,
  type SessionsBoardScope,
  type SessionsScopeChoice,
} from "./view-sessions-scope.tsx";

export type BoardDraft = {
  id: string;
  name: string;
  icon: string;
  color: string;
  kind: "cards" | "sessions";
  create?: boolean;
  sessions?: WorkboardSessionsBoardSpec;
  /** Editable copy of the whole saved scope; fields the editor does not show pass through. */
  scope?: SessionsBoardScope;
  /** Opens the board's filters, which otherwise start collapsed under Advanced. */
  openScope?: boolean;
};
const originals = new WeakMap<
  BoardDraft,
  Pick<BoardDraft, "name" | "icon" | "color" | "sessions">
>();

const SCOPE_OPTIONS = [
  ["includeSubagents", "subagents"],
  ["includeHome", "home"],
  ["includeAutomation", "automation"],
  ["includeArchived", "archived"],
] as const;
type ScopeOption = (typeof SCOPE_OPTIONS)[number][0];

function scopeIncludes(scope: SessionsBoardScope | undefined, option: ScopeOption): boolean {
  // Subagents stay on a board unless its scope opts out; the other sessions opt in.
  return option === "includeSubagents"
    ? scope?.includeSubagents !== false
    : scope?.[option] === true;
}

function sessionColumnsKey(spec: WorkboardSessionsBoardSpec): string {
  // The fallback radio treats an omitted flag and an explicit false alike.
  return JSON.stringify(
    spec.columns.map((column) => ({ ...column, fallback: column.fallback ?? false })),
  );
}

export function createBoardDraft(board: WorkboardBoardSummary, openScope = false): BoardDraft {
  const fields = { name: board.name ?? board.id, icon: board.icon ?? "", color: board.color ?? "" };
  const draft: BoardDraft = {
    id: board.id,
    ...fields,
    kind: board.kind ?? "cards",
    ...(board.sessions
      ? {
          sessions: structuredClone(board.sessions),
          scope: structuredClone(board.sessions.scope ?? {}),
          ...(openScope ? { openScope } : {}),
        }
      : {}),
  };
  originals.set(draft, {
    ...fields,
    sessions: structuredClone(draft.sessions),
  });
  return draft;
}

export function createNewBoardDraft(): BoardDraft {
  const draft: BoardDraft = {
    id: `board-${crypto.randomUUID()}`,
    name: "",
    icon: "",
    color: "",
    kind: "cards",
    create: true,
    scope: {},
  };
  originals.set(draft, { name: "", icon: "", color: "" });
  return draft;
}

export function BoardModal(props: {
  revision?: number;
  draft: BoardDraft;
  pageError?: string | null;
  toastOwner: object;
  client: GatewayBrowserClient | null;
  /** Session choices for a Sessions board's picked-session filter. */
  sessions: readonly SessionsScopeChoice[];
  readonly canWrite: boolean;
  onSaved: (board: WorkboardBoardMetadata) => void;
  onCancel: () => void;
  onChange: () => void;
}) {
  const initialActiveElement = document.activeElement;
  const initialReturnFocusTarget =
    initialActiveElement instanceof HTMLElement && initialActiveElement !== document.body
      ? initialActiveElement
      : undefined;
  const draft = () => {
    void props.revision;
    return props.draft;
  };
  let disposed = false;
  let busy = false;
  const [saving, setSaving] = createOptimistic(false);
  const [completion, setCompletion] = createSignal<Promise<void>>();
  const completed = createMemo(() => completion()?.then(() => null) ?? null);
  const presentSaving = action(function* (pending: Promise<void>) {
    setSaving(true);
    yield pending;
  });
  onSettled(() => () => {
    disposed = true;
  });
  const nameValue = liveInputValue(() => draft().name);
  const persist = async (initialDraft: BoardDraft, client: GatewayBrowserClient) => {
    busy = true;
    const isCurrent = () => !disposed && props.client === client;
    try {
      const sessions = initialDraft.sessions
        ? normalizeWorkboardSessionsBoardSpec(initialDraft.sessions)
        : undefined;
      const input: Record<string, unknown> = { id: initialDraft.id };
      const scope =
        initialDraft.kind === "sessions" && initialDraft.scope
          ? sessionsScopeForSave(initialDraft.scope)
          : undefined;
      if (initialDraft.create && initialDraft.kind === "sessions") {
        input.kind = "sessions";
        if (hasSessionsScopeFilters(scope)) {
          input.scope = scope;
        }
      }
      const clearAppearance: string[] = [];
      const original = originals.get(initialDraft);
      const opening = original?.sessions
        ? normalizeWorkboardSessionsBoardSpec(original.sessions)
        : undefined;
      const columns =
        sessions && (!opening || sessionColumnsKey(sessions) !== sessionColumnsKey(opening))
          ? sessions.columns
          : undefined;
      const scopeChanges =
        !initialDraft.create && scope
          ? {
              ...editedScopeFields(opening?.scope, scope),
              ...Object.fromEntries(
                SCOPE_OPTIONS.map(([option]) => option)
                  .filter(
                    (option) =>
                      scopeIncludes(scope, option) !== scopeIncludes(opening?.scope, option),
                  )
                  .map((option) => [option, scopeIncludes(scope, option)]),
              ),
            }
          : {};
      const hasScopeChanges = Object.keys(scopeChanges).length > 0;
      for (const field of ["name", "icon", "color"] as const) {
        const value = initialDraft[field].trim();
        if (value !== original?.[field]) {
          if (!value && field !== "name") {
            clearAppearance.push(field);
          } else {
            input[field] = value;
          }
        }
      }
      if (clearAppearance.length > 0) {
        input.clearAppearance = clearAppearance;
      }
      const { board } = await client.request<{ board: WorkboardBoardMetadata }>(
        "workboard.boards.upsert",
        input,
      );
      if (!isCurrent()) {
        return;
      }
      if (columns || hasScopeChanges) {
        if (!props.canWrite) {
          throw new Error(t("workboard.sessionsBoard.writeUnavailable"));
        }
        await client.request("workboard.sessionsBoard.update", {
          boardId: initialDraft.id,
          patch: {
            ...(columns ? { columns } : {}),
            ...(hasScopeChanges ? { scopeChanges } : {}),
          },
        });
      }
      if (isCurrent()) {
        props.onSaved(board);
      }
    } catch (error) {
      if (isCurrent()) {
        throw error;
      }
    } finally {
      busy = false;
    }
  };
  const save = async () => {
    if (!props.client || !props.canWrite || busy || !draft().name.trim()) {
      return;
    }
    const pending = persist(draft(), props.client);
    // A disconnected or disposed view must still consume its admitted write.
    void pending.catch(() => undefined);
    void setCompletion(pending);
    // Publish the new outcome before the saving transition can hold it.
    await Promise.resolve();
    if (!disposed) {
      await presentSaving(pending).catch(() => undefined);
    }
  };
  return (
    <Dialog
      {...{
        label: t(draft().create ? "workboard.newBoard" : "workboard.editBoard"),
        returnFocusTarget: initialReturnFocusTarget,
        style: `--openclaw-modal-width: ${draft().sessions ? "640px" : "420px"}; --openclaw-modal-backdrop-filter: blur(1px);`,
        onCancel: () => {
          if (busy) {
            return false;
          }
          props.onCancel();
          return true;
        },
      }}
    >
      <>
        <form
          class="workboard-draft workboard-board-draft"
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            void save();
          }}
        >
          <div class="workboard-modal__header">
            <h2>{t(draft().create ? "workboard.newBoard" : "workboard.editBoard")}</h2>
            <button
              class="btn btn--icon workboard-modal__close"
              type="button"
              aria-label={t("common.close")}
              disabled={saving()}
              onClick={() => props.onCancel()}
            >
              {icons.x}
            </button>
          </div>
          {draft().create ? (
            <fieldset class="workboard-board-kind" disabled={saving() || !props.canWrite}>
              <legend>{t("workboard.boardKind")}</legend>
              <For each={["cards", "sessions"] as const} keyed={(kind) => kind}>
                {(kind) => (
                  <label>
                    <input
                      type="radio"
                      name="board-kind"
                      value={kind()}
                      checked={draft().kind === kind()}
                      onChange={() => {
                        draft().kind = kind();
                        props.onChange();
                      }}
                    />
                    {t(
                      kind() === "cards" ? "workboard.cardsBoard" : "workboard.sessionsBoard.kind",
                    )}
                  </label>
                )}
              </For>
            </fieldset>
          ) : undefined}
          <div class="workboard-board-draft__identity">
            <div class="workboard-board-draft__preview">
              <WorkboardBoardGlyph board={draft()} />
            </div>
            <label class="workboard-board-draft__name">
              <span>{t("workboard.boardName")}</span>
              <input
                class="settings-input"
                autofocus
                required
                ref={nameValue}
                disabled={saving() || !props.canWrite}
                onInput={(event) => {
                  draft().name = event.currentTarget.value;
                  props.onChange();
                }}
              />
            </label>
          </div>
          <section
            class="workboard-board-draft__appearance"
            aria-label={t("workboard.boardAppearance")}
          >
            <AppearancePicker
              {...{
                icon: draft().icon || null,
                color: draft().color || null,
                clearable: true,
                onChange: ({ icon, color }) => {
                  draft().icon = icon ?? "";
                  draft().color = color ?? "";
                  props.onChange();
                },
              }}
              disabled={saving() || !props.canWrite}
            />
          </section>
          {draft().sessions ? (
            <SessionsEditor
              draft={draft()}
              canWrite={props.canWrite}
              saving={saving()}
              onChange={props.onChange}
              revision={props.revision}
            />
          ) : undefined}
          {draft().kind === "sessions" && draft().scope ? (
            <SessionsScopeEditor
              scope={draft().scope!}
              revision={props.revision}
              initialOpen={props.draft.openScope}
              disabled={saving() || !props.canWrite}
              client={props.client}
              sessions={props.sessions}
              onChange={props.onChange}
            />
          ) : undefined}
          {draft().sessions ? (
            <Loading
              on={completion()}
              fallback={
                props.pageError && (
                  <div class="workboard-sessions__warning" role="alert">
                    {props.pageError}
                  </div>
                )
              }
            >
              <Errored
                fallback={(error) => (
                  <div class="workboard-sessions__warning" role="alert">
                    {formatUiError(error())}
                  </div>
                )}
              >
                {completed()}
                {props.pageError && (
                  <div class="workboard-sessions__warning" role="alert">
                    {props.pageError}
                  </div>
                )}
              </Errored>
            </Loading>
          ) : undefined}
          <openclaw-modal-actions class="workboard-modal__actions">
            <button class="btn" type="button" disabled={saving()} onClick={() => props.onCancel()}>
              {t("common.cancel")}
            </button>
            <button
              class="btn primary"
              type="submit"
              disabled={saving() || !props.client || !props.canWrite || !draft().name.trim()}
            >
              {t(draft().create ? "common.create" : "common.save")}
            </button>
          </openclaw-modal-actions>
        </form>
        {!draft().sessions ? (
          <Loading
            on={completion()}
            fallback={<WorkboardErrorToast owner={props.toastOwner} error={props.pageError} />}
          >
            <Errored
              fallback={(error) => (
                <WorkboardToast
                  owner={draft()}
                  message={formatUiError(error())}
                  key={completion()}
                  tone="error"
                  outcomeSource
                />
              )}
            >
              {completed()}
              <WorkboardErrorToast owner={props.toastOwner} error={props.pageError} />
            </Errored>
          </Loading>
        ) : undefined}
      </>
    </Dialog>
  );
}

function SessionsEditor(props: {
  draft: BoardDraft;
  canWrite: boolean;
  saving: boolean;
  onChange: () => void;
  revision?: number;
}) {
  const spec = () => {
    void props.revision;
    return props.draft.sessions!;
  };
  const scope = () => {
    void props.revision;
    return props.draft.scope!;
  };
  const disabled = () => {
    void props.revision;
    return props.saving || !props.canWrite;
  };
  return (
    <>
      <fieldset
        class="workboard-sessions-editor workboard-sessions-scope__options"
        disabled={disabled()}
      >
        <legend>{t("workboard.sessionsBoard.scope.legend")}</legend>
        <For each={SCOPE_OPTIONS} keyed={([option]) => option}>
          {(entry) => (
            <label class="workboard-sessions-scope__option">
              <input
                type="checkbox"
                checked={scopeIncludes(scope(), entry()[0])}
                onChange={(event) => {
                  scope()[entry()[0]] = event.currentTarget.checked;
                  props.onChange();
                }}
              />
              {t(`workboard.sessionsBoard.scope.${entry()[1]}`)}
            </label>
          )}
        </For>
      </fieldset>
      <fieldset class="workboard-sessions-editor" disabled={disabled()}>
        <legend>{t("workboard.sessionsBoard.columns")}</legend>
        <For each={[...spec().columns]} keyed={(column) => column.id}>
          {(column, index) => {
            const current = () => {
              void props.revision;
              return column();
            };
            const labelValue = liveInputValue(() => current().label);
            const descriptionValue = liveInputValue(() => current().description);
            const colorValue = liveInputValue(() => current().color ?? "");
            return (
              <div class="workboard-sessions-editor__column" data-column-id={current().id}>
                <label>
                  <span>{t("workboard.sessionsBoard.columnLabel")}</span>
                  <input
                    class="settings-input"
                    required
                    aria-label={t("workboard.sessionsBoard.columnLabel")}
                    ref={labelValue}
                    onInput={(event) => {
                      current().label = event.currentTarget.value;
                      props.onChange();
                    }}
                  />
                </label>
                <label>
                  <span>{t("workboard.boardColor")}</span>
                  <select
                    class="settings-input"
                    aria-label={t("workboard.boardColor")}
                    ref={colorValue}
                    onChange={(event) => {
                      current().color = event.currentTarget.value || undefined;
                      props.onChange();
                    }}
                  >
                    <option value="">{t("workboard.sessionsBoard.defaultColor")}</option>
                    <For
                      each={["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]}
                      keyed={(color) => color}
                    >
                      {(color) => (
                        <option value={color()}>
                          {t(`workboard.sessionsBoard.color.${color()}`)}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <label class="workboard-sessions-editor__description">
                  <span>{t("workboard.sessionsBoard.description")}</span>
                  <textarea
                    class="settings-input"
                    required
                    rows="2"
                    aria-label={t("workboard.sessionsBoard.description")}
                    ref={descriptionValue}
                    onInput={(event) => {
                      current().description = event.currentTarget.value;
                      props.onChange();
                    }}
                  />
                </label>
                <label>
                  <input
                    type="radio"
                    name="sessions-fallback"
                    checked={Boolean(current().fallback)}
                    onChange={() => {
                      for (const entry of spec().columns) {
                        entry.fallback = entry.id === current().id;
                      }
                      props.onChange();
                    }}
                  />
                  {t("workboard.sessionsBoard.fallback")}
                </label>
                <div class="workboard-sessions-editor__actions">
                  <For each={[-1, 1]} keyed={(offset) => offset}>
                    {(offset) => (
                      <button
                        class="btn"
                        type="button"
                        disabled={
                          disabled() ||
                          index() + offset() < 0 ||
                          index() + offset() >= spec().columns.length
                        }
                        onClick={() => {
                          spec().columns.splice(index(), 1);
                          spec().columns.splice(index() + offset(), 0, current());
                          props.onChange();
                        }}
                      >
                        {t(
                          offset() < 0
                            ? "workboard.sessionsBoard.moveUp"
                            : "workboard.sessionsBoard.moveDown",
                        )}
                      </button>
                    )}
                  </For>
                  <button
                    class="btn"
                    type="button"
                    disabled={disabled() || spec().columns.length <= 2}
                    onClick={() => {
                      spec().columns.splice(index(), 1);
                      props.onChange();
                    }}
                  >
                    {t("workboard.sessionsBoard.removeColumn")}
                  </button>
                </div>
              </div>
            );
          }}
        </For>
        <button
          class="btn"
          type="button"
          disabled={disabled() || spec().columns.length >= 12}
          onClick={() => {
            spec().columns.push({
              id: `column-${crypto.randomUUID().slice(0, 8)}`,
              label: t("workboard.sessionsBoard.newColumn"),
              description: "",
            });
            props.onChange();
          }}
        >
          {icons.plus}
          {t("workboard.sessionsBoard.addColumn")}
        </button>
        <p class="workboard-sessions-editor__help">{t("workboard.sessionsBoard.rulesHelp")}</p>
      </fieldset>
    </>
  );
}
