import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import {
  isFollowupRunAborted,
  type InternalFollowupRun,
  type QueuedGroupHistory,
} from "./types.js";

const steeringSources = new WeakMap<CurrentInboundPromptContext, InternalFollowupRun>();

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
  history.ownText = rendered.ownText;
  history.carriedText = rendered.carriedText;
}

function unreadHistory(source: InternalFollowupRun) {
  const history = source.pendingGroupHistory;
  return history &&
    !history.consumed &&
    (history.own.length || history.carried.length || history.truncated) &&
    !source.controllerInput?.retirementRequested &&
    !isFollowupRunAborted(source)
    ? history
    : undefined;
}

export function queuedSteeringContext(
  source: InternalFollowupRun,
): CurrentInboundPromptContext | undefined {
  const current = source.currentInboundContext;
  if (!current || !unreadHistory(source)) {
    return current;
  }
  const context = { ...current };
  for (const field of ["text", "fragments", "resumableText", "participationAssessed"] as const) {
    if (field === "text" || field === "fragments" || current[field] !== undefined) {
      Object.defineProperty(context, field, {
        enumerable: true,
        get() {
          const history = unreadHistory(source);
          return (history ? renderGroupHistory(current, history).context : current)[field];
        },
      });
    }
  }
  steeringSources.set(context, source);
  return context;
}

export function consumeQueuedGroupHistory(
  context: CurrentInboundPromptContext | undefined,
  owner?: InternalFollowupRun,
): CurrentInboundPromptContext | undefined {
  const source = owner ?? (context && steeringSources.get(context));
  const current = source?.currentInboundContext;
  const history = source && unreadHistory(source);
  if (!current || !context || !history) {
    return context;
  }
  const target = owner ? context : current;
  if (target !== current) {
    Object.assign(target, renderGroupHistory(target, history).context);
  }
  Object.assign(current, renderGroupHistory(current, history).context);
  history.consumed = true;
  history.own = [];
  history.carried = [];
  return target;
}
