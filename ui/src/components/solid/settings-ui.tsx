import { dynamic, type JSX } from "@solidjs/web";
import { children, For, onSettled, Show } from "solid-js";
import type { ControlUiSettingId } from "../../../../src/shared/control-ui-settings/index.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import type { ConfigSettingPath } from "../../lib/config-setting-id.ts";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../../lib/external-link.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { PluginSettingId } from "../../plugins/plugin-setting-id.ts";
import { Icon } from "./icon.tsx";
import type { SettingsSegmentedProps, SettingsToggleControl } from "./settings-ui.types.ts";
import { Switch } from "./switch.tsx";
import "../tooltip.ts";

export type { SettingsSegmentedProps, SettingsToggleControl } from "./settings-ui.types.ts";

let radioId = 0;
const nextSettingsRadioName = () => `settings-radio-${++radioId}`;

type SettingsStatusKind = "ok" | "warn" | "danger" | "accent" | "running" | "muted";
const CARAPACE_STATUS_CLASS: Record<SettingsStatusKind, string> = {
  accent: "oc-status-info",
  running: "oc-status-info",
  danger: "oc-status-error",
  muted: "",
  ok: "oc-status-success",
  warn: "oc-status-warning",
};

export function RetryAction(props: {
  onRetry: () => void;
  label?: string;
  class?: string;
  type?: "button" | "submit" | "reset";
  disabled?: boolean;
}) {
  return (
    <button
      class={props.class ?? "btn btn--sm"}
      type={props.type}
      disabled={props.disabled}
      onClick={() => props.onRetry()}
    >
      {props.label ?? t("common.retry")}
    </button>
  );
}

/**
 * A hand-built row's ID from the shared list, a config path from the generic form, or an ID a
 * plugin's manifest declares for its Settings view.
 */
export type SettingIdentifier = ControlUiSettingId | ConfigSettingPath | PluginSettingId;

/**
 * Every row on a Settings page says what it is; `scripts/check-control-ui-setting-ids.mts`
 * enforces it there. Rows elsewhere, such as chat menus, may leave both unset.
 */
export type SettingsRowIdentity = {
  /** The setting the row edits. A link to it opens the page and marks the row. */
  setting?: SettingIdentifier;
  /** The row shows a fact, a status or an action, not a setting. */
  info?: true;
};

type SettingsRowProps = SettingsRowIdentity & {
  title: JSX.Element;
  description?: JSX.Element;
  descriptionId?: string;
  override?: JSX.Element;
  control?: JSX.Element;
  /** Preserve the control box while an initial read has no accepted value. */
  controlPending?: boolean;
  carapace?: boolean;
  stacked?: boolean;
  stackedOnNarrow?: boolean;
  nested?: boolean;
};

export function SettingsPage(props: {
  children?: JSX.Element;
  wide?: boolean;
  carapace?: boolean;
  busy?: boolean;
}) {
  return (
    <ShellLayoutBoundary traits={{ settingsPage: true, settingsWide: props.wide }}>
      <div
        aria-busy={props.busy ? "true" : undefined}
        class={[
          "settings-page",
          { "settings-page--wide": props.wide, "oc-app-surface": props.carapace },
        ]}
      >
        {props.children}
      </div>
    </ShellLayoutBoundary>
  );
}

export function DocsLink(props: { url: string; children: JSX.Element }) {
  return (
    <a href={props.url} target={EXTERNAL_LINK_TARGET} rel={buildExternalLinkRel()}>
      {props.children}
    </a>
  );
}

export function LearnMoreLink(props: { url: string }) {
  return (
    <a
      class="learn-more-link"
      href={props.url}
      target={EXTERNAL_LINK_TARGET}
      rel={buildExternalLinkRel()}
    >
      {t("common.learnMore")}
    </a>
  );
}

export function SettingsPageHeader(props: {
  registerHeading?: (heading: HTMLHeadingElement) => () => void;
  title: JSX.Element;
  subtitle?: JSX.Element;
  actions?: JSX.Element;
  /** Keep title and subtitle together below floating shell chrome. */
  stacked?: boolean;
}) {
  let heading!: HTMLHeadingElement;
  // Resolve once: actions may own a portal, which a second read would mount again.
  const actions = children(() => props.actions);
  const subtitle = children(() => props.subtitle);
  onSettled(() => props.registerHeading?.(heading));
  return (
    <ShellLayoutBoundary traits={{ toolbarHeader: !props.stacked }}>
      <section
        class={[
          "content-header content-header--settings",
          {
            "content-header--stacked": props.stacked,
            "content-header--intro": Boolean(subtitle()),
          },
        ]}
      >
        <div>
          <h1 class="page-title" ref={(element) => (heading = element)}>
            {props.title}
          </h1>
          <Show when={subtitle()}>
            <div class="page-subtitle">{subtitle()}</div>
          </Show>
        </div>
        <Show when={actions()}>
          <div class="page-header-actions">{actions()}</div>
        </Show>
      </section>
    </ShellLayoutBoundary>
  );
}

type SettingsSectionHeaderProps = {
  title?: JSX.Element;
  description?: JSX.Element;
  actions?: JSX.Element;
  count?: number;
  carapace?: boolean;
};

export function SettingsSectionHeader(props: SettingsSectionHeaderProps) {
  return (
    <Show when={props.title || props.description || props.actions}>
      <div class={["settings-section__header", { "oc-settings-section-header": props.carapace }]}>
        <Show when={props.title || props.description}>
          <div
            class={["settings-section__copy", { "oc-settings-section-heading": props.carapace }]}
          >
            <Show when={props.title}>
              <h2
                class={[
                  "settings-section__heading",
                  { "oc-settings-section-title": props.carapace },
                ]}
              >
                {props.title}
                <Show when={props.count !== undefined}>
                  {" "}
                  <span class="settings-count">{props.count}</span>
                </Show>
              </h2>
            </Show>
            <Show when={props.description}>
              <p class="settings-section__desc">{props.description}</p>
            </Show>
          </div>
        </Show>
        <Show when={props.actions}>
          <div class="settings-section__actions">{props.actions}</div>
        </Show>
      </div>
    </Show>
  );
}

export function SettingsSection(
  props: SettingsSectionHeaderProps & {
    notice?: JSX.Element;
    danger?: boolean;
    children?: JSX.Element;
  },
) {
  return (
    <section class={["settings-section", { "oc-settings-section": props.carapace }]}>
      <SettingsSectionHeader {...props} />
      {props.notice}
      <SettingsGroup carapace={props.carapace}>{props.children}</SettingsGroup>
    </section>
  );
}

export function SettingsSummary(props: { items: ReadonlyArray<{ label: string; value: number }> }) {
  return (
    <dl class="settings-summary">
      <For each={props.items}>
        {(item) => (
          <div class="settings-group settings-summary__tile">
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}

export function SettingsGroup(props: { children?: JSX.Element; carapace?: boolean }) {
  return (
    <div class={["settings-group", { "oc-settings-group": props.carapace }]}>{props.children}</div>
  );
}

function SettingsRowText(
  props: Pick<
    SettingsRowProps,
    "title" | "description" | "descriptionId" | "override" | "carapace"
  > & {
    id?: string;
  },
) {
  return (
    <div class={["settings-row__text", { "oc-settings-row-content": props.carapace }]}>
      <span
        id={props.id}
        class={["settings-row__title", { "oc-settings-row-title": props.carapace }]}
      >
        {props.title}
      </span>
      <Show when={props.description}>
        <span
          id={props.descriptionId}
          class={["settings-row__desc", { "oc-settings-row-description": props.carapace }]}
        >
          {props.description}
        </span>
      </Show>
      <Show when={props.override}>
        <span class="settings-row__desc config-field__override">{props.override}</span>
      </Show>
    </div>
  );
}

export function SettingsRow(props: SettingsRowProps & { role?: "alert" | "status" }) {
  const control = children(() => props.control);
  return (
    <div
      class={[
        "settings-row",
        {
          "settings-row--stacked": props.stacked,
          "settings-row--stacked-on-narrow": props.stackedOnNarrow,
          "settings-row--nested": props.nested,
          "oc-settings-row": props.carapace,
          "oc-settings-row-stacked": props.carapace && props.stacked,
        },
      ]}
      id={props.setting}
      data-settings-info={props.info ? "" : undefined}
      role={props.role}
    >
      <SettingsRowText
        id={props.setting && `${props.setting}-title`}
        title={props.title}
        description={props.description}
        descriptionId={props.descriptionId}
        override={props.override}
        carapace={props.carapace}
      />
      <Show when={control() !== undefined && control() !== null && control() !== false}>
        <div
          class={[
            "settings-row__control",
            {
              "oc-settings-row-control": props.carapace,
              "settings-row__control--pending": props.controlPending,
              skeleton: props.controlPending,
            },
          ]}
          aria-busy={props.controlPending ? "true" : undefined}
          inert={props.controlPending}
        >
          {control()}
        </div>
      </Show>
    </div>
  );
}

export function SettingsNavRow(
  props: Omit<SettingsRowProps, "stacked" | "stackedOnNarrow"> & {
    href?: string;
    onClick: () => void;
  },
) {
  const Row = dynamic(() => (props.href ? "a" : "button"));
  return (
    <Row
      type={props.href ? undefined : "button"}
      href={props.href}
      class="settings-row settings-row--nav"
      id={props.setting}
      data-settings-info={props.info ? "" : undefined}
      onClick={(event: MouseEvent) =>
        props.href ? handleNavigationClick(event, props.onClick) : props.onClick()
      }
    >
      <SettingsRowText
        id={props.setting && `${props.setting}-title`}
        title={props.title}
        description={props.description}
      />
      <div class="settings-row__control">
        {props.control}
        <span class="settings-row__chevron">
          <Icon name="chevronRight" />
        </span>
      </div>
    </Row>
  );
}

export function SettingsToggleRow(
  props: SettingsToggleControl &
    SettingsRowIdentity & {
      icon?: JSX.Element;
      title: JSX.Element;
      ariaLabel?: JSX.Element;
      description?: JSX.Element;
      descriptionId?: string;
      override?: JSX.Element;
      /** Secondary actions beside the switch, such as opening related settings. */
      actions?: JSX.Element;
      controlClass?: string;
    },
) {
  const generatedTitleId = nextSettingsRadioName();
  const titleId = () => (props.setting ? `${props.setting}-title` : generatedTitleId);
  let input: HTMLInputElement | undefined;
  return (
    <div
      id={props.setting}
      data-settings-info={props.info ? "" : undefined}
      class="settings-row settings-row--toggle"
      onClick={(event) => {
        // Links, buttons, help popovers, reset actions, and fields own their clicks; plain row areas toggle the input.
        if (
          event.target instanceof Element &&
          event.target.closest(
            ".settings-toggle, a, button, input, select, textarea, .config-field-help, .settings-row__desc-action, .config-field__override, openclaw-tooltip, [role='dialog']",
          )
        ) {
          return;
        }
        if (!input || input.matches(":disabled") || props.disabled || props.saving) {
          return;
        }
        input.click();
      }}
    >
      {props.icon}
      <SettingsRowText
        id={titleId()}
        title={props.title}
        description={props.description}
        descriptionId={props.descriptionId}
        override={props.override}
      />
      <div class={["settings-row__control", props.controlClass]}>
        {props.actions}
        <Switch
          {...props}
          ariaLabel={undefined}
          ariaDescribedBy={props.description ? props.descriptionId : undefined}
          inputRef={(element) => (input = element)}
          label={props.ariaLabel}
          ariaLabelledBy={props.ariaLabel == null ? titleId() : undefined}
        />
      </div>
    </div>
  );
}

export function SettingsSegmented<T extends string>(props: SettingsSegmentedProps<T, JSX.Element>) {
  const name = nextSettingsRadioName();
  const inputs = new Map<string, HTMLInputElement>();
  const radios = () => props.options.flatMap((option) => inputs.get(option.value) ?? []);
  return (
    <Show
      when={props.mode === "buttons"}
      fallback={
        <div
          class={["settings-segmented", props.class]}
          role="radiogroup"
          aria-label={props.ariaLabel}
          aria-required={props.mode !== "buttons" && props.ariaRequired ? "true" : undefined}
          aria-describedby={props.descriptionId}
          aria-orientation="horizontal"
        >
          <For each={props.options} keyed={(option) => option.value}>
            {(option) => {
              let inputElement: HTMLInputElement;
              onSettled(() => {
                const initialValue = option().value;
                inputs.set(initialValue, inputElement);
                props.inputRef?.(initialValue, inputElement);
                return () => inputs.delete(initialValue);
              });
              return (
                <label
                  class={[
                    "settings-segmented__btn",
                    { "settings-segmented__btn--active": option().value === props.value },
                  ]}
                  title={option().title}
                  data-test-id={option().testId}
                >
                  <input
                    ref={(element) => (inputElement = element)}
                    class="settings-segmented__input"
                    type="radio"
                    name={name}
                    value={option().value}
                    checked={option().value === props.value}
                    disabled={props.disabled || option().disabled}
                    aria-disabled={props.saving ? "true" : undefined}
                    aria-label={option().ariaLabel}
                    onClick={(event) => {
                      const input = event.currentTarget;
                      if (props.disabled || props.saving) {
                        // Busy radios keep focus (aria-disabled), so cancel the native selection.
                        event.preventDefault();
                        return;
                      }
                      if (props.mode === "buttons" || input.matches(":disabled")) {
                        return;
                      }
                      if (option().value === props.value) {
                        props.onReselect?.(
                          option().value,
                          input.closest<HTMLElement>(".settings-segmented__btn") ?? input,
                        );
                      }
                    }}
                    onChange={(event) => {
                      const input = event.currentTarget;
                      if (props.mode === "buttons" || !input.checked) {
                        return;
                      }
                      if (
                        props.disabled ||
                        props.saving ||
                        input.matches(":disabled") ||
                        props.onChange(
                          option().value,
                          input.closest<HTMLElement>(".settings-segmented__btn") ?? input,
                        ) === false
                      ) {
                        for (const radio of radios()) {
                          radio.checked = radio.value === props.value;
                        }
                      }
                    }}
                    onKeyDown={(event) => {
                      const input = event.currentTarget;
                      const group = input.closest('[role="radiogroup"]');
                      if (!group || input.matches(":disabled")) {
                        return;
                      }
                      const rtl = getComputedStyle(group).direction === "rtl";
                      let step: number;
                      switch (event.key) {
                        case "ArrowRight":
                          step = rtl ? -1 : 1;
                          break;
                        case "ArrowLeft":
                          step = rtl ? 1 : -1;
                          break;
                        case "ArrowDown":
                          step = 1;
                          break;
                        case "ArrowUp":
                          step = -1;
                          break;
                        default:
                          return;
                      }
                      event.preventDefault();
                      if (props.disabled || props.saving) {
                        return;
                      }
                      const enabled = radios().filter((radio) => !radio.matches(":disabled"));
                      const index = enabled.indexOf(input);
                      const next = enabled[(index + step + enabled.length) % enabled.length];
                      next?.focus();
                      next?.click();
                    }}
                  />
                  {option().label}
                </label>
              );
            }}
          </For>
        </div>
      }
    >
      <SettingsSegmentedButtons {...props} />
    </Show>
  );
}

function SettingsSegmentedButtons<T extends string>(props: SettingsSegmentedProps<T, JSX.Element>) {
  return (
    <div
      class={["settings-segmented", props.class]}
      role={props.ariaLabel ? "group" : undefined}
      aria-label={props.ariaLabel}
    >
      <For each={props.options} keyed={(option) => option.value}>
        {(option) => (
          <button
            type="button"
            class={[
              "settings-segmented__btn",
              { "settings-segmented__btn--active": option().value === props.value },
            ]}
            aria-pressed={option().value === props.value ? "true" : "false"}
            aria-label={option().ariaLabel}
            data-compact-label={option().compactLabel}
            data-test-id={option().testId}
            title={option().title}
            disabled={props.disabled || option().disabled}
            aria-disabled={props.saving ? "true" : undefined}
            onClick={(event) => {
              if (props.mode !== "buttons" || props.disabled || props.saving) {
                return;
              }
              props.onClick?.(event, option().value);
              if (event.defaultPrevented || option().disabled) {
                return;
              }
              if (option().value === props.value) {
                props.onReselect?.(option().value);
              } else {
                props.onChange(option().value);
              }
            }}
          >
            {option().label}
          </button>
        )}
      </For>
    </div>
  );
}

export function SettingsStatus(props: {
  kind: SettingsStatusKind;
  label: JSX.Element;
  dot?: boolean;
  carapace?: boolean;
}) {
  return (
    <span
      class={[
        "settings-status",
        props.kind === "muted" ? undefined : `settings-status--${props.kind}`,
        props.carapace ? `oc-status ${CARAPACE_STATUS_CLASS[props.kind]}` : undefined,
      ]}
    >
      <Show when={props.dot !== false}>
        <span class={["settings-status__dot", { "oc-status-indicator": props.carapace }]} />
      </Show>
      <span class={{ "oc-status-label": props.carapace }}>{props.label}</span>
    </span>
  );
}

export function SettingsValue(props: { value: JSX.Element; mono?: boolean }) {
  return (
    <span class={["settings-row__value", { "settings-row__value--mono": props.mono }]}>
      {props.value}
    </span>
  );
}

export function SettingsEmpty(props: { message: JSX.Element; carapace?: boolean }) {
  return (
    <Show when={props.carapace} fallback={<div class="settings-empty">{props.message}</div>}>
      <div class="settings-empty oc-empty">
        <div class="oc-empty-content">
          <p class="oc-empty-description">{props.message}</p>
        </div>
      </div>
    </Show>
  );
}

/** Says why a surface can't be used here, in the same quiet state as an empty list. */
export function SettingsUnavailable(props: { message: JSX.Element }) {
  return <SettingsEmpty message={<span role="status">{props.message}</span>} />;
}

export function SettingsLoadingSkeleton(props: {
  label?: string;
  rows?: number;
  carapace?: boolean;
}) {
  return (
    <div
      class="settings-loading-skeleton"
      role="status"
      aria-busy="true"
      aria-label={props.label ?? t("common.loading")}
    >
      <div class="settings-loading-skeleton__rows" aria-hidden="true">
        <For each={Array.from({ length: Math.max(1, props.rows ?? 3) }, (_, index) => index)}>
          {(index) => (
            <div
              class={[
                "settings-row settings-loading-skeleton__row",
                { "oc-settings-row": props.carapace },
              ]}
            >
              <div class={["settings-row__text", { "oc-settings-row-content": props.carapace }]}>
                <span
                  class={[
                    "skeleton settings-loading-skeleton__title",
                    { "oc-skeleton-line oc-skeleton-line-short": props.carapace },
                  ]}
                />
                <span
                  class={[
                    "skeleton settings-loading-skeleton__description",
                    { "oc-skeleton-line": props.carapace },
                  ]}
                />
              </div>
              <div class="settings-row__control">
                <span
                  class={[
                    "skeleton settings-loading-skeleton__control",
                    { "settings-loading-skeleton__control--wide": index % 2 === 0 },
                  ]}
                />
              </div>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export function SettingsSecretInput(props: {
  ariaLabel: string;
  value: string;
  placeholder?: string;
  visible: boolean;
  disabled?: boolean;
  toggleLabel: string;
  onInput: (next: string) => void;
  onToggle: () => void;
}) {
  return (
    <span class="settings-secret">
      <input
        class="settings-input"
        type={props.visible ? "text" : "password"}
        aria-label={props.ariaLabel}
        autocomplete="off"
        spellcheck="false"
        value={props.value}
        placeholder={props.placeholder ?? ""}
        disabled={props.disabled}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <button
        type="button"
        class="settings-secret__toggle"
        aria-label={props.toggleLabel}
        aria-pressed={props.visible ? "true" : "false"}
        disabled={props.disabled}
        onClick={() => props.onToggle()}
      >
        <Icon name={props.visible ? "eye" : "eyeOff"} />
      </button>
    </span>
  );
}
