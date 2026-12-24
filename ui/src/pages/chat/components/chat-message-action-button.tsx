import type { JSX } from "@solidjs/web";
import { Icon, type IconName } from "../../../components/solid/icon.tsx";

export const MESSAGE_ACTION_BUTTON_CLASS = "chat-footer-btn";

export function MessageActionButton(props: {
  label: string;
  tooltip?: string;
  icon: IconName;
  class?: string;
  disabled?: boolean;
  pressed?: boolean;
  ref?: (element: HTMLButtonElement) => void;
  onClick: JSX.EventHandler<HTMLButtonElement, MouseEvent>;
}) {
  return (
    <openclaw-tooltip prop:content={props.tooltip ?? props.label} prop:describe={false}>
      <button
        ref={(element) => props.ref?.(element)}
        class={[MESSAGE_ACTION_BUTTON_CLASS, props.class]}
        type="button"
        aria-label={props.label}
        aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
        disabled={props.disabled ?? false}
        onClick={(event) => props.onClick(event)}
      >
        <Icon name={props.icon} />
      </button>
    </openclaw-tooltip>
  );
}
