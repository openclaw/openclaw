import { createSignal, onCleanup, onSettled } from "solid-js";
import { createSharedObserver, listen } from "./listener.ts";

type BooleanListener = (value: boolean) => void;
type MediaSubscription = { media: MediaQueryList; readers: number };
const mediaQueries = new WeakMap<Document, Map<string, MediaSubscription>>();

function createBooleanObserver<T extends EventTarget>(type: string, read: (target: T) => boolean) {
  const subscribe = createSharedObserver<T, [boolean]>((target, deliver) =>
    listen(target, type, () => deliver(read(target))),
  );
  return {
    subscribe,
    signal(target: T, initial: boolean | "current" = "current") {
      const [value, setValue] = createSignal(initial === "current" ? read(target) : initial);
      onSettled(() => {
        const stop = subscribe(target, setValue);
        setValue(read(target));
        return stop;
      });
      return value;
    },
  };
}

const mediaChanges = createBooleanObserver("change", (media: MediaQueryList) => media.matches);
const visibility = createBooleanObserver(
  "visibilitychange",
  (doc: Document) => doc.visibilityState !== "hidden",
);

function retainMediaQuery(query: string) {
  const ownerDocument = document;
  const queries = mediaQueries.get(ownerDocument) ?? new Map<string, MediaSubscription>();
  let subscription = queries.get(query);
  if (!subscription) {
    subscription = { media: ownerDocument.defaultView!.matchMedia(query), readers: 0 };
    queries.set(query, subscription);
    mediaQueries.set(ownerDocument, queries);
  }
  const current = subscription;
  current.readers += 1;
  onCleanup(() => {
    current.readers -= 1;
    if (current.readers === 0) {
      queries.delete(query);
      if (queries.size === 0) {
        mediaQueries.delete(ownerDocument);
      }
    }
  });
  return current.media;
}

export function createMediaQuerySource(query: string) {
  const media = retainMediaQuery(query);
  const stops = new Set<() => void>();
  onCleanup(() => {
    for (const stop of stops) {
      stop();
    }
    stops.clear();
  });
  return {
    read: () => media.matches,
    subscribe(listener: BooleanListener) {
      const stop = mediaChanges.subscribe(media, listener);
      stops.add(stop);
      return () => {
        if (stops.delete(stop)) {
          stop();
        }
      };
    },
  };
}

export function createMediaQuery(query: string, initial: boolean | "current" = false) {
  return mediaChanges.signal(retainMediaQuery(query), initial);
}

export const subscribeDocumentVisibility = visibility.subscribe;

export function createDocumentVisibility() {
  return visibility.signal(document);
}
