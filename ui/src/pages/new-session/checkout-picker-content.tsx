import {
  createMemo,
  createSignal,
  createUniqueId,
  Errored,
  For,
  Loading,
  onSettled,
  type Element,
} from "solid-js";
import "../../components/tooltip.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Popover } from "../../components/solid/popover.tsx";
import { isComposingKeyboardEvent } from "../../lib/ime.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { HoverMarquee } from "../../lib/solid/hover-marquee.tsx";
import { SessionMenuItem } from "./cloud-target-view.tsx";
import { isWorktreeNameValid } from "./create-params.ts";
import type { DraftRepositoryRead } from "./draft-repository-state.ts";
import { repositoryIssueText } from "./submit-gates.ts";
import type { NewSessionPlaceControlsOptions } from "./target-controls.ts";

function RepositoryRead(props: {
  read: DraftRepositoryRead<unknown> | undefined;
  children: () => Element;
}) {
  const receipt = createMemo(() => props.read);
  const settled = createMemo(() => receipt()?.completed.then(() => true) ?? true);
  return (
    <Errored fallback={() => props.children()}>
      <Loading on={receipt()} fallback={props.children()}>
        {settled() ? props.children() : undefined}
      </Loading>
    </Errored>
  );
}

function WorktreeFields(props: {
  params: NewSessionPlaceControlsOptions;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [suggestionsOpen, setSuggestionsOpen] = createSignal(false);
  let baseRef!: HTMLInputElement;
  let nameInput!: HTMLInputElement;
  const suggestionRefs = new Map<string, HTMLButtonElement>();
  let activeSuggestion: HTMLButtonElement | undefined;
  const clearActiveSuggestion = () => {
    baseRef.removeAttribute("aria-activedescendant");
    activeSuggestion?.setAttribute("aria-selected", "false");
    activeSuggestion = undefined;
  };
  const closeSuggestions = () => {
    setSuggestionsOpen(false);
    clearActiveSuggestion();
  };
  const handleBranchKeydown = (event: KeyboardEvent) => {
    const rows = suggestions().flatMap((branch) => suggestionRefs.get(branch.name) ?? []);
    if (event.currentTarget !== baseRef || rows.length === 0) {
      return false;
    }
    const activeIndex = activeSuggestion ? rows.indexOf(activeSuggestion) : -1;
    if (event.key === "Enter" && activeIndex >= 0) {
      activeSuggestion!.click();
      return true;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return false;
    }
    const direction = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      activeIndex < 0
        ? direction === 1
          ? 0
          : rows.length - 1
        : (activeIndex + direction + rows.length) % rows.length;
    clearActiveSuggestion();
    activeSuggestion = rows[nextIndex]!;
    activeSuggestion.setAttribute("aria-selected", "true");
    activeSuggestion.scrollIntoView({ block: "nearest" });
    baseRef.setAttribute("aria-activedescendant", activeSuggestion.id);
    setSuggestionsOpen(true);
    return true;
  };
  const handleFieldKeydown = (event: KeyboardEvent) => {
    if (isComposingKeyboardEvent(event)) {
      return;
    }
    if (handleBranchKeydown(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    if (
      event.key !== "Enter" ||
      (!props.params.place.remoteRepository && !isWorktreeNameValid(nameInput.value))
    ) {
      return;
    }
    event.preventDefault();
    props.onConfirm();
  };
  const branches = () =>
    props.params.place.repository.kind === "git" ? props.params.place.repository : null;
  const hasBranches = () => Boolean(branches()?.branches.length);
  const suggestions = createMemo(() => {
    const all = branches()?.branches ?? [];
    const query = props.params.place.baseRef.trim().toLowerCase();
    const limit = 8;
    if (!query) {
      return all.slice(0, limit);
    }
    const leading: typeof all = [];
    const rest: typeof all = [];
    for (const branch of all) {
      const name = branch.name.toLowerCase();
      if (name.startsWith(query) || name.includes(`/${query}`)) {
        leading.push(branch);
        if (leading.length === limit) {
          return leading;
        }
      } else if (rest.length < limit && name.includes(query)) {
        rest.push(branch);
      }
    }
    return leading.concat(rest.slice(0, limit - leading.length));
  });
  const suggestionsVisible = () => suggestionsOpen() && suggestions().length > 0;
  const branchName = () => props.params.place.worktreeName.trim();
  const branchNote = () =>
    branchName()
      ? t("newSession.worktreeBranchNote", { branch: `openclaw/${branchName()}` })
      : undefined;
  const nameDisabled = () => props.params.submitting || props.params.pendingPlacement;
  const nameInvalid = () =>
    !nameDisabled() && !isWorktreeNameValid(props.params.place.worktreeName);
  const nameInputId = createUniqueId();
  const nameErrorId = createUniqueId();
  const branchNoteId = createUniqueId();
  const baseRefInput = (
    <input
      id="new-session-worktree-base-ref"
      type="text"
      role={hasBranches() ? "combobox" : undefined}
      aria-label={t("newSession.worktreeBaseRef")}
      aria-autocomplete={hasBranches() ? "list" : undefined}
      aria-controls={hasBranches() ? "new-session-worktree-branch-suggestions" : undefined}
      aria-expanded={hasBranches() ? (suggestionsVisible() ? "true" : "false") : undefined}
      disabled={props.params.submitting || props.params.pendingPlacement}
      placeholder={
        props.params.place.repository.kind === "checking"
          ? t("common.loading")
          : (branches()?.defaultBranch ?? t("newSession.worktreeBaseRef"))
      }
      value={props.params.place.baseRef}
      onFocus={() => setSuggestionsOpen(true)}
      onInput={(event) => {
        clearActiveSuggestion();
        setSuggestionsOpen(true);
        props.params.place.setBaseRef(event.currentTarget.value);
      }}
      ref={(node) => {
        baseRef = node;
      }}
      onKeyDown={handleFieldKeydown}
    />
  );
  return (
    <div class="new-session-page__checkout-fields">
      <div class="new-session-page__menu-field">
        <span>{t("newSession.worktreeBaseRef")}</span>
        {hasBranches() ? (
          <div
            class="new-session-page__branch-field"
            onFocusOut={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                closeSuggestions();
              }
            }}
          >
            {baseRefInput}
            <Popover
              id="new-session-worktree-branch-popup"
              label={t("newSession.worktreeBaseRef")}
              class="new-session-page__branch-popup"
              anchor={baseRef}
              open={suggestionsVisible()}
              onOpenChange={setSuggestionsOpen}
            >
              <div
                id="new-session-worktree-branch-suggestions"
                class="new-session-page__branch-suggestions"
                role="listbox"
                aria-label={t("newSession.worktreeBaseRef")}
              >
                <For each={suggestions()} keyed={(branch) => branch.name}>
                  {(branch, index) => {
                    let button: HTMLButtonElement;
                    onSettled(() => () => {
                      suggestionRefs.delete(branch().name);
                      if (activeSuggestion === button) {
                        clearActiveSuggestion();
                      }
                    });
                    return (
                      <button
                        id={`new-session-worktree-branch-suggestion-${index()}`}
                        type="button"
                        role="option"
                        aria-selected="false"
                        class="session-menu__item"
                        data-worktree-suggestion={branch().name}
                        tabindex="-1"
                        onMouseDown={(event: MouseEvent) => event.preventDefault()}
                        ref={[
                          (node) => {
                            button = node;
                            suggestionRefs.set(branch().name, node);
                          },
                          nativeListener("click", () => {
                            props.params.place.setBaseRef(branch().name);
                            closeSuggestions();
                          }),
                        ]}
                      >
                        <HoverMarquee
                          content={branch().name}
                          class="session-menu__text"
                          options={{ host: () => button, delay: 250, speed: 80 }}
                        />
                      </button>
                    );
                  }}
                </For>
              </div>
            </Popover>
          </div>
        ) : (
          baseRefInput
        )}
      </div>
      <RepositoryRead read={props.params.place.repositoryState.repositoryRead}>
        {() =>
          branches()?.branchesUnavailable ? (
            <div class="new-session-page__menu-note" role="status">
              {t("newSession.worktreeBranchesUnavailable")}
            </div>
          ) : undefined
        }
      </RepositoryRead>
      {props.params.place.remoteRepository ? undefined : (
        <>
          <div class="new-session-page__menu-field">
            <label for={nameInputId}>{t("newSession.worktreeName")}</label>
            <openclaw-tooltip prop:content={branchNote() ?? ""} prop:describe={false}>
              <input
                id={nameInputId}
                type="text"
                data-worktree-name=""
                disabled={nameDisabled()}
                placeholder={t("newSession.worktreeNamePlaceholder")}
                aria-invalid={nameInvalid() ? "true" : undefined}
                aria-describedby={
                  nameInvalid()
                    ? `${nameErrorId} ${branchNoteId}`
                    : branchName()
                      ? branchNoteId
                      : undefined
                }
                value={props.params.place.worktreeName}
                onInput={(event) => props.params.place.setWorktreeName(event.currentTarget.value)}
                ref={[(node) => (nameInput = node), nativeListener("keydown", handleFieldKeydown)]}
              />
            </openclaw-tooltip>
          </div>
          <span id={branchNoteId} hidden>
            {branchNote()}
          </span>
          {nameInvalid() ? (
            <InlineAlert
              id={nameErrorId}
              class="new-session-page__worktree-name-error"
              tone="danger"
              compact
              role="none"
            >
              {t("newSession.worktreeNameInvalid")}
            </InlineAlert>
          ) : undefined}
        </>
      )}
    </div>
  );
}

export function CheckoutPickerContent(props: {
  params: NewSessionPlaceControlsOptions;
  folderLabel: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const worktreeAvailable = () => props.params.place.worktreeAvailable();
  const repositoryNotice = () =>
    props.params.place.repositoryState.refreshing
      ? t("common.refreshing")
      : repositoryIssueText(props.params.place.repository);
  const branches = () =>
    props.params.place.repository.kind === "git" ? props.params.place.repository : null;
  return (
    <div class="new-session-page__picker-root">
      {repositoryNotice() ? (
        <div class="new-session-page__menu-note" role="status">
          {repositoryNotice()}
        </div>
      ) : undefined}
      {props.params.place.remoteRepository ? undefined : (
        <RepositoryRead read={props.params.place.repositoryState.checkoutRead}>
          {() => (
            <>
              <SessionMenuItem
                item={{
                  value: "checkout",
                  label: t("newSession.checkoutCurrent"),
                  icon: <Icon name="folder" />,
                  sub: branches()?.headBranch,
                  checked: !props.params.place.worktree,
                  disabled:
                    props.params.place.remotePlacement ||
                    Boolean(props.params.place.currentCheckoutUnavailableReason),
                  title: props.params.place.remotePlacement
                    ? t("newSession.checkoutRemoteLocked")
                    : props.params.place.currentCheckoutUnavailableReason,
                  onSelect: () => props.params.place.selectWorktree(false),
                  keepOpen: true,
                }}
                submitting={props.params.submitting}
              />
              <SessionMenuItem
                item={{
                  value: "worktree",
                  label: t("newSession.checkoutWorktree"),
                  icon: <Icon name="gitBranch" />,
                  checked: props.params.place.worktree,
                  disabled: !worktreeAvailable(),
                  title: worktreeAvailable()
                    ? undefined
                    : (props.params.place.currentCheckoutUnavailableReason ??
                      repositoryIssueText(props.params.place.repository) ??
                      t("newSession.worktreeUnavailable")),
                  onSelect: () => props.params.place.selectWorktree(true),
                  keepOpen: true,
                }}
                submitting={props.params.submitting}
              />
            </>
          )}
        </RepositoryRead>
      )}
      {props.params.place.worktree || props.params.place.remoteRepository ? (
        <WorktreeFields
          params={props.params}
          onClose={() => props.onClose()}
          onConfirm={() => props.onConfirm()}
        />
      ) : undefined}
      {props.params.place.remotePlacement ? (
        <div class="new-session-page__menu-note">
          {t(
            props.params.place.remoteRepository
              ? "newSession.placementClonesRepository"
              : "newSession.placementSyncsFolder",
            { folder: props.folderLabel },
          )}
        </div>
      ) : undefined}
    </div>
  );
}
