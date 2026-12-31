import { createSignal, onCleanup, onSettled } from "solid-js";
import { createSharedObserver, listen } from "./listener.ts";

type BooleanListener = (value: boolean) => void;
type MediaSubscription = { media: MediaQueryList; readers: number };
const mediaQueries = new WeakMap<Document, Map<string, MediaSubscription>>();
const observeMedia = createSharedObserver<MediaQueryList, [boolean]>((media, deliver) =>
  listen(media, "change", () => deliver(media.matches)),
);

export function createMediaQuerySource(query: string) {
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
  const stops = new Set<() => void>();
  onCleanup(() => {
    for (const stop of stops) {
      stop();
    }
    stops.clear();
    current.readers -= 1;
    if (current.readers === 0) {
      queries.delete(query);
      if (queries.size === 0) {
        mediaQueries.delete(ownerDocument);
      }
    }
  });
  return {
    read: () => current.media.matches,
    subscribe(listener: BooleanListener) {
      const stop = observeMedia(current.media, listener);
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
  const source = createMediaQuerySource(query);
  const [matches, setMatches] = createSignal(initial === "current" ? source.read() : initial);
  onSettled(() => {
    const stop = source.subscribe(setMatches);
    setMatches(source.read());
    return stop;
  });
  return matches;
}

export const subscribeDocumentVisibility = createSharedObserver<Document, [boolean]>(
  (ownerDocument, deliver) =>
    listen(ownerDocument, "visibilitychange", () =>
      deliver(ownerDocument.visibilityState !== "hidden"),
    ),
);

export function createDocumentVisibility() {
  const ownerDocument = document;
  const [visible, setVisible] = createSignal(ownerDocument.visibilityState !== "hidden");
  onSettled(() => {
    const stop = subscribeDocumentVisibility(ownerDocument, setVisible);
    setVisible(ownerDocument.visibilityState !== "hidden");
    return stop;
  });
  return visible;
}
