import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import { isFollowupRunAborted, type InternalFollowupRun } from "./types.js";

const steeringSources = new WeakMap<CurrentInboundPromptContext, InternalFollowupRun>();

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

export function attachPendingGroupHistory(source: InternalFollowupRun): void {
  const history = unreadHistory(source);
  const current = source.currentInboundContext;
  if (!history || !current) {
    return;
  }
  const revision = history.getRevision?.() ?? 0;
  if (history.renderedRevision === revision) {
    return;
  }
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
  history.renderedRevision = revision;
  const previousCarried = history.carriedText;
  if (refreshed === ownText && carried === previousCarried) {
    return;
  }
  history.ownText = refreshed;
  history.carriedText = carried;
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
  source.currentInboundContext = {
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
    fragments: fragments(current.fragments ?? [{ kind: "conversation-data", text: current.text }]),
  };
}

export function consumePendingGroupHistory(source: InternalFollowupRun): void {
  const history = unreadHistory(source);
  if (history) {
    attachPendingGroupHistory(source);
    history.consumed = true;
    history.own = [];
    history.carried = [];
  }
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
          attachPendingGroupHistory(source);
          return source.currentInboundContext![field];
        },
      });
    }
  }
  steeringSources.set(context, source);
  return context;
}

export function getPendingSteeringSource(context: CurrentInboundPromptContext) {
  return steeringSources.get(context);
}
