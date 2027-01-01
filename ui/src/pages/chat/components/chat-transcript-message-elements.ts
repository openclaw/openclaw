import { createContext } from "solid-js";

type MessageElementRef = (element?: Element) => void;

export function createTranscriptMessageElements(
  entryRefFor: (key: string) => MessageElementRef | undefined,
  workingIndicatorAdded?: (element: HTMLElement) => void,
) {
  const mounted = new Map<string, HTMLElement>();
  const indicators = new Set<HTMLElement>();
  let changed: ((previous: HTMLElement | undefined) => void) | undefined;
  let applyLayout: (() => void) | undefined;
  let missedLayout = false;
  return {
    applyInitialLayout(): void {
      missedLayout = !applyLayout;
      applyLayout?.();
    },
    applyMissedLayout(): void {
      if (missedLayout && applyLayout) {
        missedLayout = false;
        applyLayout();
      }
    },
    get elements(): ReadonlyMap<string, HTMLElement> {
      return mounted;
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
      apply?: typeof applyLayout,
    ): () => void {
      changed = listener;
      applyLayout = apply;
      return () => {
        changed = undefined;
        applyLayout = undefined;
      };
    },
    dispose(): void {
      mounted.clear();
      indicators.clear();
      changed = undefined;
      applyLayout = undefined;
    },
  };
}

export type TranscriptMessageElements = ReturnType<typeof createTranscriptMessageElements>;

export const TranscriptMessageElementsContext = createContext<TranscriptMessageElements | null>(
  null,
);
