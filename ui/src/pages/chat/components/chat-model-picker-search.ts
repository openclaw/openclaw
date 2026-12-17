import {
  createContext,
  createSignal,
  createUniqueId,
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
  onSearchKeydown(event: KeyboardEvent): void;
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
  resetProvider(): void;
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
  focusRow?: string;
  rows: Map<string, HTMLElement>;
  setQuery(value: string): void;
  view?: ChatModelSearchView;
};
const pickers = new WeakMap<HTMLDetailsElement, ModelSearchState>();

export function createChatModelSearch() {
  const prefix = `chat-model-picker-${createUniqueId()}`;
  const [query, setQuery] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const state: ModelSearchState = { rows: new Map(), setQuery };
  const optionId = (key: string) => `${prefix}-option-${encodeURIComponent(key)}`;
  const listId = (key: string) => `${prefix}-list-${encodeURIComponent(key)}`;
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
  return {
    inputView,
    activeDescendant() {
      const key = inputView()?.highlighted();
      return key ? optionId(key) : undefined;
    },
    updateQuery(this: void, value: string) {
      setQuery(value);
      const view = state.view;
      if (!view) {
        return;
      }
      view.highlight(undefined);
      onSettled(() => {
        const key = view.highlighted();
        if (key) {
          view.reveal(key);
        }
      });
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
    optionId,
    listId,
    setOpen,
    detailsRef: elementRef<HTMLDetailsElement>((element) => {
      state.details = element;
      pickers.set(element, state);
      return () => pickers.delete(element);
    }),
    summaryRef(this: void, element: HTMLElement) {
      state.summary = element;
    },
    focusOnOpen() {
      state.pendingSearchFocus = state.details?.ownerDocument.activeElement;
      if (state.input) {
        queueMicrotask(focusSearch);
      }
    },
    rowRef(readKey: () => string) {
      return state.view?.rowRef(readKey);
    },
    row(key: string) {
      return state.view?.row(key);
    },
    highlighted: () => state.view?.highlighted(),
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

export function chatModelSearchState(target: EventTarget | null): ModelSearchState | undefined {
  const details =
    target instanceof Element
      ? target.closest<HTMLDetailsElement>(".chat-controls__model-picker")
      : null;
  return details ? pickers.get(details) : undefined;
}

export function resetModelSearch(details: HTMLDetailsElement): void {
  const state = pickers.get(details);
  if (state) {
    state.focusRow = undefined;
  }
  state?.view?.highlight(undefined);
  if (!details.open) {
    if (state) {
      state.pendingSearchFocus = undefined;
    }
    state?.view?.resetProvider();
  }
  state?.setQuery("");
}

export function clearChatModelSearchOnEscape(event: KeyboardEvent): boolean {
  if (event.key !== "Escape") {
    return false;
  }
  const input = event
    .composedPath()
    .find(
      (target): target is HTMLInputElement =>
        target instanceof HTMLInputElement && target.matches("[data-chat-model-search]"),
    );
  if (!input?.value) {
    return false;
  }
  const details = chatModelSearchState(input)?.details;
  if (details) {
    resetModelSearch(details);
  }
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export function handleModelPickerKeydown(event: KeyboardEvent): void {
  chatModelSearchState(event.currentTarget)?.view?.onPickerKeydown(event);
}

const acpProviderTabs = new Map([
  ["acp-copilot", "github-copilot"],
  ["acp-opencode", "opencode"],
  ["acp-qwen", "qwen"],
  ["acp-vibe", "mistral"],
]);

export const modelProviderTab = (provider: string) => acpProviderTabs.get(provider) ?? provider;
