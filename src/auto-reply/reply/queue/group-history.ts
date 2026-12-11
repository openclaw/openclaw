import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import {
  isFollowupRunAborted,
  type InternalFollowupRun,
  type QueuedGroupHistory,
} from "./types.js";

const sourceByContext = new WeakMap<CurrentInboundPromptContext, InternalFollowupRun>();

function renderGroupHistory(current: CurrentInboundPromptContext, history: QueuedGroupHistory) {
  const ownText = history.ownText;
  const refreshed =
    ownText && history.own.length
      ? [
          ...ownText.split("\n").slice(0, -history.own.length),
          ...history.own.map((row) => row.renderLine()),
        ].join("\n")
      : ownText;
  const carried =
    history.carried.length || history.truncated
      ? [
          markInboundContextLabel("Earlier unread group history:"),
          ...(history.truncated
            ? ["[Earlier visible messages omitted at this turn's history limit.]"]
            : []),
          ...history.carried.map((row) => row.renderLine()),
        ].join("\n")
      : undefined;
  const previousCarried = history.carriedText;
  const replaceOwn = (text: string) =>
    ownText && refreshed ? text.replace(ownText, () => refreshed) : text;
  const render = (text: string) => {
    const refreshedText = replaceOwn(text);
    return previousCarried
      ? refreshedText.replace(previousCarried, () => carried ?? "")
      : [carried, refreshedText].filter(Boolean).join("\n\n");
  };
  const fragments = (values: NonNullable<CurrentInboundPromptContext["fragments"]>) => [
    ...(carried && !previousCarried ? [{ kind: "conversation-data" as const, text: carried }] : []),
    ...values.map((fragment) => ({
      ...fragment,
      text: previousCarried
        ? replaceOwn(fragment.text).replace(previousCarried, () => carried ?? "")
        : replaceOwn(fragment.text),
    })),
  ];
  return {
    ownText: refreshed,
    carriedText: carried,
    context: {
      ...current,
      text: render(current.text),
      ...(current.resumableText !== undefined
        ? { resumableText: render(current.resumableText) }
        : {}),
      ...(current.participationAssessed
        ? {
            participationAssessed: {
              text: render(current.participationAssessed.text),
              fragments: fragments(current.participationAssessed.fragments),
            },
          }
        : {}),
      fragments: fragments(
        current.fragments ?? [{ kind: "conversation-data", text: current.text }],
      ),
    },
  };
}

export function attachPendingGroupHistory(run: InternalFollowupRun): void {
  const history = run.pendingGroupHistory;
  const current = run.currentInboundContext;
  if (!current || !history || history.consumed) {
    return;
  }
  const rendered = renderGroupHistory(current, history);
  run.currentInboundContext = rendered.context;
  sourceByContext.set(rendered.context, run);
  history.ownText = rendered.ownText;
  history.carriedText = rendered.carriedText;
}

export function readQueuedGroupHistory(
  context: CurrentInboundPromptContext | undefined,
  owner?: InternalFollowupRun,
): CurrentInboundPromptContext | undefined {
  const source = owner ?? (context && sourceByContext.get(context));
  const history = source?.pendingGroupHistory;
  return context &&
    source &&
    history &&
    !history.consumed &&
    !source.controllerInput?.retirementRequested &&
    !isFollowupRunAborted(source)
    ? renderGroupHistory(context, history).context
    : context;
}

export function consumeQueuedGroupHistory(
  context: CurrentInboundPromptContext | undefined,
  owner?: InternalFollowupRun,
): CurrentInboundPromptContext | undefined {
  if (!context) {
    return context;
  }
  const source = owner ?? sourceByContext.get(context);
  const current = source?.currentInboundContext;
  const history = source?.pendingGroupHistory;
  if (
    !source ||
    !current ||
    !history ||
    history.consumed ||
    source.controllerInput?.retirementRequested ||
    isFollowupRunAborted(source)
  ) {
    return context;
  }
  const rendered = renderGroupHistory(context, history).context;
  Object.assign(current, renderGroupHistory(current, history).context);
  sourceByContext.delete(current);
  history.consumed = true;
  history.own = [];
  history.carried = [];
  Object.assign(context, rendered);
  return context;
}
