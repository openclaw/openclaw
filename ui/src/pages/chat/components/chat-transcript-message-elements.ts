import { createContext } from "solid-js";

type MessageElementRef = (element?: Element) => void;

export function createTranscriptMessageElements(
  entryRefFor: (key: string) => MessageElementRef | undefined,
  workingIndicatorAdded?: (element: HTMLElement) => void,
) {
  const mounted = new Map<string, HTMLElement>();
  const mountedText = new Map<string, HTMLElement>();
  const indicators = new Set<HTMLElement>();
  let changed: ((previous: HTMLElement | undefined) => void) | undefined;
  let prepareLayout: (() => (() => void) | undefined) | undefined;
  return {
    prepareInitialLayout: () => prepareLayout?.(),
    get elements(): ReadonlyMap<string, HTMLElement> {
      return mounted;
    },
    get textElements(): ReadonlyMap<string, HTMLElement> {
      return mountedText;
    },
    get workingIndicators(): ReadonlySet<HTMLElement> {
      return indicators;
    },
    workingIndicator: (element: HTMLElement): (() => void) => {
      indicators.add(element);
      workingIndicatorAdded?.(element);
      return () => {
        indicators.delete(element);
      };
    },
    textForKey(key: string): MessageElementRef {
      let registered: HTMLElement | undefined;
      return (element) => {
        const previous = mountedText.get(key);
        const current = element instanceof HTMLElement ? element : undefined;
        if (!current && previous !== registered) {
          return;
        }
        registered = current;
        if (current) {
          mountedText.set(key, current);
        } else {
          mountedText.delete(key);
        }
      };
    },
    forKey(key: string): MessageElementRef {
      let registered: HTMLElement | undefined;
      return (element) => {
        const previous = mounted.get(key);
        const current = element instanceof HTMLElement ? element : undefined;
        if (!current && previous !== registered) {
          return;
        }
        registered = current;
        entryRefFor(key)?.(element);
        if (current) {
          mounted.set(key, current);
        } else {
          mounted.delete(key);
        }
        if (previous !== current) {
          changed?.(previous);
        }
      };
    },
    subscribe(
      listener: (previous: HTMLElement | undefined) => void,
      prepare?: typeof prepareLayout,
    ): () => void {
      changed = listener;
      prepareLayout = prepare;
      return () => {
        changed = undefined;
        prepareLayout = undefined;
      };
    },
    dispose(): void {
      mounted.clear();
      mountedText.clear();
      indicators.clear();
      changed = undefined;
      prepareLayout = undefined;
    },
  };
}

export type TranscriptMessageElements = ReturnType<typeof createTranscriptMessageElements>;

export const TranscriptMessageElementsContext = createContext<TranscriptMessageElements | null>(
  null,
);
