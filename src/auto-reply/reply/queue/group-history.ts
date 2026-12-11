import type {
  CurrentInboundPromptContext,
  RuntimeContextFragment,
} from "../../../agents/internal-runtime-context.js";
import { sessionControllers } from "../../../sessions/session-controller.storage.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import type { InternalFollowupRun, QueuedGroupHistory } from "./types.js";

function renderGroupHistory(
  current: CurrentInboundPromptContext,
  history: QueuedGroupHistory,
  scope?: Set<RuntimeContextFragment>,
) {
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
  const fragments = (values: RuntimeContextFragment[]) => [
    ...(carried && !previousCarried ? [{ kind: "conversation-data" as const, text: carried }] : []),
    ...values.map((fragment) =>
      scope && !scope.has(fragment)
        ? fragment
        : {
            ...fragment,
            text: previousCarried
              ? replaceOwn(fragment.text).replace(previousCarried, () => carried ?? "")
              : replaceOwn(fragment.text),
          },
    ),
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
  Object.assign(current, rendered.context);
  history.ownText = rendered.ownText;
  history.carriedText = rendered.carriedText;
}

function* retainedSources(): Generator<InternalFollowupRun> {
  for (const owner of sessionControllers.values()) {
    const mailbox = owner.mailbox;
    if (mailbox) {
      for (const input of mailbox.entries) {
        if (input.source && !input.retirementRequested) {
          yield input.source;
        }
      }
      yield* mailbox.claim?.sources ?? [];
      yield* mailbox.summarySources;
    }
  }
}

export function consumeQueuedGroupHistory(
  context: CurrentInboundPromptContext | undefined,
  sources: Iterable<InternalFollowupRun> = retainedSources(),
): CurrentInboundPromptContext | undefined {
  if (!context) {
    return context;
  }
  const references = new Set([
    ...(context.fragments ?? []),
    ...(context.participationAssessed?.fragments ?? []),
  ]);
  let rendered = context;
  for (const source of new Set(sources)) {
    const current = source.currentInboundContext;
    const history = source.pendingGroupHistory;
    if (!current || !history || history.consumed) {
      continue;
    }
    const scope = new Set([
      ...(current.fragments ?? []),
      ...(current.participationAssessed?.fragments ?? []),
    ]);
    if (current !== context && ![...scope].some((fragment) => references.has(fragment))) {
      continue;
    }
    rendered = renderGroupHistory(rendered, history, scope).context;
    Object.assign(current, renderGroupHistory(current, history).context);
    history.consumed = true;
    history.own = [];
    history.carried = [];
  }
  if (rendered !== context) {
    Object.assign(context, rendered);
  }
  return context;
}
