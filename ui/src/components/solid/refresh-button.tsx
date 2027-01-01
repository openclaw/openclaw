import type { JSX } from "@solidjs/web";
import { IconButton } from "./icon-button.tsx";

export function RefreshButton(props: {
  label: string;
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
  tooltip?: string;
  class?: JSX.ClassValue;
}) {
  return (
    <IconButton
      class={["refresh-button", props.class]}
      icon="refresh"
      label={props.label}
      tooltip={props.tooltip || false}
      busy={props.busy}
      disabled={props.busy || props.disabled}
      onClick={() => props.onClick()}
    />
  );
}
