import { createMemo, createProjection, createSignal, createStore, onSettled } from "solid-js";
import { findMenuShortcut, registerMenuShortcuts } from "../../../components/menu-shortcuts.ts";
import { findOverlayParent } from "../../../components/overlay-lifecycle.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import {
  chatModelSearchState,
  type createChatModelSearch,
  type ChatModelSearchCatalog,
  type ChatModelSearchRow,
  type ChatModelSearchView,
} from "./chat-model-picker-search.ts";

type SearchMatch = { row: ChatModelSearchRow; rank: number };

// An unavailable favorite or recommendation does not outrank a selectable match.
const preferenceRanks = { favorite: 0, recommended: 1, ordinary: 2, snapshot: 3 } as const;
const preferenceCount = Object.keys(preferenceRanks).length;
const normalizeSearch = (value: string) => value.toLocaleLowerCase().normalize("NFC");

function modelMatchRank(row: ChatModelSearchRow, query: string, terms: string[]): number | null {
  const reference = normalizeSearch(row.reference);
  // A provider-local ID can itself contain a slash, as with routed models.
  if (row.modelId !== undefined && reference === query && reference.includes("/")) {
    return 0;
  }
  const name = normalizeSearch(row.name);
  if (
    name === query ||
    (row.catalogName && normalizeSearch(row.catalogName) === query) ||
    reference === query ||
    (row.modelId && normalizeSearch(row.modelId) === query)
  ) {
    return 1;
  }
  if (name.startsWith(query)) {
    return 2;
  }
  if (name.includes(query)) {
    return 3;
  }
  const keywords = normalizeSearch(row.keywords ?? "");
  if (keywords.includes(query)) {
    return 4;
  }
  const providerLabel = normalizeSearch(row.providerLabel);
  if (providerLabel.startsWith(query)) {
    return 5;
  }
  if (providerLabel.includes(query)) {
    return 6;
  }
  if (reference.includes(query)) {
    return 7;
  }
  // Keep literal phrases ahead of matches spread across fields of the same row.
  if (terms.length > 1) {
    const text = [name, keywords, providerLabel, reference].join(" ");
    if (terms.every((term) => text.includes(term))) {
      return 8;
    }
  }
  return null;
}

/** The retained lazy panel owns ranking, disclosure, row focus, and shortcuts. */
export function createChatModelSearchView(
  search: ReturnType<typeof createChatModelSearch>,
  read: () => ChatModelSearchCatalog,
  reveal: (key: string) => void,
) {
  const query = search.query;
  const listId = search.listId;
  const scope = createMemo(() => ({ active: read().activeProvider, providers: read().providers }), {
    equals: (a, b) => a.active === b.active && a.providers.join("\0") === b.providers.join("\0"),
  });
  // Closing and selection reset provider defaults; catalog refreshes retain each surviving choice.
  const [disclosure, updateDisclosure] = createStore<{
    active: string | undefined;
    selected?: string;
    groups: Record<string, { more: boolean }>;
  }>(
    (draft) => {
      const current = scope();
      const selectionChanged = draft.active !== current.active;
      draft.active = current.active;
      if (selectionChanged || !current.providers.includes(draft.selected ?? "")) {
        draft.selected = current.active ?? current.providers[0];
      }
      for (const provider of Object.keys(draft.groups)) {
        if (!current.providers.includes(provider)) {
          delete draft.groups[provider];
        }
      }
      for (const provider of current.providers) {
        draft.groups[provider] ??= { more: false };
      }
    },
    { active: undefined, groups: {} },
  );
  const providerOpen = (provider: string) => disclosure.selected === provider;
  const matches = createMemo(
    () => {
      const term = normalizeSearch(query().trim());
      const terms = term.split(/\s+/u);
      const buckets: ChatModelSearchRow[][] = [];
      for (const row of read().rows) {
        const score = term
          ? modelMatchRank(row, term, terms)
          : (
                row.provider
                  ? providerOpen(row.provider) &&
                    (!row.more || disclosure.groups[row.provider]?.more)
                  : row.visible !== false
              )
            ? 0
            : null;
        if (score !== null) {
          // Stable buckets retain provider/catalog order within each tier, without
          // sorting the entire catalog on every keystroke.
          const bucket = term
            ? score * preferenceCount +
              preferenceRanks[row.disabled ? "ordinary" : (row.preference ?? "ordinary")]
            : 0;
          (buckets[bucket] ??= []).push(row);
        }
      }
      const ranked: SearchMatch[] = [];
      for (const bucket of buckets) {
        for (const row of bucket ?? []) {
          ranked.push({ row, rank: ranked.length });
        }
      }
      return ranked;
    },
    {
      equals: (a, b) =>
        a.length === b.length && a.every((match, index) => match.row === b[index]!.row),
    },
  );
  const selectable = createMemo(() => matches().filter(({ row }) => !row.disabled));
  // Browsing providers is neutral; typing or arrow navigation establishes a highlight.
  const [highlighted, highlight] = createSignal<string | undefined>((previous) => {
    const rows = selectable();
    return (
      rows.find(({ row }) => row.key === previous)?.row.key ??
      (query().trim() ? rows[0]?.row.key : undefined)
    );
  });
  // A highlight move changes only its old and new rows, including offscreen choices.
  const highlightedRows = createProjection<Record<string, true | undefined>>(() => {
    const key = highlighted();
    return key === undefined ? {} : { [key]: true };
  });
  const rowStates = createProjection<Record<string, ReturnType<ChatModelSearchView["row"]>>>(() => {
    const states: Record<string, ReturnType<ChatModelSearchView["row"]>> = {};
    const lists = new Map<string | undefined, string[]>();
    let selectableIndex = 0;
    for (const { row, rank } of matches()) {
      const shortcut = !row.disabled ? ++selectableIndex : undefined;
      states[row.key] = {
        hidden: false,
        rank,
        shortcut: row.hasShortcut && shortcut && shortcut <= 9 ? shortcut : undefined,
      };
      const list = lists.get(row.list) ?? [];
      list.push(row.key);
      lists.set(row.list, list);
    }
    for (const keys of lists.values()) {
      keys.forEach((key, index) => {
        states[key]!.position = index + 1;
        states[key]!.size = keys.length;
      });
    }
    return states;
  });
  const filtering = createMemo(() => Boolean(query().trim()));
  const view = {
    focusSearch(this: void) {
      const details = state.details;
      if (state.pendingSearchFocus === undefined || !details) {
        return;
      }
      if (
        !details.isConnected ||
        !details.open ||
        details.ownerDocument.activeElement !== state.pendingSearchFocus
      ) {
        state.pendingSearchFocus = undefined;
      } else if (state.input?.isConnected) {
        state.pendingSearchFocus = undefined;
        state.input.focus({ preventScroll: true });
      }
    },
    inputRef() {
      return elementRef<HTMLInputElement>((element) => {
        state.input = element;
        queueMicrotask(view.focusSearch);
        return () => {
          if (state.input === element) {
            state.input = undefined;
          }
        };
      });
    },
    closeAfterSelection(event: MouseEvent) {
      // Option buttons live inside the picker overlay; its summary lives outside it.
      if (event.currentTarget instanceof Element) {
        findOverlayParent(event.currentTarget)?.request(false);
      }
      if (event.detail === 0) {
        state.summary?.focus({ preventScroll: true });
      }
    },
    onPickerKeydown: handleModelPickerKeydown,
    focusOnRowMount(key: string) {
      state.focusRow = key;
    },
    rowRef(readKey: () => string) {
      let element: HTMLElement;
      onSettled(() => {
        // The keyed row keeps this identity for its mounted lifetime.
        const initialKey = readKey();
        state.rows.set(initialKey, element);
        if (state.focusRow === initialKey) {
          state.focusRow = undefined;
          if (state.details?.open) {
            element.focus({ preventScroll: true });
          }
        }
        return () => {
          if (state.rows.get(initialKey) === element) {
            state.rows.delete(initialKey);
          }
        };
      });
      return (node: HTMLElement) => (element = node);
    },
    matches,
    selectable,
    reveal,
    highlighted,
    isHighlighted: (key: string) => highlightedRows[key] === true,
    highlight,
    providerOpen,
    moreOpen: (provider: string) => disclosure.groups[provider]?.more ?? false,
    filtering,
    empty: () => Boolean(query().trim()) && matches().length === 0,
    controls: () => read().lists.map(listId).join(" "),
    row(key: string) {
      return rowStates[key] ?? { hidden: true, rank: undefined, shortcut: undefined };
    },
    toggleProvider(provider: string) {
      updateDisclosure((draft) => {
        draft.selected = provider;
      });
    },
    resetProvider() {
      const current = scope();
      updateDisclosure((draft) => {
        draft.selected = current.active ?? current.providers[0];
      });
    },
    expandMore(provider: string, event: MouseEvent) {
      event.stopPropagation();
      const state = chatModelSearchState(event.currentTarget);
      const hadFocus = event.currentTarget === state?.details?.ownerDocument.activeElement;
      updateDisclosure((draft) => {
        draft.groups[provider]!.more = true;
      });
      if (hadFocus && state) {
        onSettled(() => {
          const next = selectable().find(({ row }) => row.provider === provider && row.more);
          if (next) {
            // The ref completes keyboard focus when a virtual row mounts.
            state.focusRow = next.row.key;
            reveal(next.row.key);
            const element = state.rows.get(next.row.key);
            if (element) {
              state.focusRow = undefined;
              element.focus({ preventScroll: true });
            }
          } else {
            state.input?.focus({ preventScroll: true });
          }
        });
      }
    },
  };
  const state = search.bindView(view);
  onSettled(() =>
    state.details
      ? registerMenuShortcuts(state.details, () => {
          const items = selectable()
            .slice(0, 9)
            .flatMap(({ row }, index) => {
              const element = state.rows.get(row.key);
              return row.hasShortcut && element ? [{ element, key: String(index + 1) }] : [];
            });
          // The document-level typing handler must leave search activation to this picker.
          if (state.input) {
            items.push({ element: state.input, key: "/" });
          }
          return items;
        })
      : undefined,
  );
  return view;
}

export function updateModelSearch(input: HTMLInputElement): void {
  const state = chatModelSearchState(input);
  if (state) {
    state.setQuery(input.value);
    state.view?.highlight(undefined);
    onSettled(() => {
      const key = state.view?.highlighted();
      if (key) {
        state.view?.reveal(key);
      }
    });
  }
}

export function handleModelSearchKeydown(event: KeyboardEvent): void {
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    !["Enter", "ArrowDown", "ArrowUp"].includes(event.key)
  ) {
    return;
  }
  const state = chatModelSearchState(event.currentTarget);
  const view = state?.view;
  const rows = view?.selectable() ?? [];
  if (!state || !view || !rows.length) {
    return;
  }
  event.preventDefault();
  if (event.key === "Enter") {
    const key = view.highlighted();
    if (key) {
      state.rows.get(key)?.click();
    }
    return;
  }
  const highlighted = view.highlighted();
  const index = rows.findIndex(({ row }) =>
    highlighted === undefined ? row.selected : row.key === highlighted,
  );
  const offset = event.key === "ArrowDown" ? 1 : rows.length - 1;
  const next =
    rows[
      index < 0 ? (event.key === "ArrowDown" ? 0 : rows.length - 1) : (index + offset) % rows.length
    ];
  if (next) {
    view.highlight(next.row.key);
    view.reveal(next.row.key);
  }
}

function handleModelPickerKeydown(event: KeyboardEvent): void {
  const state = chatModelSearchState(event.currentTarget);
  const details = state?.details;
  if (
    !state ||
    event.defaultPrevented ||
    !details?.open ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.target instanceof HTMLInputElement ||
    event
      .composedPath()
      .some(
        (target) =>
          target instanceof HTMLElement &&
          target !== details &&
          target.matches('[role="menu"][popover], details[data-chat-native-picker]'),
      )
  ) {
    return;
  }
  const target = findMenuShortcut(details, event.key);
  if (!target) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (target instanceof HTMLInputElement) {
    target.focus({ preventScroll: true });
  } else {
    target.click();
  }
}
