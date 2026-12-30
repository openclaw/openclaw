import type { JSX } from "@solidjs/web";
import { createSignal, For, Show, useContext } from "solid-js";
import { Icon, type IconName } from "../../components/solid/icon.tsx";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { AccessFocusContext } from "./access-focus.ts";
import type { AccessParams } from "./access-location.ts";
import type { AccessModel } from "./access-model.ts";
import { roleText } from "./access-text.ts";
import { Avatar } from "./people-avatar.tsx";

export function Glyph(props: { name: IconName; large?: boolean }) {
  return (
    <span class={["access-glyph", { "access-glyph--large": props.large }]} aria-hidden="true">
      <Icon name={props.name} />
    </span>
  );
}

export function PersonGlyph(props: { name: string; large?: boolean; invited?: boolean }) {
  return (
    <span
      class={[
        "access-person",
        { "access-person--large": props.large, "access-person--invited": props.invited },
      ]}
      data-tone={
        Array.from(props.name, (char) => char.charCodeAt(0)).reduce((sum, code) => sum + code, 0) %
        4
      }
    >
      <Avatar name={props.name} />
    </span>
  );
}

export function PageLink(props: {
  page: AccessModel;
  params: AccessParams;
  class?: JSX.HTMLAttributes<HTMLAnchorElement>["class"];
  label?: string;
  children: JSX.Element;
}) {
  const focus = useContext(AccessFocusContext);
  return (
    <a
      class={props.class}
      href={props.page.host.pageHref(props.params)}
      ref={(element) => focus.row(JSON.stringify(props.params), element)}
      aria-label={props.label}
      onClick={(event) => handleNavigationClick(event, () => props.page.go(props.params))}
    >
      {props.children}
    </a>
  );
}

export function AccessRow(props: {
  page: AccessModel;
  params: AccessParams;
  selected?: boolean;
  preview?: boolean;
  icon: JSX.Element;
  title: string;
  detail?: string;
  problem?: boolean;
  badge?: string;
}) {
  const focus = useContext(AccessFocusContext);
  return (
    <li>
      <a
        class={[
          "settings-row settings-row--nav access-row",
          { "access-row--preview": props.selected && props.preview },
        ]}
        href={props.page.host.pageHref(props.params)}
        ref={(element) => focus.row(JSON.stringify(props.params), element)}
        aria-current={props.selected && !props.preview ? "true" : undefined}
        onClick={(event) => handleNavigationClick(event, () => props.page.go(props.params))}
      >
        {props.icon}
        <span class="settings-row__text">
          <span class="settings-row__title">{props.title}</span>
          <Show when={props.detail}>
            <span class={["settings-row__desc", { "access-row__problem": props.problem }]}>
              {props.detail}
            </span>
          </Show>
        </span>
        <Show when={props.badge}>
          <span class="chip chip-ok">{props.badge}</span>
        </Show>
        <span class="settings-row__chevron">
          <Icon name="chevronRight" />
        </span>
      </a>
    </li>
  );
}

export function Section(props: { title?: string; action?: JSX.Element; children: JSX.Element }) {
  return (
    <section class="access-section" aria-label={props.title}>
      <Show when={props.title}>
        <div class="access-section__header">
          <h2 class="settings-section__heading">{props.title}</h2>
          {props.action}
        </div>
      </Show>
      {props.children}
    </section>
  );
}

export function Facts(props: { rows: readonly (readonly [string, JSX.Element] | undefined)[] }) {
  return (
    <dl class="settings-group access-facts">
      <For each={props.rows.filter((row) => row !== undefined)} keyed={(row) => row[0]}>
        {(row) => (
          <div class="settings-row access-facts__row">
            <dt>{row()[0]}</dt>
            <dd>{row()[1]}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}

const CHOICE = "\u0000";

export function ChoiceText(props: {
  text: string;
  choices: Record<string, string>;
  params?: Record<string, string>;
}) {
  const parts = () => {
    const marked = Object.entries(props.choices).map(([name, label]) => [
      name,
      `${CHOICE}${label}${CHOICE}`,
    ]);
    return roleText(props.text, { ...props.params, ...Object.fromEntries(marked) }).split(CHOICE);
  };
  return (
    <For each={parts()} keyed={false}>
      {(part, index) => (index % 2 ? <strong>{part()}</strong> : <>{part()}</>)}
    </For>
  );
}

export function CheckRunningLink() {
  return (
    <a
      href="https://docs.openclaw.ai/cli/id#after-you-remove-a-device"
      target="_blank"
      rel="noreferrer"
    >
      {roleText("checkRunning")}
    </a>
  );
}

export function ConfirmAction(props: {
  page: AccessModel;
  id: string;
  label: string;
  question: string;
  confirmLabel: string;
  cancelLabel?: string;
  effect: JSX.Element;
  onConfirm: () => void;
}) {
  const [asked, setAsked] = createSignal("");
  const key = () => `${props.page.version()}:${props.id}`;
  const effectId = () => `access-effect-${props.id.replace(/[^\w-]/gu, "-")}`;
  let trigger: HTMLButtonElement | undefined;
  const cancel = () => {
    setAsked("");
    queueMicrotask(() => trigger && focusProgrammatically(trigger));
  };
  return (
    <div class="access-action">
      <Show
        when={asked() === key()}
        fallback={
          <button
            ref={(element) => (trigger = element)}
            type="button"
            class="btn danger access-action__button"
            aria-describedby={effectId()}
            disabled={props.page.disabled()}
            onClick={() => setAsked(key())}
          >
            {props.label}
          </button>
        }
      >
        <div
          class="access-action__confirm"
          role="group"
          aria-label={props.question}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancel();
            }
          }}
        >
          <strong>{props.question}</strong>
          <div class="access-action__buttons">
            <button
              ref={(element) => queueMicrotask(() => focusProgrammatically(element))}
              type="button"
              class="btn"
              onClick={cancel}
            >
              {props.cancelLabel ?? roleText("cancel")}
            </button>
            <button
              type="button"
              class="btn danger"
              aria-describedby={effectId()}
              disabled={props.page.disabled()}
              onClick={() => props.onConfirm()}
            >
              {props.confirmLabel}
            </button>
          </div>
        </div>
      </Show>
      <div class="access-note" id={effectId()}>
        {props.effect}
      </div>
    </div>
  );
}
