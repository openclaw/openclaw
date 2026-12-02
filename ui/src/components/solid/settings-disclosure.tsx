import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import { IconButton } from "./icon-button.tsx";
import { Icon } from "./icon.tsx";
import { SettingsRow, type SettingsRowIdentity } from "./settings-ui.tsx";

/**
 * One disclosure for settings: a row that opens to more rows in the same group.
 * `nested` indents subrows inside a surrounding group; `quiet` also mutes the summary.
 * `sections` opens whole settings sections below the row, since a group can't hold other groups.
 */
export function SettingsDisclosure(
  props: SettingsRowIdentity & {
    /** Anchor of the whole disclosure, for links that name the block rather than its row. */
    id?: string;
    class?: string;
    summaryClass?: string;
    control?: JSX.Element;
    onSummaryClick?: JSX.EventHandler<HTMLElement, MouseEvent>;
    title: JSX.Element;
    description?: JSX.Element;
    open?: boolean;
    quiet?: boolean;
    nested?: boolean;
    sections?: boolean;
    onToggle?: JSX.EventHandler<HTMLDetailsElement, Event>;
    children?: JSX.Element;
  },
) {
  const nested = () => props.quiet || props.nested;
  return (
    <details
      id={props.id}
      class={[
        "settings-disclosure",
        { "settings-group": !nested() && !props.sections },
        props.class,
      ]}
      open={props.open}
      onToggle={(event) => props.onToggle?.(event)}
    >
      <summary
        id={props.setting}
        data-settings-info={props.info ? "" : undefined}
        onClick={(event) => props.onSummaryClick?.(event)}
        class={[
          "settings-row settings-row--nav settings-disclosure__summary",
          { "settings-group": props.sections },
          props.summaryClass,
        ]}
      >
        <div class="settings-row__text">
          <span
            id={props.setting && `${props.setting}-title`}
            class={props.quiet ? "settings-row__desc" : "settings-row__title"}
          >
            {props.title}
          </span>
          <Show when={props.description}>
            <span class="settings-row__desc">{props.description}</span>
          </Show>
        </div>
        <div class="settings-row__control">
          {props.control}
          <span class="settings-row__chevron settings-disclosure__chevron">
            <Icon name="chevronRight" />
          </span>
        </div>
      </summary>
      {props.sections ? (
        <div class="settings-stack settings-disclosure__sections">{props.children}</div>
      ) : nested() ? (
        <div class="settings-subrows">{props.children}</div>
      ) : (
        props.children
      )}
    </details>
  );
}

/**
 * A row whose details belong to it, such as an account and its connection facts. The chevron
 * sits after the row's action and opens indented rows under it, so the details need no row
 * of their own.
 */
export function SettingsDetailsRow(
  props: SettingsRowIdentity & {
    title: JSX.Element;
    description?: JSX.Element;
    control?: JSX.Element;
    /** Names the chevron for assistive tech, for example "Connection details". */
    detailsLabel: string;
    /** False hides the chevron while there is nothing to show. */
    hasDetails?: boolean;
    children?: JSX.Element;
  },
) {
  const [open, setOpen] = createSignal(false, { ownedWrite: true });
  const available = () => props.hasDetails !== false;
  return (
    <>
      <SettingsRow
        setting={props.setting}
        info={props.info}
        title={props.title}
        description={props.description}
        control={
          <>
            {props.control}
            <Show when={available()}>
              <IconButton
                size={28}
                glyph="row"
                class="settings-details-toggle"
                icon="chevronRight"
                label={props.detailsLabel}
                tooltip={false}
                aria-expanded={open() ? "true" : "false"}
                onClick={() => setOpen(!open())}
              />
            </Show>
          </>
        }
      />
      <Show when={available() && open()}>
        <div class="settings-subrows">{props.children}</div>
      </Show>
    </>
  );
}
