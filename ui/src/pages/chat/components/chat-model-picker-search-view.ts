import {
  createMemo,
  createProjection,
  createSignal,
  createStore,
  createUniqueId,
  onSettled,
} from "solid-js";
import { findMenuShortcut, registerMenuShortcuts } from "../../../components/menu-shortcuts.ts";
import { findOverlayParent } from "../../../components/overlay-lifecycle.ts";
import {
  focusModelSearch,
  type createChatModelSearch,
  type ChatModelSearchCatalog,
  type ChatModelSearchRow,
  type ChatModelSearchView,
} from "./chat-model-picker-search.ts";

const acpProviderTabs = new Map([
  ["acp-copilot", "github-copilot"],
  ["acp-opencode", "opencode"],
  ["acp-qwen", "qwen"],
  ["acp-vibe", "mistral"],
]);

export const modelProviderTab = (provider: string) => acpProviderTabs.get(provider) ?? provider;

type SearchMatch = { row: ChatModelSearchRow; rank: number };

const preferenceRanks = { favorite: 0, recommended: 1, ordinary: 2, snapshot: 3 } as const;
const preferenceCount = Object.keys(preferenceRanks).length;
const normalizeSearch = (value: string) => value.toLocaleLowerCase().normalize("NFC");
const normalizeId = (value: string) => value.toLowerCase().normalize("NFC");

function modelMatchRank(
  row: ChatModelSearchRow,
  query: string,
  terms: string[],
  asciiQuery: string | undefined,
): number | null {
  const reference = normalizeSearch(row.reference);
  const qualified = row.modelId !== undefined && reference.includes("/");
  if (qualified && reference === query) {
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
  const referenceId = normalizeId(row.reference);
  if (qualified && referenceId === asciiQuery) {
    return 2;
  }
  if (referenceId === asciiQuery || (row.modelId && normalizeId(row.modelId) === asciiQuery)) {
    return 3;
  }
  if (name.startsWith(query)) {
    return 4;
  }
  if (name.includes(query)) {
    return 5;
  }
  const keywords = normalizeSearch(row.keywords ?? "");
  if (keywords.includes(query)) {
    return 6;
  }
  const providerLabel = normalizeSearch(row.providerLabel);
  if (providerLabel.startsWith(query)) {
    return 7;
  }
  if (providerLabel.includes(query)) {
    return 8;
  }
  if (reference.includes(query)) {
    return 9;
  }
  if (asciiQuery && referenceId.includes(asciiQuery)) {
    return 10;
  }
  if (terms.length > 1) {
    const text = [name, keywords, providerLabel, reference].join(" ");
    if (terms.every((term) => text.includes(term))) {
      return 11;
    }
    const asciiTerms = asciiQuery?.split(/\s+/u);
    if (
      asciiTerms?.every(
        (term, index) => referenceId.includes(term) || text.includes(terms[index] ?? term),
      )
    ) {
      return 12;
    }
  }
  return null;
}

export function createChatModelSearchView(
  search: ReturnType<typeof createChatModelSearch>,
  read: () => ChatModelSearchCatalog,
  reveal: (key: string) => void,
  status?: ChatModelSearchView["status"],
) {
  const query = search.query;
  const prefix = `chat-model-picker-${createUniqueId()}`;
  const optionId = (key: string) => `${prefix}-option-${encodeURIComponent(key)}`;
  const listId = (key: string) => `${prefix}-list-${encodeURIComponent(key)}`;
  const scope = createMemo(() => ({ active: read().activeProvider, providers: read().providers }), {
    equals: (a, b) => a.active === b.active && a.providers.join("\0") === b.providers.join("\0"),
  });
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
  const providerOpen = (provider: string) =>
    disclosure.selected !== undefined &&
    modelProviderTab(disclosure.selected) === modelProviderTab(provider);
  const matches = createMemo(
    () => {
      const rawTerm = query().trim();
      const term = normalizeSearch(rawTerm);
      const terms = term.split(/\s+/u);
      const canonicalTerm = rawTerm.normalize("NFC");
      const asciiTerm = /^\p{ASCII}+$/u.test(canonicalTerm)
        ? canonicalTerm.toLowerCase()
        : undefined;
      const buckets: ChatModelSearchRow[][] = [];
      for (const row of read().rows) {
        const score = term
          ? modelMatchRank(row, term, terms, asciiTerm)
          : (
                row.provider
                  ? providerOpen(row.provider) &&
                    (!row.more || disclosure.groups[row.provider]?.more)
                  : row.visible !== false
              )
            ? 0
            : null;
        if (score !== null) {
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
  const [highlighted, highlight] = createSignal<string | undefined>((previous) => {
    const rows = selectable();
    return (
      rows.find(({ row }) => row.key === previous)?.row.key ??
      (query().trim() ? rows[0]?.row.key : undefined)
    );
  });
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
  const elements = new Map<string, HTMLElement>();
  let focusRow: string | undefined;
  let selectRow: string | undefined;
  const view = {
    open: search.open,
    listId,
    optionId,
    activeDescendant() {
      const key = highlighted();
      return key ? optionId(key) : undefined;
    },
    resetHighlight() {
      selectRow = undefined;
      highlight(undefined);
      onSettled(() => {
        const key = highlighted();
        if (key) {
          reveal(key);
        }
      });
    },
    navigate(keys: readonly string[]): void {
      const rows = selectable();
      let active = highlighted();
      for (const key of keys) {
        if (key === "Enter") {
          if (active) {
            const option = elements.get(active);
            if (option) {
              option.click();
            } else {
              selectRow = active;
            }
          }
          return;
        }
        const index = rows.findIndex(({ row }) =>
          active === undefined ? row.selected : row.key === active,
        );
        const down = key === "ArrowDown";
        const offset = down ? 1 : rows.length - 1;
        const next =
          rows[index < 0 ? (down ? 0 : rows.length - 1) : (index + offset) % rows.length];
        if (next) {
          active = next.row.key;
          highlight(active);
          reveal(active);
        }
      }
    },
    status,
    closeAfterSelection(event: MouseEvent) {
      if (event.currentTarget instanceof Element) {
        findOverlayParent(event.currentTarget)?.request(false);
      }
      if (event.detail === 0) {
        state.summary?.focus({ preventScroll: true });
      }
    },
    onPickerKeydown: handleModelPickerKeydown,
    focusOnRowMount(key: string) {
      focusRow = key;
    },
    rowRef(readKey: () => string) {
      let element: HTMLElement;
      onSettled(() => {
        const initialKey = readKey();
        elements.set(initialKey, element);
        if (selectRow === initialKey) {
          selectRow = undefined;
          if (state.input === element.ownerDocument.activeElement && state.details?.open) {
            element.click();
          }
        }
        if (focusRow === initialKey) {
          focusRow = undefined;
          if (state.details?.open) {
            element.focus({ preventScroll: true });
          }
        }
        return () => {
          if (elements.get(initialKey) === element) {
            elements.delete(initialKey);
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
    reset(closed: boolean) {
      focusRow = undefined;
      selectRow = undefined;
      highlight(undefined);
      if (!closed) {
        return;
      }
      const current = scope();
      updateDisclosure((draft) => {
        draft.selected = current.active ?? current.providers[0];
      });
    },
    expandMore(provider: string, event: MouseEvent) {
      event.stopPropagation();
      const hadFocus = event.currentTarget === state.details?.ownerDocument.activeElement;
      updateDisclosure((draft) => {
        draft.groups[provider]!.more = true;
      });
      if (hadFocus) {
        onSettled(() => {
          const next = selectable().find(({ row }) => row.provider === provider && row.more);
          if (next) {
            focusRow = next.row.key;
            reveal(next.row.key);
            const element = elements.get(next.row.key);
            if (element) {
              focusRow = undefined;
              element.focus({ preventScroll: true });
            }
          } else {
            focusModelSearch(state.input);
          }
        });
      }
    },
  };
  const state = search.bindView(view);
  onSettled(() => {
    const keys = state.pendingKeys;
    state.pendingKeys = undefined;
    if (keys && state.input === document.activeElement) {
      view.navigate(keys);
    }
  });
  onSettled(() =>
    state.details
      ? registerMenuShortcuts(state.details, () => {
          const items = selectable()
            .slice(0, 9)
            .flatMap(({ row }, index) => {
              const element = elements.get(row.key);
              return row.hasShortcut && element ? [{ element, key: String(index + 1) }] : [];
            });
          if (state.input) {
            items.push({ element: state.input, key: "/" });
          }
          return items;
        })
      : undefined,
  );
  return view;
}

function handleModelPickerKeydown(event: KeyboardEvent): void {
  const details = event.currentTarget;
  if (
    !(details instanceof HTMLDetailsElement) ||
    event.defaultPrevented ||
    !details.open ||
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
