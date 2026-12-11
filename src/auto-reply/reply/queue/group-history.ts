import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import {
  collectCurrentInboundContext,
  projectActiveGoalContext,
} from "../inbound-context-projection.js";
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
): CurrentInboundPromptContext | undefined {
  const source = context && sourceByContext.get(context);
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
  sources?: Iterable<InternalFollowupRun>,
): CurrentInboundPromptContext | undefined {
  if (!context) {
    return context;
  }
  const bound = sourceByContext.get(context);
  const owned = [...new Set(sources ?? (bound ? [bound] : []))];
  const updates = owned.flatMap((source) => {
    const current = source.currentInboundContext;
    const history = source.pendingGroupHistory;
    if (
      !current ||
      !history ||
      history.consumed ||
      source.controllerInput?.retirementRequested ||
      isFollowupRunAborted(source)
    ) {
      return [];
    }
    return [{ source, current, history, rendered: renderGroupHistory(current, history).context }];
  });
  if (!updates.length) {
    return context;
  }
  const rendered =
    owned.length > 1
      ? renderCollectedHistory(
          context,
          owned,
          new Map(updates.map((update) => [update.source, update.rendered])),
        )
      : renderGroupHistory(context, updates[0]!.history).context;
  for (const { current, history, rendered: sourceContext } of updates) {
    Object.assign(current, sourceContext);
    sourceByContext.delete(current);
    history.consumed = true;
    history.own = [];
    history.carried = [];
  }
  Object.assign(context, rendered);
  return context;
}

function renderCollectedHistory(
  context: CurrentInboundPromptContext,
  sources: InternalFollowupRun[],
  updates: Map<InternalFollowupRun, CurrentInboundPromptContext>,
): CurrentInboundPromptContext {
  const project = (items: InternalFollowupRun[]): CurrentInboundPromptContext =>
    projectActiveGoalContext(
      collectCurrentInboundContext(items),
      context.injectedGoalContexts?.[0],
    ) ?? { text: "", fragments: [] };
  const previous = project(sources);
  const next = project(
    sources.map((source) => ({
      ...source,
      currentInboundContext: updates.get(source) ?? source.currentInboundContext,
    })),
  );
  const assessed = !context.participationAssessed && previous.participationAssessed;
  const before = assessed || previous;
  const after = assessed ? next.participationAssessed! : next;
  const replace = (text: string, oldText: string, newText: string) => {
    if (!text.startsWith(oldText)) {
      throw new Error("Collected history no longer matches its prepared context");
    }
    return newText + text.slice(oldText.length);
  };
  return {
    ...context,
    text: replace(context.text, before.text, after.text),
    fragments: [
      ...(after.fragments ?? []),
      ...(context.fragments?.slice(before.fragments?.length ?? 0) ?? []),
    ],
    ...(context.resumableText !== undefined
      ? {
          resumableText: replace(
            context.resumableText,
            previous.resumableText ?? "",
            next.resumableText ?? "",
          ),
        }
      : {}),
    ...(context.participationAssessed
      ? {
          participationAssessed: {
            text: replace(
              context.participationAssessed.text,
              previous.participationAssessed!.text,
              next.participationAssessed!.text,
            ),
            fragments: [
              ...next.participationAssessed!.fragments,
              ...context.participationAssessed.fragments.slice(
                previous.participationAssessed!.fragments.length,
              ),
            ],
          },
        }
      : {}),
  };
}
