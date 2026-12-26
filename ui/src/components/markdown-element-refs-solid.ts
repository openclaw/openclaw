import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { createIdleImport } from "../lib/idle-import.ts";
import {
  PRESENTATION_CHANGED_EVENT,
  type PresentationBinding,
  type PresentationValue,
} from "../lib/presentation.ts";
import { listen } from "../lib/reactive/listener.ts";
import { MarkdownBlocks } from "./markdown-blocks-owner.ts";

function createPresentationReader(onHide: () => void) {
  let binding: PresentationBinding | undefined;
  let stop: (() => void) | undefined;
  const changed = () => {
    if (binding?.isPresented() === false) {
      onHide();
    }
  };
  onCleanup(() => stop?.());
  return (value: PresentationValue) => {
    const next = typeof value === "boolean" ? undefined : value;
    if (binding?.owner !== next?.owner) {
      stop?.();
      stop = next && listen(next.owner, PRESENTATION_CHANGED_EVENT, changed);
    }
    binding = next;
    return typeof value === "boolean" ? value : value.isPresented();
  };
}

export function linkReaderPrefetchRef(
  values: () => readonly [sessionKey: string, presented: PresentationValue, connected: boolean],
): (element: HTMLElement) => void {
  const [element, setElement] = createSignal<HTMLElement>();
  let mounted = true;
  const [runtime, setRuntime] = createSignal<typeof import("./link-reader-prefetch-owner.ts")>();
  const loader = createIdleImport(() => import("./link-reader-prefetch-owner.ts"), setRuntime);
  const load = () => {
    void loader.load().catch(() => undefined);
  };
  const idle = typeof requestIdleCallback === "function" ? requestIdleCallback(load) : undefined;
  if (idle === undefined) {
    load();
  }
  const owner = createMemo(() => {
    const module = runtime();
    const current = element() && module && new module.LinkReaderPrefetchOwner(() => mounted);
    onCleanup(() => current?.disconnect());
    return current;
  });
  const readPresentation = createPresentationReader(() => owner()?.hide());
  createEffect(
    () => [owner(), element(), ...values()] as const,
    ([current, root, sessionKey, presented, connected]) => {
      const active = readPresentation(presented);
      current?.update(root, sessionKey, active, connected);
    },
  );
  onCleanup(() => {
    mounted = false;
    if (idle !== undefined) {
      cancelIdleCallback(idle);
    }
    loader.dispose();
  });
  return setElement;
}

export function markdownBlocksRef(
  presented: () => PresentationValue,
  onFileLinks?: (links: HTMLElement[]) => void,
  fileLinkScope?: () => string | undefined,
): (element: HTMLElement) => void {
  const [element, setElement] = createSignal<HTMLElement>();
  const owner = createMemo(() => {
    const root = element();
    const current = root && new MarkdownBlocks(root, onFileLinks);
    onCleanup(() => current?.dispose());
    return current;
  });
  const readPresentation = createPresentationReader(() => owner()?.update(false));
  createEffect(
    () => [owner(), presented(), fileLinkScope?.()] as const,
    ([current, value, scope]) => {
      const active = readPresentation(value);
      current?.refreshFileLinks(scope);
      current?.update(active);
    },
  );
  return setElement;
}
