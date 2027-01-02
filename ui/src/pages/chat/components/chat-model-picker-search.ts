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
      state.input.focus({ preventScroll: true });
    }
  }
  function reset() {
    const closed = !state.details?.open;
    if (closed) {
      state.pendingSearchFocus = undefined;
    }
    state.pendingKeys = undefined;
    state.view?.reset(closed);
    setQuery("");
  }
  return {
    inputView,
    reset,
    onEscape(this: void, event: KeyboardEvent) {
      if (!state.input?.value || !event.composedPath().includes(state.input)) {
        return false;
      }
      reset();
      return true;
    },
    focusInput() {
      state.input?.focus({ preventScroll: true });
    },
    get view() {
      return state.view;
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
      if (!state.view) {
        (state.pendingKeys ??= []).push(event.key);
      } else if (state.view.selectable().length) {
        state.view.navigate([event.key]);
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
    setOpen,
    detailsRef(this: void, element: HTMLDetailsElement) {
      state.details = element;
    },
    summaryRef(this: void, element: HTMLElement) {
      state.summary = element;
    },
    focusOnOpen() {
      state.pendingSearchFocus = state.details?.ownerDocument.activeElement;
      if (state.input) {
        queueMicrotask(focusSearch);
      }
    },
    isHighlighted: (key: string) => state.view?.isHighlighted(key) ?? false,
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

export const ChatModelSearchContext = createContext<ReturnType<
  typeof createChatModelSearch
> | null>(null);
