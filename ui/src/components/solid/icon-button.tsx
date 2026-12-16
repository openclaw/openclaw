import type { JSX } from "@solidjs/web";
import { omit } from "solid-js";
import { Icon, type IconName } from "./icon.tsx";
import "../tooltip.ts";

export const ROW_GLYPH_STROKE = 1.6;

export type IconButtonSize = 28 | 32 | 36;
export type IconButtonStyle = {
  size?: IconButtonSize;
  glyph?: "chrome" | "row";
};

export function iconButtonClass(style: IconButtonStyle = {}): string {
  return [
    "oc-icon-button",
    `oc-icon-button--${style.size ?? 32}`,
    style.glyph === "row" ? "oc-icon-button--row-glyph" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

type ButtonAttributes = Omit<
  JSX.ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-label" | "aria-pressed" | "children" | "class" | "title"
> & {
  [name: `data-${string}`]: string | number | boolean | undefined;
};

export type IconButtonProps = ButtonAttributes &
  IconButtonStyle & {
    label: string;
    icon: IconName | Exclude<JSX.Element, string>;
    pressed?: boolean;
    busy?: boolean;
    tooltip?: string | false;
    class?: JSX.ClassValue;
  };

export function IconButton(props: IconButtonProps) {
  const attributes = omit(
    props,
    "label",
    "icon",
    "pressed",
    "busy",
    "tooltip",
    "class",
    "size",
    "glyph",
    "type",
  );
  const button = (
    <button
      {...attributes}
      type={props.type ?? "button"}
      class={[iconButtonClass(props), props.class]}
      aria-label={props.label}
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
      aria-busy={props.busy ? "true" : undefined}
    >
      {typeof props.icon === "string" ? <Icon name={props.icon} /> : props.icon}
    </button>
  );
  return props.tooltip === false ? (
    button
  ) : (
    <openclaw-tooltip prop:content={props.tooltip || props.label}>{button}</openclaw-tooltip>
  );
}
