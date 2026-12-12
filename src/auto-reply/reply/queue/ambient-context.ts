import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import { captureGatewayScopeMatcher } from "../../../gateway/session-runtime-scope.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { diagnosticLogger } from "../../../logging/diagnostic-runtime.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import { queuedContextLabel } from "./delivery-context.js";
import {
  isFollowupRunAborted,
  type InternalFollowupRun,
  type QueuedGroupHistory,
} from "./types.js";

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

function carriedHistoryBlock(history: QueuedGroupHistory) {
  return [
    markInboundContextLabel("Earlier unread group history:"),
    ...(history.truncated
      ? ["[Earlier visible messages omitted at this turn's history limit.]"]
      : []),
    ...history.carried.map(({ line }) => line),
  ].join("\n");
}

export function retainQueuedHistory(source: InternalFollowupRun): void {
  const history = source.pendingGroupHistory;
  const input = source.controllerInput;
  const lifecycle = source.turnAdoptionLifecycle;
  const retainMessage = lifecycle?.admission === "exclusive" && lifecycle.retainQueuedMessage;
  if (
    !input ||
    source.queuedMessage ||
    history?.active ||
    (!retainMessage && !history?.retainQueuedRows)
  ) {
    return;
  }
  const controller = new AbortController();
  const close = () => {
    source.queuedMessage = undefined;
    if (history) {
      history.active = undefined;
    }
    controller.abort();
  };
  try {
    if (retainMessage) {
      source.queuedMessage = { ...retainMessage(controller.signal), close };
    }
    if (history?.retainQueuedRows) {
      const readBody = history.retainQueuedRows(
        () =>
          controller.signal.aborted ||
          input.retirementRequested ||
          input.custody.completed ||
          isFollowupRunAborted(source)
            ? []
            : [...history.own, ...history.carried].flatMap(({ editable }) =>
                editable ? [editable.entry] : [],
              ),
        controller.signal,
      );
      history.active = { readBody, close };
    }
    void input.settlement.promise.then(close, close);
  } catch {
    close();
    diagnosticLogger.warn("followup queue could not retain editable input");
  }
}

export async function consumeQueuedMessage(
  source: InternalFollowupRun,
  queued: InternalFollowupRun,
  signal: AbortSignal,
) {
  const active = source.queuedMessage;
  if (!active) {
    return;
  }
  const { original, read, close } = active;
  const recorder = queued.userTurnTranscriptRecorder;
  try {
    if (
      !original ||
      !queued.prompt.endsWith(original) ||
      (queued.transcriptPrompt !== undefined && !queued.transcriptPrompt.endsWith(original)) ||
      recorder?.hasPersisted() ||
      recorder?.getPendingInputMessage?.()
    ) {
      return;
    }
    const latest = await racePromiseWithAbortSignal(read, signal).catch(() => undefined);
    if (!latest || latest === original || signal.aborted || isFollowupRunAborted(source)) {
      return;
    }
    const update = (body: string) => body.slice(0, -original.length) + latest;
    queued.prompt = update(queued.prompt);
    if (queued.transcriptPrompt !== undefined) {
      queued.transcriptPrompt = update(queued.transcriptPrompt);
    }
    recorder?.replaceTextBeforePersistence?.(queued.transcriptPrompt ?? queued.prompt);
  } finally {
    source.queuedMessage = undefined;
    if (!source.pendingGroupHistory?.active) {
      close();
    }
  }
}

function readHistoryBlocks(source: InternalFollowupRun) {
  const history = source.pendingGroupHistory;
  if (!history?.active) {
    return undefined;
  }
  const { readBody, close } = history.active;
  const changes = new Map<string, string>();
  function readBlock(block: string, rows: QueuedGroupHistory["own"]) {
    const lines = block.split("\n");
    const offset = lines.length - rows.length;
    for (const [i, { editable }] of rows.entries()) {
      if (!editable) {
        continue;
      }
      try {
        lines[offset + i] = editable.format(readBody(editable.entry)) ?? "";
      } catch {
        diagnosticLogger.warn(
          "followup queue kept a captured group history line after a read failure",
        );
      }
    }
    const updated = lines.join("\n");
    if (updated !== block) {
      changes.set(block, updated);
    }
  }
  try {
    if (source.controllerInput?.retirementRequested || isFollowupRunAborted(source)) {
      return undefined;
    }
    if (history.ownBlock) {
      readBlock(history.ownBlock, history.own);
    }
    if (history.attached && history.carried.length) {
      readBlock(carriedHistoryBlock(history), history.carried);
    }
    return changes.size ? changes : undefined;
  } finally {
    close();
  }
}

export function consumePendingGroupHistory(run: InternalFollowupRun): void {
  const current = run.currentInboundContext;
  const sources: readonly InternalFollowupRun[] = run.controllerClaim?.sources ?? [
    run.controllerInput?.source ?? run,
  ];
  if (!current || !sources.some((source) => source.pendingGroupHistory?.active)) {
    return;
  }
  const edits = sources.map(readHistoryBlocks);
  if (!edits.some(Boolean)) {
    return;
  }

  const sections =
    sources.length > 1
      ? new Map(edits.map((edit, index) => [queuedContextLabel(index), edit]))
      : undefined;
  function refreshBlocks(text: string, view = { pending: new Map(edits[0]) }) {
    const blocks = text.split("\n\n");
    for (const [i, block] of blocks.entries()) {
      let prefix = "";
      if (sections) {
        const label = block.split("\n", 1)[0]!;
        if (sections.has(label)) {
          view.pending = new Map(sections.get(label));
          if (block === label) {
            continue;
          }
          prefix = label + "\n";
        }
      }
      const original = block.slice(prefix.length);
      const updated = view.pending.get(original);
      if (updated !== undefined) {
        blocks[i] = prefix + updated;
        view.pending.delete(original);
      }
    }
    return blocks.join("\n\n");
  }
  function project<T extends CurrentInboundPromptContext>(context: T) {
    const view = { pending: new Map(edits[0]) };
    const fragments = context.fragments?.map((fragment) => {
      const text = refreshBlocks(fragment.text, view);
      return text === fragment.text ? fragment : { ...fragment, text };
    });
    return { ...context, text: refreshBlocks(context.text), ...(fragments && { fragments }) };
  }
  run.currentInboundContext = {
    ...project(current),
    ...(current.resumableText !== undefined && {
      resumableText: refreshBlocks(current.resumableText),
    }),
    ...(current.participationAssessed && {
      participationAssessed: project(current.participationAssessed),
    }),
  };
}

/** Prepend only the missing older rows; the recipient's own history and later queue notes stay intact. */
export function attachPendingGroupHistory(run: InternalFollowupRun): void {
  const history = run.pendingGroupHistory;
  const current = run.currentInboundContext;
  if (!current || !history || history.attached || (!history.carried.length && !history.truncated)) {
    return;
  }
  const block = carriedHistoryBlock(history);
  const prepend = (text: string) => [block, text].filter(Boolean).join("\n\n");
  run.currentInboundContext = {
    ...current,
    text: prepend(current.text),
    ...(current.resumableText !== undefined
      ? { resumableText: prepend(current.resumableText) }
      : {}),
    fragments: [
      { kind: "conversation-data", text: block },
      ...(current.fragments ?? [{ kind: "conversation-data" as const, text: current.text }]),
    ],
  };
  history.attached = true;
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
