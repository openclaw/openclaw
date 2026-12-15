import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import { Icon } from "./icon.tsx";

export type InlineAlertTone = "danger" | "warning" | "info" | "success";

const TONE_CLASS: Record<InlineAlertTone, string> = {
  danger: "danger",
  warning: "warn",
  info: "info",
  success: "success",
};

export function InlineAlert(
  props: Omit<JSX.HTMLAttributes<HTMLDivElement>, "title" | "role"> & {
    tone: InlineAlertTone;
    title?: JSX.Element;
    action?: JSX.Element;
    onDismiss?: () => void;
    dismissLabel?: string;
    compact?: boolean;
    role?: "alert" | "status" | "note" | "none";
  },
) {
  const attributes = omit(
    props,
    "tone",
    "title",
    "action",
    "onDismiss",
    "dismissLabel",
    "compact",
    "role",
    "class",
    "children",
  );
  const liveRole = () => {
    const role = props.role ?? (props.tone === "danger" ? "alert" : "status");
    return role === "none" ? undefined : role;
  };
  const hasAction = () => props.action != null;
  return (
    <div
      {...attributes}
      class={[
        "callout",
        TONE_CLASS[props.tone],
        {
          "callout--action": hasAction(),
          "callout--dismissible": Boolean(props.onDismiss),
          "callout--compact": props.compact,
        },
        props.class,
      ]}
      role={liveRole()}
    >
      <Show when={hasAction() || props.onDismiss || props.title != null} fallback={props.children}>
        <div class="callout__body">
          <div class="callout__content">
            <Show when={props.title != null}>
              <strong class="callout__title">{props.title}</strong>
            </Show>
            {props.children}
          </div>
          <Show when={hasAction()}>
            <div class="callout__action">{props.action}</div>
          </Show>
        </div>
        <Show when={props.onDismiss}>
          {(onDismiss) => (
            <button
              type="button"
              class="callout__dismiss"
              aria-label={props.dismissLabel ?? t("common.dismiss")}
              onClick={() => onDismiss()()}
            >
              <Icon name="x" />
            </button>
          )}
        </Show>
      </Show>
    </div>
  );
}
