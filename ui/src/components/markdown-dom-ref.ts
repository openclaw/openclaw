import { createEffect, createSignal, onCleanup } from "solid-js";
import type { ChatRowDisplay } from "../lib/chat/row-display-facts.ts";
import type { MarkdownContent } from "../lib/markdown-content.ts";
import { MarkdownDomReconciler, type MarkdownDomMedia } from "../lib/markdown-dom-reconciler.ts";
import {
  MARKDOWN_LINK_DISPLAY_TARGET_SELECTOR,
  registerSessionTitleTarget,
} from "./markdown-link-display.ts";

type StreamingMarkdownContent = {
  messageKey: string;
  source: string;
  parts:
    | readonly [MarkdownContent, MarkdownContent]
    | (() => readonly [MarkdownContent, MarkdownContent]);
  deferFormatting?: boolean;
};

export type MarkdownContentValue = MarkdownContent | DocumentFragment | StreamingMarkdownContent;

function isStreamingMarkdownContent(
  content: MarkdownContentValue,
): content is StreamingMarkdownContent {
  return (
    typeof content !== "string" &&
    !(content instanceof DocumentFragment) &&
    !("fragment" in content)
  );
}

export function createMarkdownRef(
  read: () => {
    content: MarkdownContentValue;
    media?: MarkdownDomMedia;
    incremental?: boolean;
    replaceKey?: unknown;
    prepareContent?: (content: MarkdownContent) => MarkdownContent;
    connected?: boolean;
    onUpdate?: () => void;
  },
  display?: (() => ChatRowDisplay | undefined) | null,
): (element: ParentNode) => void {
  const [owner, setOwner] = createSignal<MarkdownDomReconciler | undefined>(undefined, {
    ownedWrite: true,
  });
  let current: MarkdownDomReconciler | undefined;
  const [tick, setTick] = createSignal(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingPreview = false;
  const cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = undefined;
    pendingPreview = false;
  };
  createEffect(
    () => {
      tick();
      const reconciler = owner();
      if (!reconciler) {
        return undefined;
      }
      const value = read();
      const content = value.content;
      const streaming = isStreamingMarkdownContent(content);
      const preview = Boolean(
        streaming &&
        content.deferFormatting &&
        !value.media &&
        timer !== undefined &&
        reconciler.canPreview(content.messageKey, content.source),
      );
      const parts =
        !preview && streaming
          ? typeof content.parts === "function"
            ? content.parts()
            : content.parts
          : undefined;
      return { reconciler, value, preview, parts };
    },
    (state) => {
      if (!state) {
        return;
      }
      const { reconciler, value, preview, parts } = state;
      reconciler.setConnected(value.connected ?? true);
      const content = value.content;
      if (preview && isStreamingMarkdownContent(content)) {
        reconciler.preview(content.source);
        pendingPreview = true;
        return;
      }
      cancel();
      if (content instanceof DocumentFragment) {
        reconciler.replaceFragment(content, value.replaceKey);
      } else if (!isStreamingMarkdownContent(content)) {
        reconciler.updateHtml(
          value.prepareContent ? value.prepareContent(content) : content,
          value.media,
          value.incremental,
        );
      } else {
        reconciler.update(content.messageKey, content.source, parts!, value.media);
      }
      if (isStreamingMarkdownContent(content) && content.deferFormatting && !value.media) {
        timer = setTimeout(() => {
          timer = undefined;
          if (pendingPreview) {
            pendingPreview = false;
            setTick((previous) => previous + 1);
          }
        }, 50);
      }
      value.onUpdate?.();
    },
  );
  onCleanup(() => {
    cancel();
    current?.dispose();
  });
  return (element) => {
    cancel();
    current?.dispose();
    current = new MarkdownDomReconciler(
      element,
      display
        ? (target, label) => registerSessionTitleTarget(target, label, display())
        : registerSessionTitleTarget,
      display ? MARKDOWN_LINK_DISPLAY_TARGET_SELECTOR : undefined,
    );
    setOwner(current);
  };
}
