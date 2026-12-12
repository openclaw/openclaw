import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { HeaderSearchField } from "./header-search.tsx";
import { Icon } from "./icon.tsx";
import "./search-field.css";

export type SearchFieldProps = {
  label: string;
  placeholder?: string;
  query: string;
  disabled?: boolean;
  autofocus?: boolean;
  clearLabel?: string;
  class?: string;
  inputClass?: string;
  inputProps?: JSX.InputHTMLAttributes<HTMLInputElement>;
  inputRef?: (element: HTMLInputElement) => void;
  onQueryChange: (query: string) => void;
  onInput?: (event: InputEvent) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onClear?: () => void;
};

export function SearchField(props: SearchFieldProps) {
  let input!: HTMLInputElement;
  const clear = () => {
    input.value = "";
    props.onQueryChange("");
    props.onClear?.();
  };
  const focusInput = () => {
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  };
  return (
    <div
      ref={[
        nativeListener("click", (event) => {
          if (!(event.target instanceof Element && event.target.closest("button, input"))) {
            focusInput();
          }
        }),
        nativeListener("keydown", (event: KeyboardEvent) => {
          if (
            event.key === "Escape" &&
            event.target === input &&
            !event.defaultPrevented &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey
          ) {
            input.blur();
          }
        }),
      ]}
      class={["search-field", props.class]}
      data-disabled={props.disabled ? "" : undefined}
    >
      <span class="search-field__icon" aria-hidden="true">
        <Icon name="search" />
      </span>
      <HeaderSearchField
        label={props.label}
        placeholder={props.placeholder ?? props.label}
        query={props.query}
        disabled={props.disabled}
        focus={props.autofocus === true}
        class={props.inputClass ? `search-field__input ${props.inputClass}` : "search-field__input"}
        inputProps={props.inputProps}
        inputRef={(element) => {
          input = element;
          props.inputRef?.(element);
        }}
        onQueryChange={props.onQueryChange}
        onInput={props.onInput}
        onKeyDown={props.onKeyDown}
        onClose={clear}
        ownsEscape={() => input.value !== ""}
      />
      <Show when={props.query && !props.disabled}>
        <button
          type="button"
          class="search-field__clear"
          aria-label={props.clearLabel ?? t("common.clearSearch")}
          onClick={() => {
            clear();
            focusInput();
          }}
        >
          <Icon name="x" />
        </button>
      </Show>
    </div>
  );
}
