import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import type {
  CurrentInboundPromptContext,
  RuntimeContextFragment,
} from "../../../agents/internal-runtime-context.js";
import { captureGatewayScopeMatcher } from "../../../gateway/session-runtime-scope.js";
import { diagnosticLogger } from "../../../logging/diagnostic-runtime.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import { markInboundContextLabel } from "../inbound-context-marker.js";
import { collectCurrentInboundContext, queuedContextLabel } from "./delivery-context.js";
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
  const recipient = candidates.find(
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
  );
  const target = recipient?.pendingGroupHistory;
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
    if (combined.length > target.spare || history.truncated || history.ownTruncated) {
      target.truncated = true;
    }
    target.carried = target.spare ? combined.slice(-target.spare) : [];
    if (recipient?.controllerInput?.payload === "ready") {
      void capturePendingGroupHistory(recipient);
    }
  } catch {
    diagnosticLogger.warn("followup queue could not carry pending group history");
  }
}

export function capturePendingGroupHistory(run: InternalFollowupRun): void | Promise<void> {
  const history = run.pendingGroupHistory;
  if (!history?.capture) {
    return;
  }
  const capture = history.capture({
    replyTarget: history.replyTarget?.snapshot?.(),
    entries: [...history.carried, ...history.own].flatMap(({ snapshot }) => {
      if (!snapshot) {
        return [];
      }
      try {
        const row = snapshot(history.active?.readBody);
        return row.parts.length ? row : [];
      } catch {
        diagnosticLogger.warn("followup queue kept captured group history after a read failure");
        return snapshot();
      }
    }),
    ...(history.truncated || history.ownTruncated ? { truncated: true } : {}),
  });
  void capture.catch((error: unknown) => {
    diagnosticLogger.warn("followup queue could not persist group history: " + String(error));
  });
  return capture;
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
  if (!input || !history?.retainQueuedRows || history.active) {
    return;
  }
  const controller = new AbortController();
  const close = () => {
    history.active = undefined;
    controller.abort();
  };
  try {
    const readBody = history.retainQueuedRows(
      () => {
        if (
          controller.signal.aborted ||
          input.retirementRequested ||
          input.custody.completed ||
          isFollowupRunAborted(source)
        ) {
          return [];
        }
        const entries = [...history.own, ...history.carried].flatMap(({ editable }) =>
          editable ? [editable.entry] : [],
        );
        const replyEntry = history.replyTarget?.retainedEntry ?? history.replyTarget?.entry;
        if (replyEntry && !entries.includes(replyEntry)) {
          entries.push(replyEntry);
        }
        return entries;
      },
      controller.signal,
      history.capture ? () => capturePendingGroupHistory(source) : undefined,
    );
    history.active = { readBody, close };
    void input.settlement.promise.then(close, close);
  } catch {
    close();
    diagnosticLogger.warn("followup queue could not retain editable group history");
  }
}

function readHistoryBlocks(source: InternalFollowupRun) {
  const history = source.pendingGroupHistory;
  const input = source.controllerInput;
  if (!history?.active) {
    return undefined;
  }
  const { readBody, close } = history.active;
  const { ownBlock, replyTarget } = history;
  const changes = new Map<string, string>();
  let replyEdit: ReturnType<NonNullable<QueuedGroupHistory["replyTarget"]>["renderEdit"]>;
  let resolvedReplyTarget:
    | { original: string; replacement: string; historyBlock?: string; historyWithQuote?: string }
    | undefined;
  function readBlock(block: string, rows: QueuedGroupHistory["own"]) {
    const lines = block.split("\n");
    const offset = lines.length - rows.length;
    let quoteEdit:
      | { replacement: string; rowIndex: number; historyWithoutCaption?: string }
      | undefined;
    for (const [i, { editable }] of rows.entries()) {
      if (!editable) {
        continue;
      }
      try {
        const body = readBody(editable.entry);
        lines[offset + i] = editable.format(body) ?? "";
        if (block === ownBlock && editable.entry === replyTarget?.entry) {
          const replacement = replyEdit;
          if (replacement !== undefined) {
            quoteEdit = {
              replacement: replacement.quote,
              rowIndex: offset + i,
              historyWithoutCaption:
                replacement.historyWithoutCaption === undefined
                  ? undefined
                  : editable.format(replacement.historyWithoutCaption, true),
            };
          }
        }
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
    if (quoteEdit && replyTarget) {
      resolvedReplyTarget = {
        original: replyTarget.original,
        replacement: quoteEdit.replacement,
        historyBlock: block,
        historyWithQuote:
          quoteEdit.historyWithoutCaption === undefined
            ? undefined
            : lines
                .with(quoteEdit.rowIndex, quoteEdit.historyWithoutCaption)
                .join(String.fromCharCode(10)),
      };
    }
  }
  try {
    if (input?.retirementRequested || isFollowupRunAborted(source)) {
      return undefined;
    }
    try {
      replyEdit = replyTarget?.renderEdit();
      if (replyTarget && replyEdit) {
        resolvedReplyTarget = {
          original: replyTarget.original,
          replacement: replyEdit.quote,
        };
      }
    } catch {
      diagnosticLogger.warn("followup queue kept a captured reply target after a read failure");
    }
    if (ownBlock) {
      readBlock(ownBlock, history.own);
    }
    if (history.attached && history.carried.length) {
      readBlock(carriedHistoryBlock(history), history.carried);
    }
    return changes.size || resolvedReplyTarget
      ? { changes, replyTarget: resolvedReplyTarget }
      : undefined;
  } finally {
    if (input?.injection && !input.injection.accepted) {
      void input.injectionOrder.settled.then((accepted) => {
        if (accepted) {
          close();
        }
      });
    } else {
      close();
    }
  }
}

export function appendQueuedInboundContext(
  run: InternalFollowupRun,
  fragments: RuntimeContextFragment[],
): void {
  run.currentInboundContext = appendCurrentInboundContext(run.currentInboundContext, fragments);
  const read = run.readSupplementalContext;
  if (read) {
    run.readSupplementalContext = async (admission) =>
      appendCurrentInboundContext(await read(admission), fragments);
  }
}

export async function preparePendingInboundContext(
  run: InternalFollowupRun,
  assertCurrent: () => void,
): Promise<void> {
  const sources: readonly InternalFollowupRun[] = run.controllerClaim?.sources ?? [
    run.controllerInput?.source ?? run,
  ];
  if (!sources.some((source) => source.readSupplementalContext)) {
    return;
  }
  for (const source of sources) {
    const read = source.readSupplementalContext;
    if (!read || isFollowupRunAborted(source) || source.controllerInput?.retirementRequested) {
      continue;
    }
    assertCurrent();
    const context = await read({ config: run.run.config, assertCurrent });
    assertCurrent();
    if (isFollowupRunAborted(source) || source.controllerInput?.retirementRequested) {
      continue;
    }
    source.currentInboundContext = context;
    if (source.pendingGroupHistory?.attached) {
      source.pendingGroupHistory.attached = undefined;
      attachPendingGroupHistory(source);
    }
  }
  run.currentInboundContext = collectCurrentInboundContext([...sources]);
}

export function consumePendingGroupHistory(
  run: InternalFollowupRun,
): CurrentInboundPromptContext | undefined {
  const current = run.currentInboundContext;
  const sources: readonly InternalFollowupRun[] = run.controllerClaim?.sources ?? [
    run.controllerInput?.source ?? run,
  ];
  if (!current || !sources.some((source) => source.pendingGroupHistory?.active)) {
    return current;
  }
  const edits = sources.map(readHistoryBlocks);
  if (!edits.some(Boolean)) {
    return current;
  }

  const sections =
    sources.length > 1
      ? new Map(edits.map((edit, index) => [queuedContextLabel(index), edit]))
      : undefined;
  function makeView() {
    return { pending: new Map(edits[0]?.changes), replyTarget: edits[0]?.replyTarget };
  }
  function refreshBlocks(text: string, view = makeView()) {
    let hasQuote = false;
    const blocks = text.split("\n\n");
    for (const [i, block] of blocks.entries()) {
      let prefix = "";
      if (sections) {
        const label = block.split("\n", 1)[0]!;
        if (sections.has(label)) {
          const edit = sections.get(label);
          view.pending = new Map(edit?.changes);
          view.replyTarget = edit?.replyTarget;
          hasQuote = false;
          if (block === label) {
            continue;
          }
          prefix = label + "\n";
        }
      }
      const original = block.slice(prefix.length);
      let updated = view.pending.get(original);
      if (view.replyTarget) {
        if (original === view.replyTarget.original) {
          hasQuote = true;
          blocks[i] = prefix + view.replyTarget.replacement;
        } else if (hasQuote && original === view.replyTarget.historyBlock) {
          updated = view.replyTarget.historyWithQuote ?? updated;
          hasQuote = false;
        }
      }
      if (updated !== undefined) {
        blocks[i] = prefix + updated;
        view.pending.delete(original);
      }
    }
    return blocks.join("\n\n");
  }
  function project<T extends CurrentInboundPromptContext>(context: T) {
    const view = makeView();
    const fragments = context.fragments?.map((fragment) => {
      const text = refreshBlocks(fragment.text, view);
      return text === fragment.text ? fragment : { ...fragment, text };
    });
    return { ...context, text: refreshBlocks(context.text), ...(fragments && { fragments }) };
  }
  return {
    ...project(current),
    ...(current.resumableText !== undefined && {
      resumableText: refreshBlocks(current.resumableText),
    }),
    ...(current.participationAssessed && {
      participationAssessed: project(current.participationAssessed),
    }),
  };
}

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
  appendQueuedInboundContext(source, [
    {
      kind: "conversation-data",
      text: `[Compacted ambient room context; oldest to newest; previews may be truncated. Background only, not requests from the current sender.]\n${context.entries.map((entry) => entry.line).join("\n")}`,
    },
  ]);
}
