import { onSettled } from "solid-js";
import { observeFontLoading } from "../../../lib/reactive/font-loading.ts";
import { createResizeObserver } from "../../../lib/reactive/observers.ts";
import { findMessageDisclosureLine, type MessageTextRect } from "./chat-message-disclosure.ts";

const USER_MESSAGE_COLLAPSED_CHAR_LIMIT = 1_200;
const USER_MESSAGE_COLLAPSED_LINE_LIMIT = 40;
const USER_MESSAGE_PREVIEW_LINES = 5;
const MESSAGE_PREVIEW_FADE_START_FRACTION = 0.24;

export function shouldCollapseUserMessage(markdown: string): boolean {
  return (
    markdown.length > USER_MESSAGE_COLLAPSED_CHAR_LIMIT ||
    markdown.split(/\r\n?|\n/, USER_MESSAGE_COLLAPSED_LINE_LIMIT + 1).length >
      USER_MESSAGE_COLLAPSED_LINE_LIMIT
  );
}

type MessageOverflowMeasurement = {
  element: HTMLElement;
  read: () => (() => void) | undefined;
};
const pendingOverflowMeasurements = new Set<MessageOverflowMeasurement>();
let overflowMeasurementQueued = false;

function scheduleOverflowMeasurement(measurement: MessageOverflowMeasurement): void {
  pendingOverflowMeasurements.add(measurement);
  if (overflowMeasurementQueued) {
    return;
  }
  overflowMeasurementQueued = true;
  queueMicrotask(() => {
    overflowMeasurementQueued = false;
    const measurements = [...pendingOverflowMeasurements];
    pendingOverflowMeasurements.clear();
    for (const entry of measurements) {
      entry.element.style.removeProperty("--chat-disclosure-clamp");
    }
    const updates = measurements.map((entry) => entry.read());
    for (const update of updates) {
      update?.();
    }
  });
}

export function messageOverflowRef(
  readOptions: () => {
    expanded: boolean;
    connected: boolean;
    plainTextPreview?: boolean;
  },
  getNodes: () => { toggle?: HTMLButtonElement; text?: HTMLElement },
) {
  let current: HTMLElement | undefined;
  let clippedControls: HTMLElement[] = [];
  let measurement: MessageOverflowMeasurement | undefined;
  const update = () => {
    if (measurement && readOptions().connected) {
      scheduleOverflowMeasurement(measurement);
    }
  };
  createResizeObserver(() => {
    const { connected } = readOptions();
    const { text } = getNodes();
    return connected && current ? [current, ...(text ? [text] : [])] : [];
  }, update);
  onSettled(() => {
    update();
    const stopFontsLoaded = observeFontLoading(document.fonts, update);
    return () => {
      stopFontsLoaded?.();
      if (measurement) {
        pendingOverflowMeasurements.delete(measurement);
        measurement = undefined;
      }
    };
  });
  return (element: Element) => {
    if (!(element instanceof HTMLElement)) {
      return;
    }
    current = element;
    const read = () => {
      const { expanded, connected, plainTextPreview } = readOptions();
      if (!connected) {
        return undefined;
      }
      const { toggle, text } = getNodes();
      if (!toggle) {
        return undefined;
      }
      let clamp: string | undefined;
      let fadeSize: string | undefined;
      let clipped: HTMLElement[] = [];
      const scrollHeight = element.scrollHeight;
      let overflows = scrollHeight > element.clientHeight + 1;
      if (!expanded && overflows && text && element.clientWidth > 0) {
        const origin = element.getBoundingClientRect().top - element.scrollTop;
        const textStyle = getComputedStyle(text);
        const defaultLineHeight = Number.parseFloat(textStyle.lineHeight);
        const sentLines = Number(textStyle.getPropertyValue("--chat-sent-preview-lines"));
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        const rects: MessageTextRect[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (
            !node.textContent?.trim() ||
            !node.parentElement?.checkVisibility() ||
            (sentLines && node.parentElement.closest(".code-block-header, button")) ||
            node.parentElement.matches("details:not([open])")
          ) {
            continue;
          }
          const lineHeight =
            Number.parseFloat(getComputedStyle(node.parentElement).lineHeight) || defaultLineHeight;
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            const leading = Math.floor((lineHeight - rect.height) / 2);
            rects.push({
              top: rect.top - origin - leading,
              glyphTop: rect.top - origin,
              bottom: rect.bottom - origin - leading,
              width: rect.width,
              lineHeight,
            });
          }
        }
        for (const details of text.querySelectorAll("details:not(:has(> summary))")) {
          if (!details.checkVisibility()) {
            continue;
          }
          const style = getComputedStyle(details);
          const lineHeight = Number.parseFloat(style.lineHeight) || defaultLineHeight;
          const bounds = details.getBoundingClientRect();
          const top =
            bounds.top -
            origin +
            Number.parseFloat(style.borderTopWidth) +
            Number.parseFloat(style.paddingTop);
          rects.push({
            top,
            glyphTop: top,
            bottom: top + lineHeight,
            width: bounds.width,
            lineHeight,
          });
        }
        const lastLine = findMessageDisclosureLine(
          rects,
          sentLines || USER_MESSAGE_PREVIEW_LINES,
          Boolean(sentLines),
        );
        if (sentLines) {
          let height = rects.length ? lastLine?.clamp : element.clientHeight;
          for (const image of text.querySelectorAll("img")) {
            const bounds = image.getBoundingClientRect();
            if (bounds.bottom - origin > element.clientHeight + 1) {
              const limit = Math.max(element.clientHeight, bounds.top - origin);
              height = Math.min(height ?? limit, limit);
              break;
            }
          }
          overflows = height !== undefined;
          clamp = height === undefined ? "none" : `${height}px`;
          if (height !== undefined) {
            const cutoff = origin + height;
            const controls = text.querySelectorAll<HTMLElement>("a, button, summary, [tabindex]");
            clipped = Array.from(controls).filter(
              (control) => control.getBoundingClientRect().top >= cutoff,
            );
          }
        } else if (lastLine) {
          clamp = `${lastLine.clamp}px`;
          fadeSize = `${lastLine.clamp - lastLine.top - lastLine.lineHeight * MESSAGE_PREVIEW_FADE_START_FRACTION}px`;
        }
      }
      const hidden = !expanded && !overflows;
      return () => {
        for (const control of clippedControls) {
          control.inert = false;
        }
        for (const control of clipped) {
          control.inert = true;
        }
        clippedControls = clipped;
        for (const [property, value] of [
          ["--chat-disclosure-clamp", clamp],
          ["--chat-disclosure-fade-size", fadeSize],
        ] as const) {
          if (value === undefined) {
            element.style.removeProperty(property);
          } else if (element.style.getPropertyValue(property) !== value) {
            element.style.setProperty(property, value);
          }
        }
        if (plainTextPreview) {
          element.toggleAttribute("data-preview-overflow", !expanded && overflows);
        } else {
          toggle.hidden = hidden;
        }
      };
    };
    measurement = { element, read };
  };
}
