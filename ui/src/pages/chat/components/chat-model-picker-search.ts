import {
  createContext,
  createSignal,
  onCleanup,
  onSettled,
  type Element as SolidElement,
} from "solid-js";
import { elementRef } from "../../../lib/reactive/element-ref.ts";

export type ChatModelSearchRow = {
  key: string;
  list?: string;
  name: string;
  catalogName?: string;
  keywords?: string;
  providerLabel: string;
  reference: string;
  preference?: "favorite" | "recommended" | "snapshot";
  modelId?: string;
  disabled: boolean;
  selected: boolean;
  hasShortcut: boolean;
  provider?: string;
  more?: boolean;
  visible?: boolean;
};

export type ChatModelSearchCatalog = {
  activeProvider?: string;
  providers: readonly string[];
  lists: readonly string[];
  rows: readonly ChatModelSearchRow[];
};

type SearchMatch = { row: ChatModelSearchRow; rank: number };
export type ChatModelSearchView = {
  open(): boolean;
  listId(key: string): string;
  optionId(key: string): string;
  activeDescendant(): string | undefined;
  navigate(keys: readonly string[]): void;
  resetHighlight(): void;
  status?: () => SolidElement;
  focusOnRowMount(key: string): void;
  onPickerKeydown(event: KeyboardEvent): void;
  rowRef(readKey: () => string): (node: HTMLElement) => HTMLElement;
  matches(): SearchMatch[];
  selectable(): SearchMatch[];
  reveal(key: string): void;
  highlighted(): string | undefined;
  isHighlighted(key: string): boolean;
  highlight(value: string | undefined): void;
  providerOpen(provider: string): boolean;
  reset(closed: boolean): void;
  moreOpen(provider: string): boolean;
  filtering(): boolean;
  empty(): boolean;
  controls(): string;
  row(key: string): {
    hidden: boolean;
    rank: number | undefined;
    shortcut: number | undefined;
    position?: number;
    size?: number;
  };
  toggleProvider(provider: string): void;
  expandMore(provider: string, event: MouseEvent): void;
};
type ModelSearchState = {
  details?: HTMLDetailsElement;
  summary?: HTMLElement;
  input?: HTMLInputElement;
  pendingSearchFocus?: Element | null;
  pendingKeys?: string[];
  view?: ChatModelSearchView;
};

export function createChatModelSearch() {
  const [query, setQuery] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const state: ModelSearchState = {};
  const [inputView, setInputView] = createSignal<ChatModelSearchView>();
  function focusSearch() {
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
      focusModelSearch(state.input);
    }
  }
  function reset(closed: boolean) {
    if (closed) {
      state.pendingSearchFocus = undefined;
    }
    state.pendingKeys = undefined;
    state.view?.reset(closed);
    setQuery("");
  }
  return {
    inputView,
    onEscape(this: void, event: KeyboardEvent) {
      if (!state.input?.value || !event.composedPath().includes(state.input)) {
        return false;
      }
      reset(false);
      return true;
    },
    get input() {
      return state.input;
    },
    onSearchKeydown(this: void, event: KeyboardEvent) {
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        !["Enter", "ArrowDown", "ArrowUp"].includes(event.key) ||
        (event.key !== "Enter" &&
          (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey))
      ) {
        return;
      }
      const view = state.view;
      if (!view) {
        (state.pendingKeys ??= []).push(event.key);
      } else if (view.selectable().length) {
        view.navigate([event.key]);
      } else {
        return;
      }
      event.preventDefault();
    },
    updateQuery(this: void, value: string) {
      state.pendingKeys = undefined;
      setQuery(value);
      state.view?.resetHighlight();
    },
    inputRef() {
      return elementRef<HTMLInputElement>((element) => {
        state.input = element;
        queueMicrotask(focusSearch);
        return () => {
          if (state.input === element) {
            state.input = undefined;
          }
        };
      });
    },
    query,
    open,
    setOpen(details: HTMLDetailsElement, summary: HTMLElement) {
      setOpen(details.open);
      if (!details.open) {
        reset(true);
        return;
      }
      state.details = details;
      state.summary = summary;
      state.pendingSearchFocus = details.ownerDocument.activeElement;
      if (state.input) {
        queueMicrotask(focusSearch);
      }
    },
    bindView(view: ChatModelSearchView) {
      state.view = view;
      onSettled(() => {
        setInputView(view);
        return () => setInputView(undefined);
      });
      onCleanup(() => {
        if (state.view === view) {
          state.view = undefined;
        }
      });
      return state;
    },
  };
}

export const ChatModelSearchContext = createContext<ChatModelSearchView | null>(null);

export function focusModelSearch(input: HTMLInputElement | undefined) {
  input?.focus({ preventScroll: true });
}
