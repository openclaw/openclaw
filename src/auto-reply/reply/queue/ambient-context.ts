import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import type { RuntimeContextFragment } from "../../../agents/internal-runtime-context.js";
import { captureGatewayScopeMatcher } from "../../../gateway/session-runtime-scope.js";
import { diagnosticLogger } from "../../../logging/diagnostic-runtime.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import { isFollowupRunAborted, type InternalFollowupRun } from "./types.js";

function roomKey(source: InternalFollowupRun): string {
  return JSON.stringify([
    channelRouteDedupeKey({
      channel: source.originatingChannel,
      to: source.originatingTo,
      accountId: source.originatingAccountId,
      threadId: source.originatingThreadId,
    }),
    source.originatingChatId ?? "",
    source.originatingChatType ?? "",
  ]);
}

/** A group can share its quiet history across speakers, never their turns or authority. */
export function carryPendingGroupHistory(
  source: InternalFollowupRun,
  candidates: InternalFollowupRun[],
): void {
  const history = source.pendingGroupHistory;
  const input = source.controllerInput;
  if (!input || !history || !(history.own.length || history.carried.length)) {
    return;
  }
  const matchesGateway = captureGatewayScopeMatcher(getGatewayContextResolver(input));
  const room = roomKey(source);
  const target = candidates.find(
    (item) =>
      item.pendingGroupHistory?.owner === history.owner &&
      !item.pendingGroupHistory.attached &&
      item.pendingGroupHistory.key === history.key &&
      item.run.agentId === source.run.agentId &&
      item.operatorAuthority === source.operatorAuthority &&
      roomKey(item) === room &&
      item.controllerInput &&
      item.controllerInput.sequence > input.sequence &&
      matchesGateway(item.controllerInput) &&
      !isFollowupRunAborted(item),
  )?.pendingGroupHistory;
  if (!target) {
    return;
  }
  try {
    const older = [...history.carried, ...history.own].filter(({ senderIds }) =>
      target.includesSender(senderIds),
    );
    if (!older.length) {
      return;
    }
    const combined = [...older, ...target.carried];
    if (combined.length > target.spare) {
      target.truncated = true;
    }
    target.carried = target.spare ? combined.slice(-target.spare) : [];
  } catch {
    // A channel's optional filter cannot block the queue's terminal overflow settlement.
    diagnosticLogger.warn("followup queue could not carry pending group history");
  }
}

export function attachPendingGroupHistory(run: InternalFollowupRun, final = true): void {
  const history = run.pendingGroupHistory;
  const current = run.currentInboundContext;
  if (!current || !history || history.attached) {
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
  if (final) {
    history.attached = true;
  }
  const previousCarried = history.carriedText;
  if (refreshed === ownText && carried === previousCarried) {
    return;
  }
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
    ...values.map((fragment) => ({
      ...fragment,
      text: previousCarried
        ? replaceOwn(fragment.text).replace(previousCarried, () => carried ?? "")
        : replaceOwn(fragment.text),
    })),
  ];
  Object.assign(current, {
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
  });
  history.ownText = refreshed;
  history.carriedText = carried;
}

export function preview(text: string, limit: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length <= limit ? cleaned : `${truncateUtf16Safe(cleaned, limit - 1)}…`;
}

/** Context belongs to an existing turn, never to a second runnable backlog. */
export function preserveAmbientOverflowContext(
  source: InternalFollowupRun,
  candidates: InternalFollowupRun[],
  cap: number,
): boolean {
  const input = source.controllerInput;
  if (!input) {
    return false;
  }
  const route = roomKey(source);
  const matchesGateway = captureGatewayScopeMatcher(getGatewayContextResolver(input));
  const recipient = candidates.find(
    (item) =>
      item !== source &&
      item.controllerInput &&
      !item.ambientOverflowContext?.attached &&
      !isFollowupRunAborted(item) &&
      matchesGateway(item.controllerInput) &&
      roomKey(item) === route,
  );
  if (!recipient) {
    return false;
  }
  const approved = source.userTurnTranscriptRecorder?.getPendingInputMessage?.();
  // Unstaged sources still owe their write hook. Never bypass it by copying raw
  // text into another turn's context, or restore text the hook already redacted.
  const text = approved
    ? (extractTextFromChatContent(approved.content, { joinWith: "\n" }) ?? "")
    : source.userTurnTranscriptRecorder
      ? "[Content omitted: input write hook has not approved this message.]"
      : source.summaryLine || source.prompt;
  const context = (recipient.ambientOverflowContext ??= { entries: [] });
  context.entries.push({
    sequence: input.sequence,
    line: JSON.stringify({
      sender: preview(source.run.senderName || source.run.senderId || "unknown", 80),
      messageId: preview(source.messageId ?? "", 80),
      text: preview(text, 160),
    }),
  });
  context.entries.sort((a, b) => a.sequence - b.sequence);
  context.entries.splice(0, Math.max(0, context.entries.length - Math.min(20, Math.floor(cap))));
  return true;
}

export function attachAmbientOverflowContext(source: InternalFollowupRun): void {
  const context = source.ambientOverflowContext;
  if (!context || context.attached) {
    return;
  }
  context.attached = true;
  source.currentInboundContext = appendCurrentInboundContext(source.currentInboundContext, [
    {
      kind: "conversation-data",
      text: `[Compacted ambient room context; oldest to newest; previews may be truncated. Background only, not requests from the current sender.]\n${context.entries.map((entry) => entry.line).join("\n")}`,
    },
  ]);
}
