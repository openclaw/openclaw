import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { iconData } from "../../../components/icon-data.ts";
import { Icon, type IconName } from "../../../components/solid/icon.tsx";
import type { PluginToolIcons } from "../chat-tool-icon-controller.ts";
import type { ActivityOperationProps } from "./chat-message-bubble-options.ts";

export function openToolRows(
  groups: ActivityOperationProps["group"][],
  { options, contexts }: Pick<ActivityOperationProps, "options" | "contexts">,
) {
  const rows = [...groups];
  for (const { card, children } of rows) {
    options.pluginToolIcons?.get(unwrapToolCallForDisplay(card).name);
    if (children.length && options.isToolExpanded?.(contexts.get(card)!.disclosureId, card)) {
      rows.push(...children);
    }
  }
}

const TOOL_ICON_CLASSES: Partial<Record<IconName, string>> = {
  pencil: "chat-tool-icon--diagonal",
  penLine: "chat-tool-icon--diagonal",
  key: "chat-tool-icon--diagonal",
  wrench: "chat-tool-icon--diagonal",
  paperclip: "chat-tool-icon--diagonal",
};

export function syncToolDisclosureOverflow(event: Event, content: HTMLElement | undefined): void {
  const disclosure = event.currentTarget;
  if (!(disclosure instanceof HTMLElement)) {
    return;
  }
  disclosure.classList.toggle(
    "chat-tool-disclosure--overflowing",
    Boolean(content && content.scrollWidth > content.clientWidth),
  );
}

export function ToolIcon(props: {
  name: string;
  tool?: { toolName: string; pluginToolIcons?: PluginToolIcons };
}) {
  const activityIcon = () => props.tool?.pluginToolIcons?.get(props.tool.toolName, "cached");
  const fallbackIcon = () => {
    // SAFETY: Own icon-data keys are the IconName union; unknown names use its puzzle entry.
    return (Object.hasOwn(iconData, props.name) ? props.name : "puzzle") as IconName;
  };
  return (
    <Show
      when={activityIcon()}
      fallback={<Icon name={fallbackIcon()} class={TOOL_ICON_CLASSES[fallbackIcon()]} />}
    >
      {(icon) => (
        <Show
          when={icon().branding}
          fallback={
            <span
              class="chat-tool-activity-icon"
              aria-hidden="true"
              style={{ "mask-image": `url("${icon().url}")` }}
            >
              <img hidden src={icon().url} alt="" onError={() => icon().onError()} />
            </span>
          }
        >
          <img
            class="chat-tool-brand-icon"
            src={icon().url}
            alt=""
            aria-hidden="true"
            onError={() => icon().onError()}
          />
        </Show>
      )}
    </Show>
  );
}

export function ChatToolIcon(
  props: {
    name: string;
    tool?: { toolName: string; pluginToolIcons?: PluginToolIcons };
  } & JSX.HTMLAttributes<HTMLElement>,
) {
  const attributes = omit(props, "name", "tool", "children");
  return (
    <openclaw-chat-tool-icon {...attributes}>
      <ToolIcon name={props.name} tool={props.tool} />
    </openclaw-chat-tool-icon>
  );
}

export function LoadingToolRow(props: {
  icon: JSX.Element;
  iconLabel?: string;
  running?: boolean;
  outcome?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <button
      class={[
        "chat-inline-disclosure chat-tool-msg-summary",
        { "chat-tool-row": props.running !== undefined, "chat-tool-row--running": props.running },
      ]}
      type="button"
      disabled
      aria-busy="true"
    >
      <span
        class="chat-tool-msg-summary__icon"
        role={props.iconLabel ? "img" : undefined}
        aria-label={props.iconLabel}
        title={props.iconLabel}
      >
        {props.icon}
      </span>
      <span class="chat-tool-disclosure__content">{props.children}</span>
      {props.outcome}
      <span class="chat-tool-row__chevron" aria-hidden="true">
        <Icon name="chevronRight" />
      </span>
    </button>
  );
}
