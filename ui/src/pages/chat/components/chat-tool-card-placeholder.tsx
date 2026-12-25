import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { Errored, Loading, Show, createMemo } from "solid-js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { resolveToolCallInput } from "../../../lib/chat/tool-call-input.ts";
import { resolveToolCardOutcome } from "../../../lib/chat/tool-cards.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { addressedSession } from "../chat-spawned-subagent.ts";
import { DiffStatChips } from "./chat-diff-stat.solid.tsx";
import { LoadingToolRow, ToolIcon } from "./chat-tool-card-chrome.tsx";
import type { ToolCardProps } from "./chat-tool-card-types.ts";
import { createToolOperationCopy } from "./chat-tool-operation-copy-loader.ts";
import { ToolOutcomeSummary } from "./chat-tool-outcome-summary.solid.tsx";
import { resolveToolRowVerb } from "./chat-tool-row-presentation.ts";

export function ToolCardRowPlaceholder(props: {
  card: ToolCardProps["card"];
  options: Pick<
    ToolCardProps["options"],
    "runActive" | "pluginToolIcons" | "subagents" | "activityCards"
  > & { expanded?: boolean };
}) {
  const operationCopy = createToolOperationCopy();
  const display = () => resolveToolDisplayIdentity(unwrapToolCallForDisplay(props.card).name);
  const input = createMemo(() => {
    const call = unwrapToolCallForDisplay(props.card);
    return resolveToolCallInput(call.name, asNullableRecord(call.args));
  });
  const outcome = () => resolveToolCardOutcome(props.card, props.options.runActive);
  const verb = () => resolveToolRowVerb(input(), outcome());
  const stat = () =>
    outcome() === "running" && (input().kind === "edit" || input().kind === "write")
      ? props.card.liveDiffStat
      : undefined;
  const activityCards = () => props.options.activityCards ?? [props.card];
  const running = () =>
    activityCards().some(
      (item) => resolveToolCardOutcome(item, props.options.runActive) === "running",
    );
  return (
    <LoadingToolRow
      iconLabel={display().name}
      running={running()}
      icon={
        <ToolIcon
          name={display().icon}
          tool={{ toolName: display().name, pluginToolIcons: props.options.pluginToolIcons }}
        />
      }
      outcome={
        <Show when={!props.options.expanded}>
          <ToolOutcomeSummary card={props.card} />
        </Show>
      }
    >
      <Show
        when={verb() && input().path}
        fallback={
          <span class={["chat-tool-msg-summary__label", { "text-shimmer": running() }]}>
            {}
            <Loading on={props.card}>
              <Errored fallback={() => null}>
                {operationCopy.label(
                  props.card,
                  outcome(),
                  addressedSession(
                    props.card,
                    props.options.subagents?.subagentSessions,
                    props.options.subagents?.recordedStopNames,
                  ),
                )}
              </Errored>
            </Loading>
          </span>
        }
      >
        <span class={["chat-tool-row__verb", { "text-shimmer": running() }]}>{verb()}</span>
        <span class="chat-tool-row__target">{pathDisplayName(input().path!)}</span>
        <Show when={stat()}>{(value) => <DiffStatChips stat={value()} />}</Show>
      </Show>
    </LoadingToolRow>
  );
}
