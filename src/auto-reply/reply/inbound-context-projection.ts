import type {
  CurrentInboundPromptContext,
  RuntimeContextFragment,
} from "../../agents/internal-runtime-context.js";
import { CURRENT_MESSAGE_MARKER } from "./history.js";
import type { FollowupRun } from "./queue/types.js";

export const OPTIONAL_CURRENT_MESSAGE_MARKER =
  "[Current message - only respond if you have something useful to add]";

function isQueuedGoalOnlyBlock(block: string, injectedGoals: ReadonlySet<string>): boolean {
  const [label, goal, ...rest] = block.split("\n");
  return (
    rest.length === 0 &&
    /^Queued #\d+ context:$/u.test(label ?? "") &&
    injectedGoals.has(goal ?? "")
  );
}

function refreshActiveGoalContextText(
  text: string,
  injectedGoals: ReadonlySet<string>,
  activeGoalContext: string | undefined,
): string {
  const blocks = text.split(/\n{2,}/u);
  let insertionIndex: number | undefined;
  const retained: string[] = [];
  for (const block of blocks) {
    if (injectedGoals.has(block) || isQueuedGoalOnlyBlock(block, injectedGoals)) {
      insertionIndex ??= retained.length;
    } else {
      retained.push(block);
    }
  }
  if (!activeGoalContext) {
    return retained.join("\n\n");
  }
  const markerIndex = retained.findLastIndex(
    (block) => block === CURRENT_MESSAGE_MARKER || block === OPTIONAL_CURRENT_MESSAGE_MARKER,
  );
  const anchorIndex =
    markerIndex >= 0
      ? markerIndex
      : retained.findLastIndex((block) => block.startsWith("Current message:"));
  insertionIndex = Math.min(
    insertionIndex ?? retained.length,
    anchorIndex >= 0 ? anchorIndex : retained.length,
  );
  retained.splice(insertionIndex, 0, activeGoalContext);
  return retained.join("\n\n");
}

export function projectActiveGoalContext(
  context: CurrentInboundPromptContext | undefined,
  activeGoalContext: string | undefined,
): CurrentInboundPromptContext | undefined {
  if (!context) {
    return activeGoalContext
      ? { text: activeGoalContext, injectedGoalContexts: [activeGoalContext] }
      : undefined;
  }
  const injectedGoals = new Set(context.injectedGoalContexts ?? []);
  const refreshedText = refreshActiveGoalContextText(
    context.text,
    injectedGoals,
    activeGoalContext,
  );
  const refreshedResumableText = context.resumableText
    ? refreshActiveGoalContextText(context.resumableText, injectedGoals, activeGoalContext)
    : undefined;
  if (!refreshedText) {
    return undefined;
  }
  return {
    ...context,
    text: refreshedText,
    ...(context.participationAssessed
      ? {
          participationAssessed: {
            ...context.participationAssessed,
            text: refreshActiveGoalContextText(
              context.participationAssessed.text,
              injectedGoals,
              activeGoalContext,
            ),
          },
        }
      : {}),
    ...(refreshedResumableText !== undefined
      ? { resumableText: refreshedResumableText || undefined }
      : {}),
    injectedGoalContexts: activeGoalContext ? [activeGoalContext] : undefined,
  };
}

export function collectCurrentInboundContext(
  items: FollowupRun[],
): FollowupRun["currentInboundContext"] {
  const contexts = items.flatMap((item, index) =>
    item.currentInboundContext ? [{ context: item.currentInboundContext, index }] : [],
  );
  if (items.length <= 1) {
    return contexts[0]?.context;
  }
  const renderField = (field: "text" | "resumableText", assessed = false) => {
    const blocks = contexts.flatMap(({ context, index }) => {
      const value = assessed
        ? (context.participationAssessed?.text ?? context.text)
        : context[field];
      return value ? [`Queued #${index + 1} context:\n${value}`] : [];
    });
    return blocks.length > 0 ? blocks.join("\n\n") : undefined;
  };
  const text = renderField("text");
  if (!text) {
    return undefined;
  }
  const resumableText = renderField("resumableText");
  const injectedGoalContexts = [
    ...new Set(contexts.flatMap(({ context }) => context.injectedGoalContexts ?? [])),
  ];
  return {
    text,
    ...(resumableText ? { resumableText } : {}),
    ...(contexts.some(({ context }) => context.participationAssessed)
      ? {
          participationAssessed: {
            text: renderField("text", true)!,
            fragments: contexts.flatMap(({ context, index }) => [
              { kind: "runtime-instruction" as const, text: `Queued #${index + 1} context:` },
              ...(context.participationAssessed?.fragments ??
                context.fragments ?? [{ kind: "conversation-data" as const, text: context.text }]),
            ]),
          },
        }
      : {}),
    fragments: contexts.flatMap(({ context, index }) => {
      const fragments: RuntimeContextFragment[] = [
        { kind: "runtime-instruction", text: `Queued #${index + 1} context:` },
      ];
      return fragments.concat(
        context.fragments ?? [{ kind: "conversation-data", text: context.text }],
      );
    }),
    promptJoiner: "\n\n",
    ...(injectedGoalContexts.length > 0 ? { injectedGoalContexts } : {}),
  };
}
