import { createMemo, Show } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import { Icon } from "./solid/icon.tsx";
import "./tooltip.ts";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const maskedLine = (line: string) => "*".repeat(Array.from(graphemeSegmenter.segment(line)).length);
const maskedValue = (value: string, multiline: boolean) =>
  multiline
    ? value
        .split("\n")
        .map((line) => maskedLine(line.replace(/\r$/u, "")))
        .join("\n")
    : maskedLine(value);

type SensitiveInputCommonProps = {
  id: string;
  name?: string;
  value: string;
  revealed: boolean;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  label?: string;
  autofocus?: boolean;
  class?: string;
  inputClass?: string;
  onInput: (value: string) => void;
  onToggle: () => void;
};

type SensitiveInputProps =
  | (SensitiveInputCommonProps & {
      multiline?: false;
      inputRef?: (element: HTMLInputElement) => void;
    })
  | (SensitiveInputCommonProps & {
      multiline: true;
      inputRef?: (element: HTMLTextAreaElement) => void;
    });

export function SensitiveInput(props: SensitiveInputProps) {
  let maskText: HTMLSpanElement | undefined;
  const value = createMemo(() => props.value);
  const visibilityLabel = () =>
    t(props.revealed ? "configForm.hideValue" : "configForm.revealValue");
  const syncMask = (input: HTMLInputElement | HTMLTextAreaElement) => {
    if (maskText) {
      maskText.textContent = props.revealed
        ? ""
        : maskedValue(input.value, Boolean(props.multiline));
      maskText.style.transform = props.multiline
        ? `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`
        : `translateX(${-input.scrollLeft}px)`;
    }
  };
  return (
    <span
      class={[
        "oc-sensitive-input",
        { "oc-sensitive-input--multiline": props.multiline },
        props.class,
      ]}
      data-sensitive-input
      data-sensitive-mask-ready="true"
      data-revealed={String(props.revealed)}
    >
      <span
        class="oc-sensitive-mask"
        aria-hidden="true"
        data-sensitive-mask
        hidden={props.revealed}
      >
        <span
          ref={(element) => {
            maskText = element;
          }}
          data-sensitive-mask-text
        >
          {props.revealed ? "" : maskedValue(value(), Boolean(props.multiline))}
        </span>
      </span>
      <Show
        when={props.multiline}
        fallback={
          <input
            ref={(element) => {
              if (!props.multiline) {
                props.inputRef?.(element);
              }
            }}
            id={props.id}
            class={["input", props.inputClass]}
            name={props.name ?? "wizard-text"}
            type={props.revealed ? "text" : "password"}
            autocomplete="off"
            spellcheck="false"
            autofocus={props.autofocus}
            data-1p-ignore=""
            placeholder={props.placeholder ?? ""}
            value={value()}
            disabled={props.disabled}
            aria-invalid={props.invalid ? "true" : undefined}
            aria-describedby={props.describedBy}
            aria-label={props.label}
            data-sensitive-value
            onInput={(event) => {
              syncMask(event.currentTarget);
              props.onInput(event.currentTarget.value);
            }}
            onChange={(event) => syncMask(event.currentTarget)}
            onFocus={(event) => syncMask(event.currentTarget)}
            onScroll={(event) => syncMask(event.currentTarget)}
          />
        }
      >
        <textarea
          ref={(element) => {
            if (props.multiline) {
              props.inputRef?.(element);
            }
          }}
          id={props.id}
          class={["input", props.inputClass]}
          name={props.name ?? "wizard-text"}
          autocomplete="off"
          spellcheck="false"
          autofocus={props.autofocus}
          data-1p-ignore=""
          placeholder={props.placeholder ?? ""}
          value={value()}
          disabled={props.disabled}
          aria-invalid={props.invalid ? "true" : undefined}
          aria-describedby={props.describedBy}
          aria-label={props.label}
          data-sensitive-value
          onInput={(event) => {
            syncMask(event.currentTarget);
            props.onInput(event.currentTarget.value);
          }}
          onChange={(event) => syncMask(event.currentTarget)}
          onFocus={(event) => syncMask(event.currentTarget)}
          onScroll={(event) => syncMask(event.currentTarget)}
        />
      </Show>
      <button
        type="button"
        class="oc-sensitive-toggle"
        aria-label={visibilityLabel()}
        aria-controls={props.id}
        aria-pressed={props.revealed ? "true" : "false"}
        data-sensitive-icon={props.revealed ? "eye-off" : "eye"}
        disabled={props.disabled}
        onClick={() => props.onToggle()}
      >
        <Icon name={props.revealed ? "eyeOff" : "eye"} />
      </button>
    </span>
  );
}
