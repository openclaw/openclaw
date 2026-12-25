import { For, Show, createMemo } from "solid-js";
import { ElapsedTime } from "../../../components/elapsed-time.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import { registerChatDetailsEnglish } from "../../../i18n/locales/en-chat-details.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { DetailsSubagent as Subagent, DetailsSubagents } from "../chat-details-snapshot.ts";
import {
  isUnfinishedActivity,
  subagentStatusLabel,
  subagentTallyLabel,
} from "../chat-subagent-wait.ts";
import {
  detailsSubagentCollection,
  projectDetailsSubagents,
} from "./chat-details-subagent-projection.ts";
import "./chat-details-subagents.css";
import { SubagentAvatarBadge } from "./chat-subagent-badge.tsx";

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatDetailsEnglish);

export type ChatDetailsSubagentsProps = {
  rows: readonly Subagent[];
  presentation?: DetailsSubagents;
  mobile: boolean;
  collapsed?: boolean;
  onOpenSubagent: (key: string) => void;
  onOpenSubagents: () => void;
};

function SubagentAvatar(props: { row: Subagent; summary?: boolean }) {
  return (
    <SubagentAvatarBadge class="chat-details-subagents__avatar" sessionKey={props.row.key}>
      <Show
        when={!props.summary && (props.row.status === "running" || props.row.status === "done")}
      >
        <span class="chat-details-subagents__badge">
          <Show
            when={props.row.status === "running"}
            fallback={<Icon name="check" class="chat-details-subagents__check" />}
          >
            <span class="chat-details-subagents__spinner" />
          </Show>
        </span>
      </Show>
    </SubagentAvatarBadge>
  );
}

function SubagentRow(props: ChatDetailsSubagentsProps & { row: Subagent }) {
  const nameOverflow = useScrollState(true, false);
  return (
    <div role="listitem">
      <button
        type="button"
        class={[
          "chat-details-subagents__row",
          { "chat-details-subagents__row--finished": !isUnfinishedActivity(props.row) },
        ]}
        data-subagent-session-key={props.row.key}
        aria-label={`${props.row.label} ${subagentStatusLabel(props.row.status)}`}
        onClick={() => props.onOpenSubagent(props.row.key)}
      >
        <SubagentAvatar row={props.row} />
        <span
          class={[
            "chat-details-subagents__name",
            { "text-shimmer": props.row.status === "running" },
          ]}
          ref={nameOverflow}
        >
          {props.row.label}
        </span>
        <span class="chat-details-subagents__status">{subagentStatusLabel(props.row.status)}</span>
        <span class="chat-subagent-activity__elapsed-compact" aria-hidden="true">
          <Show when={props.row.status !== "queued" && props.row.session?.startedAt}>
            {(startedAt) => (
              <ElapsedTime startMs={startedAt()} endMs={props.row.session?.endedAt ?? null} />
            )}
          </Show>
        </span>
        <Show when={props.mobile}>
          <Icon name="chevronRight" class="chat-details-subagents__chevron" />
        </Show>
      </button>
    </div>
  );
}

export function ChatDetailsSubagents(props: ChatDetailsSubagentsProps) {
  const presentation = createMemo(() =>
    props.presentation
      ? detailsSubagentCollection(props.presentation)
      : projectDetailsSubagents(props.rows, props.mobile),
  );
  const summary = () => subagentTallyLabel(presentation().counts);
  return (
    <Show when={presentation().total > 0}>
      <Show
        when={!props.collapsed}
        fallback={
          <span class="chat-details-subagents__collapsed" role="img" aria-label={summary()}>
            <Show when={presentation().counts.some((row) => row.status === "running")}>
              <span class="session-run-spinner" aria-hidden="true" />
            </Show>
            {summary()}
          </span>
        }
      >
        <div class={["chat-details-subagents", { "chat-details-subagents--mobile": props.mobile }]}>
          <Show
            when={presentation().total > (props.mobile ? 3 : 5)}
            fallback={
              <div
                class="chat-details-subagents__list"
                role="list"
                aria-label={t("chat.sessionDetails.subagents")}
              >
                <For each={presentation().rows} keyed={(row) => row.key}>
                  {(row) => <SubagentRow {...props} row={row()} />}
                </For>
              </div>
            }
          >
            <button
              type="button"
              class="chat-details-subagents__row chat-details-subagents__summary"
              onClick={() => props.onOpenSubagents()}
              aria-label={`${t("chat.sessionDetails.allSubagents")}. ${summary()}`}
            >
              <span class="chat-details-subagents__stack" aria-hidden="true">
                <For each={presentation().rows} keyed={(row) => row.key}>
                  {(row) => <SubagentAvatar row={row()} summary />}
                </For>
              </span>
              <span class="chat-details-subagents__counts">
                <For each={presentation().counts} keyed={(entry) => entry.status}>
                  {(entry) => (
                    <span
                      class={[
                        "chat-details-subagents__count",
                        { "text-shimmer": entry().status === "running" },
                      ]}
                      data-status={entry().status}
                    >
                      <span>{entry().count}</span>{" "}
                      <span class="chat-details-subagents__count-label">
                        {subagentStatusLabel(entry().status)}
                      </span>
                    </span>
                  )}
                </For>
              </span>
              <Show when={props.mobile}>
                <Icon name="chevronRight" class="chat-details-subagents__chevron" />
              </Show>
            </button>
          </Show>
        </div>
      </Show>
    </Show>
  );
}
