import type { JSX } from "@solidjs/web";
import { createMemo, Errored, For, Show } from "solid-js";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../lib/external-link.ts";
import { formatUiError, formatUiErrorDetails, UserFacingError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { Icon } from "./solid/icon.tsx";

/** Plain text whose web addresses open in a new tab. */
export function LinkedText(props: { text: string }) {
  return (
    <For each={props.text.split(/(https:\/\/\S*[^\s.,;:)])/u)}>
      {(part, index) =>
        index() % 2 ? (
          <a href={part} target={EXTERNAL_LINK_TARGET} rel={buildExternalLinkRel()}>
            {part}
          </a>
        ) : (
          part
        )
      }
    </For>
  );
}

export function ErrorDetails(props: { error: unknown; action?: JSX.Element; label?: string }) {
  const detail = createMemo(() => (props.error == null ? "" : formatUiErrorDetails(props.error)));
  return (
    <Show when={detail()} keyed>
      {(message) => (
        <details class="lazy-view-error__details">
          <summary class="lazy-view-error__summary">
            <span>{t("common.showDetails")}</span>
            <Icon name="chevronDown" class="lazy-view-error__chevron" />
          </summary>
          <div class="lazy-view-error__well">
            <code class="lazy-view-error__detail" tabindex={0} aria-label={props.label}>
              {message}
            </code>
            {props.action ? <span class="lazy-view-error__action">{props.action}</span> : undefined}
          </div>
        </details>
      )}
    </Show>
  );
}

export function ConfigError(props: {
  message: string | null | undefined;
  children: (message: string) => JSX.Element;
  fallback?: JSX.Element;
}) {
  function Failure(failure: { message: string }) {
    const readFailure = createMemo(() => {
      throw new UserFacingError(failure.message);
    });
    return (
      <Errored fallback={(error) => props.children(formatUiError(error()))}>
        {readFailure()}
      </Errored>
    );
  }
  return (
    <Show when={props.message} keyed fallback={props.fallback}>
      {(message) => <Failure message={message} />}
    </Show>
  );
}
