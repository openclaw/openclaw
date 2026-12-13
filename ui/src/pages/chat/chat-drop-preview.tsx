import { createMemo } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import type { DropIndicator } from "./chat-page-drop-indicator.ts";
import { resolveSplitDropZone, type SplitDropRect, type SplitDropZone } from "./split-drop-zone.ts";

export function splitDropIndicatorRect(rect: SplitDropRect, zone: SplitDropZone): SplitDropRect {
  const fullRect = {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
  if (zone === "center") {
    return fullRect;
  }
  const horizontal = zone === "left" || zone === "right";
  const size = horizontal ? "width" : "height";
  const position = horizontal ? "left" : "top";
  fullRect[size] /= 2;
  if (zone === "right" || zone === "down") {
    fullRect[position] += fullRect[size];
  }
  return fullRect;
}

export default function ChatDropPreview(props: {
  indicator: DropIndicator;
  container: HTMLElement;
}) {
  type Preview = SplitDropRect & { paneId: string; zone: SplitDropZone | "reference" };
  const preview = createMemo<Preview>((previous) => {
    const { pane, paneId, composer, x, y } = props.indicator;
    const bounds = (composer ?? pane).getBoundingClientRect();
    const zone = composer ? "reference" : resolveSplitDropZone(bounds, x, y);
    if (previous?.paneId === paneId && previous.zone === zone) {
      return previous;
    }
    const rect = zone === "reference" ? bounds : splitDropIndicatorRect(bounds, zone);
    const origin = props.container.getBoundingClientRect();
    return {
      paneId,
      zone,
      left: rect.left - origin.left,
      top: rect.top - origin.top,
      width: rect.width,
      height: rect.height,
    };
  });
  return (
    <div
      class={[
        "chat-split-view__drop-indicator",
        {
          "chat-split-view__drop-indicator--center": preview().zone === "center",
        },
      ]}
      style={{
        "border-radius": preview().zone === "reference" ? "var(--composer-radius)" : undefined,
        transform: `translate(${preview().left}px, ${preview().top}px)`,
        width: `${preview().width}px`,
        height: `${preview().height}px`,
      }}
    >
      <span class="chat-split-view__drop-indicator-label">
        {preview().zone === "reference"
          ? t("chat.splitView.dropReference")
          : preview().zone === "center"
            ? t("chat.splitView.dropOpenHere")
            : t("chat.splitView.dropSplit")}
      </span>
    </div>
  );
}
