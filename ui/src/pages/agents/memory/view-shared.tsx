import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type { JSX } from "@solidjs/web";
import { Errored, Loading, Show } from "solid-js";
import { formatUiError } from "../../../lib/format-error.ts";

export function WikiRead(props: {
  on?: unknown;
  fallback?: JSX.Element;
  errorClass?: string;
  children?: JSX.Element;
}) {
  return (
    <Errored
      fallback={(error) =>
        props.errorClass ? <div class={props.errorClass}>{formatUiError(error())}</div> : undefined
      }
    >
      <Loading on={props.on} fallback={props.fallback}>
        {props.children}
      </Loading>
    </Errored>
  );
}

export function formatCompactDateTime(
  value: string,
  year: "omit" | "if-different" = "omit",
): string {
  const parsed = parseDateStringTimestampMs(value);
  if (parsed === undefined) {
    return value;
  }
  const date = new Date(parsed);
  return date.toLocaleString([], {
    year:
      year === "if-different" && date.getFullYear() !== new Date().getFullYear()
        ? "numeric"
        : undefined,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function WikiEmpty(props: { message: string; hint?: string; children?: JSX.Element }) {
  return (
    <div class="dreams-diary__empty">
      {props.children}
      <div class="dreams-diary__empty-text">{props.message}</div>
      <Show when={props.hint}>
        {(hint) => <div class="dreams-diary__empty-hint">{hint()}</div>}
      </Show>
    </div>
  );
}
