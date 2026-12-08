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
  Show,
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
import { workboardHost } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { listen } from "../../lib/listener.ts";
import type { WorkboardBoardMetadata, WorkboardBoardSummary } from "../../lib/workboard/types.ts";
import { boardAutomationLabel } from "./view-automation.tsx";
import {
  CardsColumnsEditor,
  columnsInput,
  columnsSummary,
  createColumnsDraft,
  type CardsColumnsDraft,
} from "./view-board-cards-columns.tsx";
import { ColumnEditor } from "./view-board-column-editor.tsx";
import type { BoardAutomationState } from "./view-helpers.tsx";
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
  unlinkAutomation?: boolean;
  sessions?: WorkboardSessionsBoardSpec;
  /** Editable copy of the whole saved scope; fields the editor does not show pass through. */
  scope?: SessionsBoardScope;
  /** Opens the board's filters, which otherwise start collapsed under Advanced. */
  openScope?: boolean;
  /** A Cards board's column presentation; unused for Sessions boards. */
  columns: CardsColumnsDraft;
};
const originals = new WeakMap<
  BoardDraft,
  Pick<BoardDraft, "name" | "icon" | "color" | "sessions"> & { columns: string }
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
  // The fallback selection treats an omitted flag and an explicit false alike.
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
    columns: createColumnsDraft(board.columns),
  };
  originals.set(draft, {
    ...fields,
    sessions: structuredClone(draft.sessions),
    columns: JSON.stringify(columnsInput(draft.columns)),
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
    columns: createColumnsDraft(),
  };
  originals.set(draft, { name: "", icon: "", color: "", columns: JSON.stringify(null) });
  return draft;
}

export function BoardModal(props: {
  revision?: number;
  draft: BoardDraft;
  automation?: BoardAutomationState;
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
  const phoneLayout = window.matchMedia(
    "(max-width: 640px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)",
  );
  const [phone, setPhone] = createSignal(phoneLayout.matches);
  onSettled(() => listen(phoneLayout, "change", () => setPhone(phoneLayout.matches)));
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
  const [detail, setDetail] = createSignal<
    "appearance" | "cardsColumns" | { columnId: string; invalid?: boolean }
  >();
  let origin: HTMLButtonElement | undefined;
  let backButton: HTMLButtonElement | undefined;
  let addButton: HTMLButtonElement | undefined;
  const columns = () => draft().sessions?.columns ?? [];
  const rows = () =>
    columns().map(({ id, label, description, color }) => ({ id, label, description, color }));
  const selected = () => {
    const view = detail();
    return view && typeof view !== "string"
      ? columns().find((c) => c.id === view.columnId)
      : undefined;
  };
  const openDetail = (
    view: NonNullable<ReturnType<typeof detail>>,
    trigger?: HTMLButtonElement,
  ) => {
    origin = trigger;
    setDetail(view);
    queueMicrotask(() => backButton?.focus());
  };
  const back = () => {
    setDetail(undefined);
    queueMicrotask(() => (origin?.isConnected ? origin : addButton)?.focus());
  };
  const showRequired = () => {
    const view = detail();
    return typeof view === "object" && Boolean(view.invalid);
  };
  const heading = () =>
    t(
      detail() === "appearance"
        ? "workboard.boardAppearance"
        : detail() === "cardsColumns"
          ? "workboard.boardColumns.title"
          : detail()
            ? "workboard.sessionsBoard.editColumn"
            : draft().create
              ? "workboard.newBoard"
              : "workboard.editBoard",
    );
  const fallbackValue = liveInputValue(() => columns().find((c) => c.fallback)?.id ?? "");
  const nameValue = liveInputValue(() => draft().name);
  const isCardsBoard = () => draft().kind === "cards";
  // A Cards board needs at least one shown column; everything else can go to Other statuses.
  const canSubmit = () =>
    Boolean(draft().name.trim()) &&
    (!isCardsBoard() || draft().columns.rows.some((row) => row.visible));
  const persist = async (initialDraft: BoardDraft, client: GatewayBrowserClient) => {
    busy = true;
    const isCurrent = () => !disposed && props.client === client;
    try {
      const sessions = initialDraft.sessions
        ? normalizeWorkboardSessionsBoardSpec(initialDraft.sessions)
        : undefined;
      const input: Record<string, unknown> = { id: initialDraft.id };
      if (initialDraft.unlinkAutomation) {
        input.automationJobId = null;
      }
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
      const changedColumns =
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
      // Only a changed presentation is sent, so saving other fields never writes columns.
      const cardsColumns = columnsInput(initialDraft.columns);
      if (initialDraft.kind === "cards" && JSON.stringify(cardsColumns) !== original?.columns) {
        input.columns = cardsColumns;
      }
      const { board } = await client.request<{ board: WorkboardBoardMetadata }>(
        "workboard.boards.upsert",
        input,
      );
      if (!isCurrent()) {
        return;
      }
      if (changedColumns || hasScopeChanges) {
        if (!props.canWrite) {
          throw new Error(t("workboard.sessionsBoard.writeUnavailable"));
        }
        await client.request("workboard.sessionsBoard.update", {
          boardId: initialDraft.id,
          patch: {
            ...(changedColumns ? { columns: changedColumns } : {}),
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
    if (!props.client || !props.canWrite || busy || !canSubmit()) {
      return;
    }
    const invalid = columns().find((c) => !c.label.trim() || !c.description.trim());
    if (invalid) {
      openDetail({ columnId: invalid.id, invalid: true }, addButton);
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
        label: heading(),
        className: phone() ? "workboard-board-modal oc-mobile-panel" : "workboard-board-modal",
        returnFocusTarget: initialReturnFocusTarget,
        style: `--openclaw-modal-width: ${draft().sessions ? "640px" : detail() === "cardsColumns" ? "520px" : "420px"}; --openclaw-modal-backdrop-filter: blur(1px);`,
        onCancel: () => {
          if (busy) {
            return false;
          }
          if (detail()) {
            back();
            return false;
          }
          props.onCancel();
          return true;
        },
      }}
    >
      <>
        <form
          class="workboard-draft workboard-board-draft oc-dialog"
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            if (detail()) {
              back();
            } else {
              void save();
            }
          }}
        >
          <div class={phone() ? "oc-mobile-panel__header" : "workboard-modal__header"}>
            {(detail() || phone()) && (
              <button
                type="button"
                ref={(el) => {
                  backButton = el;
                }}
                class={
                  phone() ? "oc-mobile-panel__circle" : "btn btn--icon workboard-board-draft__back"
                }
                aria-label={t(detail() ? "common.back" : "common.close")}
                disabled={saving()}
                onClick={() => (detail() ? back() : props.onCancel())}
              >
                {detail() ? (
                  <span class="workboard-board-draft__back-glyph" aria-hidden="true">
                    {icons.chevronRight}
                  </span>
                ) : (
                  icons.x
                )}
              </button>
            )}
            <h2 class={phone() ? "oc-mobile-panel__title" : undefined}>{heading()}</h2>
            {(phone() ? Boolean(detail()) : !detail()) && (
              <button
                class={phone() ? "oc-mobile-panel__circle" : "btn btn--icon workboard-modal__close"}
                type="button"
                aria-label={t("common.close")}
                disabled={saving()}
                onClick={() => props.onCancel()}
              >
                {icons.x}
              </button>
            )}
          </div>
          <div class="oc-dialog__body workboard-board-draft__body" hidden={Boolean(detail())}>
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
                        kind() === "cards"
                          ? "workboard.cardsBoard"
                          : "workboard.sessionsBoard.kind",
                      )}
                    </label>
                  )}
                </For>
              </fieldset>
            ) : undefined}
            <label class="workboard-board-draft__name">
              <span>{t("workboard.boardName")}</span>
              <input
                class="settings-input"
                autofocus={draft().create}
                required
                ref={nameValue}
                disabled={saving() || !props.canWrite}
                onInput={(event) => {
                  draft().name = event.currentTarget.value;
                  props.onChange();
                }}
              />
            </label>
            <div class={phone() ? "oc-mobile-panel__group" : "settings-group"}>
              <button
                type="button"
                class={phone() ? "oc-mobile-panel__row" : "settings-row settings-row--nav"}
                onClick={(e) => openDetail("appearance", e.currentTarget)}
              >
                <span class="workboard-board-draft__row-icon" aria-hidden="true">
                  {draft().icon || draft().color ? (
                    <WorkboardBoardGlyph board={draft()} />
                  ) : (
                    icons.kanban
                  )}
                </span>
                <span class="settings-row__title">{t("workboard.boardAppearance")}</span>
                <span class="settings-row__chevron">{icons.chevronRight}</span>
              </button>
              {isCardsBoard() && (
                <button
                  type="button"
                  class={phone() ? "oc-mobile-panel__row" : "settings-row settings-row--nav"}
                  data-board-columns
                  onClick={(e) => openDetail("cardsColumns", e.currentTarget)}
                >
                  <span class="workboard-board-draft__row-icon" aria-hidden="true">
                    {icons.list}
                  </span>
                  <span class="settings-row__text">
                    <span class="settings-row__title">{t("workboard.boardColumns.title")}</span>
                    <span class="settings-row__desc">{columnsSummary(draft().columns)}</span>
                  </span>
                  <span class="settings-row__chevron">{icons.chevronRight}</span>
                </button>
              )}
              <Show when={props.automation}>
                {(automation) => (
                  <div class={phone() ? "oc-mobile-panel__row" : "settings-row"}>
                    <span class="workboard-board-draft__row-icon" aria-hidden="true">
                      {icons.clock}
                    </span>
                    <span class="settings-row__text">
                      <span class="settings-row__title">{t("workboard.boardAutomation")}</span>
                      <span class="settings-row__desc">
                        {draft().unlinkAutomation
                          ? t("workboard.noLinkedAutomation")
                          : boardAutomationLabel(automation())}
                      </span>
                    </span>
                    <button
                      type="button"
                      class="btn"
                      disabled={saving() || !props.canWrite}
                      onClick={() => {
                        draft().unlinkAutomation = !draft().unlinkAutomation;
                        props.onChange();
                      }}
                    >
                      {t(draft().unlinkAutomation ? "common.undo" : "workboard.unlinkAutomation")}
                    </button>
                  </div>
                )}
              </Show>
            </div>
            {draft().sessions && (
              <section
                aria-label={t("workboard.sessionsBoard.columns")}
                class="workboard-board-draft__section"
              >
                <h3>{t("workboard.sessionsBoard.columns")}</h3>
                <div class={phone() ? "oc-mobile-panel__group" : "settings-group"}>
                  <For each={rows()} keyed={(c) => c.id}>
                    {(column) => (
                      <button
                        data-column-id={column().id}
                        type="button"
                        class={phone() ? "oc-mobile-panel__row" : "settings-row settings-row--nav"}
                        onClick={(e) => openDetail({ columnId: column().id }, e.currentTarget)}
                      >
                        <span class="workboard-board-draft__row-icon" aria-hidden="true">
                          <span
                            class="workboard-board-draft__swatch"
                            style={{
                              "background-color":
                                workboardHost().components.resolveAppearanceColor(column().color) ||
                                "var(--muted)",
                            }}
                          />
                        </span>
                        <span class="settings-row__text">
                          <span class="settings-row__title">
                            {column().label || t("workboard.sessionsBoard.newColumn")}
                          </span>
                          <span class="settings-row__desc">{column().description}</span>
                        </span>
                        <span class="settings-row__chevron">{icons.chevronRight}</span>
                      </button>
                    )}
                  </For>
                  <button
                    type="button"
                    class={
                      phone()
                        ? "oc-mobile-panel__row"
                        : "settings-row settings-row--nav workboard-board-draft__add"
                    }
                    ref={(el) => {
                      addButton = el;
                    }}
                    disabled={saving() || !props.canWrite || columns().length >= 12}
                    onClick={(e) => {
                      const id = `column-${crypto.randomUUID().slice(0, 8)}`;
                      columns().push({
                        id,
                        label: t("workboard.sessionsBoard.newColumn"),
                        description: "",
                      });
                      props.onChange();
                      openDetail({ columnId: id }, e.currentTarget);
                    }}
                  >
                    <span class="workboard-board-draft__row-icon" aria-hidden="true">
                      {icons.plus}
                    </span>
                    <span class="settings-row__title">
                      {t("workboard.sessionsBoard.addColumn")}
                    </span>
                  </button>
                </div>
                <label class="workboard-field">
                  <span>{t("workboard.sessionsBoard.unmatched")}</span>
                  <select
                    class="settings-input"
                    disabled={saving() || !props.canWrite}
                    ref={fallbackValue}
                    onChange={(e) => {
                      for (const c of columns()) {
                        c.fallback = c.id === e.currentTarget.value;
                      }
                      props.onChange();
                    }}
                  >
                    <For each={rows()} keyed={(c) => c.id}>
                      {(column) => (
                        <option value={column().id}>
                          {column().label || t("workboard.sessionsBoard.newColumn")}
                        </option>
                      )}
                    </For>
                  </select>
                  <small>{t("workboard.sessionsBoard.unmatchedHint")}</small>
                </label>
                <p class="workboard-sessions-editor__help">
                  {t("workboard.sessionsBoard.rulesHelp")}
                </p>
              </section>
            )}
            {draft().sessions && draft().scope ? (
              <fieldset
                class="workboard-sessions-editor workboard-sessions-scope__options"
                disabled={saving() || !props.canWrite}
              >
                <legend>{t("workboard.sessionsBoard.scope.legend")}</legend>
                <For each={SCOPE_OPTIONS} keyed={([option]) => option}>
                  {(entry) => (
                    <label class="workboard-sessions-scope__option">
                      <input
                        type="checkbox"
                        checked={scopeIncludes(draft().scope, entry()[0])}
                        onChange={(event) => {
                          draft().scope![entry()[0]] = event.currentTarget.checked;
                          props.onChange();
                        }}
                      />
                      {t(`workboard.sessionsBoard.scope.${entry()[1]}`)}
                    </label>
                  )}
                </For>
              </fieldset>
            ) : undefined}
            {draft().kind === "sessions" && draft().scope ? (
              <SessionsScopeEditor
                scope={draft().scope!}
                revision={props.revision}
                open={draft().openScope}
                disabled={saving() || !props.canWrite}
                client={props.client}
                sessions={props.sessions}
                onChange={props.onChange}
              />
            ) : undefined}
          </div>
          <div class="oc-dialog__body workboard-board-draft__body" hidden={!detail()}>
            <section
              class="workboard-board-draft__appearance"
              hidden={detail() !== "appearance"}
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
            {isCardsBoard() && (
              <CardsColumnsEditor
                columns={draft().columns}
                hidden={detail() !== "cardsColumns"}
                disabled={saving() || !props.canWrite}
                revision={props.revision}
                onChange={props.onChange}
                onReset={() => {
                  draft().columns = createColumnsDraft();
                  props.onChange();
                }}
              />
            )}
            <Show when={selected()} keyed>
              {(column) => (
                <ColumnEditor
                  column={column}
                  showRequired={showRequired()}
                  columns={columns()}
                  revision={props.revision}
                  disabled={saving() || !props.canWrite}
                  onChange={props.onChange}
                  onRemove={() => {
                    columns().splice(columns().indexOf(column), 1);
                    props.onChange();
                    back();
                  }}
                />
              )}
            </Show>
          </div>
          <div class="workboard-board-draft__footer">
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
            <openclaw-modal-actions
              class={phone() ? "oc-mobile-panel__capsule" : "workboard-modal__actions"}
              hidden={Boolean(detail())}
            >
              <button
                class={phone() ? "oc-mobile-panel__action oc-mobile-panel__text-action" : "btn"}
                type="button"
                disabled={saving()}
                onClick={() => props.onCancel()}
              >
                {t("common.cancel")}
              </button>
              {phone() && <span class="oc-mobile-panel__divider" aria-hidden="true" />}
              <button
                class={
                  phone()
                    ? "oc-mobile-panel__action oc-mobile-panel__text-action oc-mobile-panel__save"
                    : "btn primary"
                }
                type="submit"
                disabled={saving() || !props.client || !props.canWrite || !canSubmit()}
              >
                {t(draft().create ? "common.create" : "common.save")}
              </button>
            </openclaw-modal-actions>
          </div>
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
