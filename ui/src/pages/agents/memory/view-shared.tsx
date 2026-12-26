import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type { JSX } from "@solidjs/web";
import { Errored, Loading, Show } from "solid-js";
import { formatUiError } from "../../../lib/format-error.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";

export function MemoryWikiPanelRead(props: {
  on?: unknown;
  fallback?: JSX.Element;
  errorClass?: string;
  onRetry?: () => void;
  children?: JSX.Element;
}) {
  return (
    <Errored
      fallback={(error) =>
        props.errorClass ? (
          <Show
            when={props.onRetry}
            fallback={<div class={props.errorClass}>{formatUiError(error())}</div>}
          >
            {(retry) => (
              <div class="memory-wiki__error-state">
                <div class={props.errorClass}>{formatUiError(error())}</div>
                <button type="button" class="btn btn--sm" onClick={() => retry()()}>
                  {t("common.retry")}
                </button>
              </div>
            )}
          </Show>
        ) : undefined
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
  return date.toLocaleString(getLocale(), {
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
    <div class="memory-wiki__empty">
      {props.children}
      <div class="memory-wiki__empty-text">{props.message}</div>
      <Show when={props.hint}>{(hint) => <div class="memory-wiki__empty-hint">{hint()}</div>}</Show>
    </div>
  );
}
