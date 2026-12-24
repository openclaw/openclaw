import { createDeferred } from "@solidjs/signals";
import {
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  Show,
  type Accessor,
} from "solid-js";
import { registerCommandPaletteEnglish } from "../i18n/locales/en-command-palette.ts";
import { isMobileBrowserPlatform } from "../lib/browser-platform.ts";
import { MAX_HUMAN_MENTIONS } from "../lib/chat/human-mentions.ts";
import { preserveComposerActionTarget } from "../lib/composer-input.ts";
import { clearCompositionEnd, isComposingKeyboardEvent, recordCompositionEnd } from "../lib/ime.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../lib/keyboard-shortcut-contract.ts";
import { elementRef } from "../lib/reactive/element-ref.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import {
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../lib/sessions/route-navigation.ts";
import { resolveUiSessionRowAgentId } from "../lib/sessions/session-key.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import { paneDomId } from "../pages/chat/components/chat-composer-dom.ts";
import { HumanMentionMenuView } from "../pages/chat/components/chat-composer-mention-menu.tsx";
import { SelectedHumanMentions } from "../pages/chat/components/chat-composer-selected-mentions.tsx";
import {
  PaletteSessionModel,
  PaletteSessionAttachments,
  PaletteSessionControls,
  PaletteSessionAuxiliary,
} from "../pages/new-session/palette-session-draft-view.tsx";
import { PaletteSessionDraft } from "../pages/new-session/palette-session-draft.ts";
import { createSubmissionAction } from "../pages/new-session/submission-action.ts";
import "../styles/chat/composer-surface.css";
import "../styles/command-palette.css";
import {
  commandPaletteCategoryLabel,
  type CommandPaletteItem,
} from "./command-palette-catalog-search.ts";
import { COMMAND_PALETTE_DIALOG_STYLE } from "./command-palette-contract.ts";
import {
  COMMAND_PALETTE_INPUT_ID,
  CommandPaletteDock,
  CommandPaletteHint,
  CommandPaletteInput,
} from "./command-palette-input.tsx";
import { createPaletteResults, matchesFilter } from "./command-palette-matches.ts";
import { createModeGlide } from "./command-palette-mode-glide.ts";
import { keepPaletteReturnNative } from "./command-palette-mode.ts";
import { pageDestination, selectItem } from "./command-palette-navigation.ts";
import { CommandPaletteResult } from "./command-palette-result.tsx";
import type { CommandPaletteState } from "./command-palette-state.ts";
import { ImageLightboxItemView } from "./image-lightbox.tsx";
import type { ImageLightboxItem } from "./image-lightbox.types.ts";
import { Icon } from "./solid/icon.tsx";
import { Kbd, KeyboardShortcut, ShortcutHint } from "./solid/kbd.tsx";
import "./modal-dialog.tsx";
import "./tooltip.ts";
import { PanelEmptyState } from "./solid/panel-empty-state.tsx";

registerCommandPaletteEnglish();

type CommandPaletteProps = ReturnType<CommandPaletteState["readProps"]>;

type PaletteResults = ReturnType<typeof createPaletteResults>;

const paletteListboxId = "cmd-palette-listbox";

function handleKeydown(
  event: KeyboardEvent,
  readProps: () => CommandPaletteProps,
  readResults: PaletteResults,
  activeElement: () => HTMLElement | undefined,
) {
  let props = readProps();
  if (event.defaultPrevented) {
    return;
  }
  if (props.composing || isComposingKeyboardEvent(event)) {
    event.stopPropagation();
    return;
  }
  if (
    !(event.target instanceof HTMLTextAreaElement) ||
    event.target.id !== COMMAND_PALETTE_INPUT_ID
  ) {
    return;
  }
  if (keepPaletteReturnNative(event, props.mode)) {
    return;
  }
  if (event.key === "Enter" && event.repeat) {
    event.preventDefault();
    return;
  }
  if (
    !props.draft.messageLocked &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    props.mentionMenu.handleKeydown(event, props.mentionHost)
  ) {
    event.stopPropagation();
    return;
  }
  if (event.key === "Tab" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) {
      props.onModeChange(props.mode === "search" ? "compose" : "search");
    }
    return;
  }
  if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.modifiedEnter, event)) {
    event.preventDefault();
    event.stopPropagation();
    void props.draft.submit();
    return;
  }
  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    props.onToggle();
    return;
  }
  if (props.draft.submitting) {
    return;
  }
  if (event.key !== "Enter" && event.key !== "ArrowDown" && event.key !== "ArrowUp") {
    return;
  }
  if (event.key === "Enter" && props.searchDebouncing) {
    props.onFlushSearch();
    props = readProps();
  }
  const items = props.searchDebouncing ? [] : readResults(props).items;
  const activeIndex = selectedIndex(items, props.activeId);
  if (event.key === "Enter") {
    event.preventDefault();
    const item = items[activeIndex];
    if (item) {
      selectItem(item, props);
    }
    return;
  }
  if (items.length === 0 || props.query.includes("\n")) {
    return;
  }
  event.preventDefault();
  const direction = event.key === "ArrowDown" ? 1 : -1;
  props.onActiveIdChange(items[(activeIndex + direction + items.length) % items.length]!.id);
  requestAnimationFrame(() => activeElement()?.scrollIntoView({ block: "nearest" }));
}

function getOptionId(index: number): string {
  return `cmd-palette-option-${index}`;
}

function selectedIndex(items: CommandPaletteItem[], activeId: string | null) {
  return Math.max(
    0,
    items.findIndex((item) => item.id === activeId),
  );
}

function PaletteSearch(props: {
  readProps: () => CommandPaletteProps;
  readCurrentProps: () => CommandPaletteProps;
  results: ReturnType<PaletteResults>;
  activeItem: CommandPaletteItem | undefined;
  sessionRead: Accessor<void | undefined>;
  catalogRead: Accessor<void | undefined>;
  modelRead: Accessor<unknown>;
  optionElements: Map<string, HTMLElement>;
}) {
  const current = () => props.readProps();
  const findingRelated = () => current().sessionSearchStatus === "finding";
  const sessionSearchPending = () =>
    findingRelated() ? current().filter !== "messages" : isPending(props.sessionRead);
  const relatedNotice = () => {
    if (current().filter === "messages") {
      return null;
    }
    switch (current().sessionSearchStatus) {
      case "archive":
        return t("palette.searchFailed");
      case "model":
        return t("palette.relatedModelFailed");
      case "platform":
        return t("palette.relatedUnsupported");
      case "storage":
        return t("palette.relatedStorageFailed");
      case "busy":
        return t("palette.relatedBusy");
      case "documents":
        return t("palette.relatedHistoryFailed");
      case "related":
        return t("palette.relatedFailed");
      default:
        return null;
    }
  };
  const catalogSearchPending = () =>
    Boolean(current().searchQuery.trim()) &&
    current().mode !== "compose" &&
    current().catalogSearchPending;
  const readCatalog = () => {
    latest(props.catalogRead);
    latest(props.modelRead);
    return null;
  };
  const results = () => props.results;
  const showInventoryNotices = () =>
    current().filter === "all" && Boolean(current().searchQuery.trim());
  const skillSearchFailed = () => showInventoryNotices() && current().skillSearchFailed;
  const pluginSearchFailed = () => showInventoryNotices() && current().pluginSearchFailed;
  const notices = () =>
    [
      current().remoteSearchOffline ? t("palette.searchOffline") : null,
      skillSearchFailed() ? t("palette.skillSearchFailed") : null,
      pluginSearchFailed() ? t("palette.pluginSearchFailed") : null,
      relatedNotice(),
      current().sessionSearchStatus === "words"
        ? t("palette.searchFailed")
        : current().sessionSearchPartial
          ? t("palette.searchPartial")
          : current().sessionSearchTruncation === "more"
            ? t("palette.searchMore")
            : current().sessionSearchTruncation === "none-recent"
              ? t("palette.searchNoneRecent")
              : null,
    ].filter((notice): notice is string => Boolean(notice));
  const searchSettled = () =>
    Boolean(current().searchQuery.trim()) &&
    !sessionSearchPending() &&
    !catalogSearchPending() &&
    !isPending(props.modelRead) &&
    !current().remoteSearchOffline &&
    !current().modelSearchError &&
    !skillSearchFailed() &&
    !pluginSearchFailed() &&
    current().sessionSearchStatus !== "words" &&
    !relatedNotice() &&
    !current().sessionSearchPartial &&
    !current().sessionSearchIndexing;
  return (
    <>
      {(latest(props.sessionRead), null)}
      {}
      <Loading>{readCatalog()}</Loading>
      <Show when={current().searchQuery.trim() && current().onSelectSession}>
        <div class="cmd-palette__filters" role="group" aria-label={t("palette.filterLabel")}>
          <For each={["all", "sessions", "messages"] as const}>
            {(filter) => (
              <button
                type="button"
                class="cmd-palette__filter"
                aria-pressed={current().filter === filter ? "true" : "false"}
                onClick={() => props.readCurrentProps().onFilterChange(filter)}
              >
                {t(`palette.filters.${filter}`)}
                <span>
                  {results().matches.filter((item) => matchesFilter(item, filter)).length}
                </span>
              </button>
            )}
          </For>
          <Show when={findingRelated() && current().filter !== "messages"}>
            <span
              class="session-run-spinner"
              role="status"
              aria-label={t("palette.findingRelated")}
            />
          </Show>
        </div>
      </Show>
      <div
        id={paletteListboxId}
        class="cmd-palette__results"
        hidden={results().items.length === 0}
        role="listbox"
        aria-label={t("palette.searchPlaceholder")}
        aria-busy={
          current().searchDebouncing || sessionSearchPending() || catalogSearchPending()
            ? "true"
            : "false"
        }
      >
        <For each={results().grouped} keyed={(group) => group[0]}>
          {(group) => (
            <>
              <div class="cmd-palette__group-label">
                {commandPaletteCategoryLabel(group()[0])}
                <span class="cmd-palette__group-count">{group()[1].length}</span>
              </div>
              <For each={group()[1]} keyed={(item) => item.id}>
                {(item) => {
                  const optionRef = (key: string) =>
                    elementRef<HTMLElement>((element) => {
                      props.optionElements.set(key, element);
                      return () => props.optionElements.delete(key);
                    });
                  const index = () => results().items.indexOf(item());
                  const active = () => item() === props.activeItem;
                  const agentId = () =>
                    item().session
                      ? resolveUiSessionRowAgentId(item().session!, current().defaultAgentId)
                      : item().agentId;
                  const agent = () =>
                    agentId()
                      ? (current().agents.find((row) => row.id === agentId()) ?? { id: agentId()! })
                      : undefined;
                  const href = createMemo(() => {
                    const row = item().session;
                    const { basePath, defaultAgentId, mainKey } = current();
                    const page = pageDestination(item(), current());
                    if (page || !row) {
                      return page?.href;
                    }
                    return (
                      row.key.isWellFormed() &&
                      sessionNavigationTarget({
                        face: resolveSessionPreferredFace(row),
                        sessionKey: row.key,
                        fallbackAgentId: defaultAgentId,
                        row,
                        mainKey,
                        basePath,
                        exactKey: true,
                      }).href
                    );
                  });
                  const disabled = () => current().draft.submitting || current().searchDebouncing;
                  return (
                    <a
                      href={disabled() ? undefined : href() || undefined}
                      tabindex={href() ? -1 : undefined}
                      ref={[
                        optionRef(`${item().category}:${item().id}`),
                        nativeListener("pointermove", (event) => {
                          const snapshot = props.readCurrentProps();
                          if (event.pointerType !== "touch" && snapshot.activeId !== item().id) {
                            snapshot.onActiveIdChange(item().id);
                          }
                        }),
                      ]}
                      id={getOptionId(index())}
                      class={[
                        "cmd-palette__item",
                        {
                          "cmd-palette__item--session": Boolean(item().session),
                          "cmd-palette__item--active": active(),
                        },
                      ]}
                      role="option"
                      aria-selected={active() ? "true" : "false"}
                      aria-disabled={disabled() ? "true" : undefined}
                      onClick={(event: MouseEvent) => {
                        event.stopPropagation();
                        if (
                          event.defaultPrevented ||
                          event.button !== 0 ||
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey
                        ) {
                          return;
                        }
                        event.preventDefault();
                        selectItem(item(), props.readCurrentProps());
                      }}
                    >
                      <CommandPaletteResult
                        item={item()}
                        query={current().searchQuery}
                        agent={agent()}
                        identity={current().agentIdentity?.get(agentId())}
                        pluginIconUrls={current().pluginIconUrls}
                        onPluginIconError={current().onPluginIconError}
                        registerPluginIcon={current().registerPluginIcon}
                      />
                    </a>
                  );
                }}
              </For>
            </>
          )}
        </For>
      </div>
      <For each={[current().modelSearchError, ...notices()].filter(Boolean)}>
        {(notice) => (
          <div class="cmd-palette__source-error" role="status">
            {notice}
          </div>
        )}
      </For>
      <Show when={results().items.length === 0 && searchSettled()}>
        <div class="cmd-palette__no-results">
          <PanelEmptyState
            icon={<Icon name="search" />}
            heading={t("palette.noResults")}
            description={
              isMobileBrowserPlatform() ? "" : t("palette.noResultsStart", { shortcut: "Tab" })
            }
          />
        </div>
      </Show>
    </>
  );
}

export function CommandPaletteView(props: { readProps: () => CommandPaletteProps }) {
  let initialInput!: HTMLTextAreaElement;
  let stack!: HTMLDivElement;
  const [image, setImage] = createSignal<ImageLightboxItem | null>(null);
  const current = createMemo(() => props.readProps());
  const readCurrent = () => props.readProps();
  const drop = PaletteSessionDraft.createDropHandlers(() => readCurrent().draft);
  const error = createMemo(() => current().draft.error ?? current().draft.blockedSubmitNotice);
  const saving = createSubmissionAction(
    () => readCurrent().draft,
    current,
    error,
    (failure) => readCurrent().draft.setSubmissionError(failure),
  );
  const hideSearch = () => current().mode === "compose";
  const search = createParkedProjection(current, () => !hideSearch());
  const readResults = createPaletteResults();
  const results = createMemo(() => readResults(search()));
  const activeIndex = createMemo(() => selectedIndex(results().items, search().activeId));
  const activeItem = () => results().items[activeIndex()];
  const sessionRequest = createMemo(() => search().sessionSearchRead);
  const sessionRead = createMemo(() => sessionRequest()?.promise);
  const catalogRequest = createMemo(() => search().catalogSearchRead);
  const catalogRead = createDeferred(() => catalogRequest()?.promise);
  const modelRequest = createMemo(() => search().modelSearchRead);
  const modelRead = createDeferred(() => modelRequest()?.promise);
  const optionElements = new Map<string, HTMLElement>();
  const activeElement = () => {
    if (hideSearch()) {
      return undefined;
    }
    const item = activeItem();
    return item && optionElements.get(`${item.category}:${item.id}`);
  };
  const mentionListboxId = () => paneDomId(current().mentionHost.paneId, "mention-menu-listbox");
  const mentionAnnouncementId = () =>
    paneDomId(current().mentionHost.paneId, "mention-announcement");
  createModeGlide(
    () => current().mode,
    () => stack,
  );
  const reason = () =>
    current().draft.disabledReason ??
    (current().draft.hasPrompt ? undefined : t("palette.promptRequired"));
  return (
    <>
      <openclaw-modal-dialog
        prop:initialFocus={() => initialInput}
        native-browser-backdrop
        class="cmd-palette-overlay palette"
        label={t("palette.placeholder")}
        style={COMMAND_PALETTE_DIALOG_STYLE}
        onModal-cancel={(event: Event) => {
          const snapshot = readCurrent();
          if (snapshot.composing || snapshot.mentionMenu.open) {
            event.preventDefault();
            if (!snapshot.composing) {
              snapshot.mentionMenu.close();
            }
            return;
          }
          snapshot.onToggle();
        }}
      >
        {}
        <div ref={(element) => (stack = element)} class="cmd-palette-stack">
          <div
            id="cmd-palette-panel"
            role="tabpanel"
            aria-labelledby={`cmd-palette-tab-${current().mode}`}
            class={["cmd-palette agent-chat__input", { "cmd-palette--prompt": hideSearch() }]}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => handleKeydown(event, readCurrent, readResults, activeElement)}
            onKeyUp={clearCompositionEnd}
            onCompositionEnd={recordCompositionEnd}
            onFocusOut={clearCompositionEnd}
            onDragEnter={drop.onDragenter}
            onDragLeave={drop.onDragleave}
            onDragOver={drop.onDragover}
            onDrop={drop.onDrop}
          >
            <Show when={current().mode === "compose"}>
              <PaletteSessionAttachments
                draft={current().draft}
                revision={current()}
                onOpenImage={setImage}
              />
            </Show>
            <CommandPaletteInput
              mode={current().mode}
              onAutofocusRef={(element) => {
                initialInput = element;
              }}
              value={current().query}
              placeholder={t(
                current().mode === "compose"
                  ? current().draft.attachmentMode
                    ? "palette.attachmentPrompt"
                    : "palette.composePlaceholder"
                  : "palette.searchPlaceholder",
              )}
              onInputRef={current().onInputRef}
              onValueChange={current().onQueryChange}
              onBeforeInput={current().onBeforeInput}
              onSelectionChange={current().onSelectionChange}
              onCompositionStart={current().onCompositionStart}
              onCompositionEnd={current().onCompositionEnd}
              onPaste={(event) => readCurrent().draft.pasteImages(event)}
              busy={current().draft.submitting}
              readOnly={current().draft.messageLocked}
              controls={
                current().mentionMenu.open
                  ? mentionListboxId()
                  : hideSearch()
                    ? undefined
                    : paletteListboxId
              }
              activeDescendant={
                current().mentionMenu.open
                  ? current().draft.mentions.length < MAX_HUMAN_MENTIONS
                    ? (current().mentionMenu.activeId(current().mentionHost.paneId) ?? undefined)
                    : undefined
                  : !hideSearch() && !current().searchDebouncing && activeItem()
                    ? getOptionId(activeIndex())
                    : undefined
              }
              describedBy={
                current().mentionMenu.open
                  ? mentionAnnouncementId()
                  : hideSearch()
                    ? undefined
                    : "cmd-palette-keys"
              }
            />
            <Show when={current().mode === "compose" && current().draft.mentions.length > 0}>
              <div class="cmd-palette__mentions" inert={current().draft.messageLocked}>
                <SelectedHumanMentions
                  text={current().query}
                  mentions={current().draft.mentions}
                  onRemove={() => {
                    const snapshot = readCurrent();
                    snapshot.draft.setMessage(snapshot.query, []);
                    snapshot.onMentionChange();
                    snapshot.mentionHost.getTextarea()?.focus({ preventScroll: true });
                  }}
                  avatarUrls={current().mentionMenu.selectedAvatarUrls}
                />
              </div>
            </Show>
            <HumanMentionMenuView args={[current().mentionMenu, current().mentionHost]} />
            <span
              id={mentionAnnouncementId()}
              class="sr-only"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {current().mentionMenu.activeLabel()}
            </span>
            <div
              class="cmd-palette__search"
              inert={hideSearch()}
              aria-hidden={hideSearch() ? "true" : undefined}
            >
              <div class="cmd-palette__search-content">
                <Errored
                  fallback={() => (
                    <div class="cmd-palette__source-error" role="status">
                      {t("palette.searchFailed")}
                    </div>
                  )}
                >
                  <Loading>
                    <PaletteSearch
                      readProps={search}
                      readCurrentProps={readCurrent}
                      results={results()}
                      activeItem={activeItem()}
                      sessionRead={sessionRead}
                      catalogRead={catalogRead}
                      modelRead={modelRead}
                      optionElements={optionElements}
                    />
                  </Loading>
                </Errored>
              </div>
            </div>
            <Show when={current().mode === "compose"}>
              <div class="agent-chat__composer-footer" onMouseDown={preserveComposerActionTarget}>
                <div class="agent-chat__composer-lead">
                  <PaletteSessionControls draft={current().draft} revision={current()} />
                </div>
                <div class="agent-chat__composer-trail">
                  <div class="agent-chat__composer-controls">
                    <PaletteSessionModel draft={current().draft} revision={current()} />
                  </div>
                  <div class="agent-chat__composer-actions">
                    <openclaw-tooltip
                      prop:content={
                        reason() ??
                        (isMobileBrowserPlatform()
                          ? t("palette.startSessionBackground")
                          : undefined)
                      }
                      placement="bottom-end"
                    >
                      <Show when={!reason() && !isMobileBrowserPlatform()}>
                        <span slot="content">
                          <ShortcutHint
                            label={t("palette.startSessionBackground")}
                            combo={KEYBOARD_SHORTCUT_COMBOS.modifiedEnter}
                          />
                        </span>
                      </Show>
                      <button
                        type="button"
                        class={[
                          "chat-send-btn new-session-page__start-submit cmd-palette__create",
                          { "new-session-page__start-submit--busy": current().draft.submitting },
                        ]}
                        aria-label={t("palette.startSessionBackground")}
                        aria-busy={saving() || current().draft.submitting ? "true" : "false"}
                        disabled={current().composing || !current().draft.canSubmit}
                        onClick={() => {
                          const snapshot = readCurrent();
                          if (!snapshot.composing) {
                            void snapshot.draft.submit();
                          }
                        }}
                      >
                        {}
                        <Show when={current().draft.submitting} fallback={<Icon name="arrowUp" />}>
                          <Icon name="loader" />
                        </Show>
                      </button>
                    </openclaw-tooltip>
                  </div>
                </div>
              </div>
            </Show>
          </div>
          <Show when={error()}>
            <div class="cmd-palette__creation-error" role="alert">
              <Icon
                class="cmd-palette__creation-error-icon"
                name={current().draft.error ? "circleAlert" : "info"}
              />
              <span>{error()}</span>
            </div>
          </Show>
          <CommandPaletteDock
            mode={current().mode}
            onChange={current().onModeChange}
            disabled={current().composing || current().draft.submitting}
          >
            <Show
              when={hideSearch()}
              fallback={
                <Show when={results().items.length > 0 && !current().query.includes("\n")}>
                  <CommandPaletteHint
                    shortcut={<Kbd keys={["↑", "↓"]} />}
                    label={t("palette.footer.navigate")}
                  />
                  <CommandPaletteHint
                    shortcut={<Kbd keys="↵" />}
                    label={t("palette.footer.select")}
                  />
                </Show>
              }
            >
              <Show when={!isMobileBrowserPlatform()}>
                <CommandPaletteHint
                  shortcut={<KeyboardShortcut combo={KEYBOARD_SHORTCUT_COMBOS.modifiedEnter} />}
                  label={t("palette.footer.send")}
                />
              </Show>
            </Show>
          </CommandPaletteDock>
        </div>
      </openclaw-modal-dialog>
      <PaletteSessionAuxiliary draft={current().draft} revision={current()} />
      <ImageLightboxItemView item={image()} onClose={() => setImage(null)} />
    </>
  );
}
