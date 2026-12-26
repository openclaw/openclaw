import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { MessageGroup } from "../../lib/chat/chat-types.ts";
import { buildChatItems, type BuildChatItemsProps } from "./chat-thread-build.ts";
import { displayChatHistory, type ChatItemsFacts } from "./chat-thread-facts.ts";
import type { ChatInputOrderState } from "./chat-thread-inputs.ts";
import { transcriptMessageSourceKey } from "./chat-thread-items.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";

type RenderChatItem = ReturnType<typeof buildChatItems>[number];
type SameChatItem = (previous: RenderChatItem, next: RenderChatItem) => boolean;
export type PrependFacts = ChatItemsFacts & { sourceKeys?: Map<string | null, number> };

function canPrepend(input: BuildChatItemsProps): boolean {
  return (
    (input.stream === null
      ? !input.runWorking && !input.runActive
      : input.runActive === true && Boolean(input.runId) && input.streamStartedAt !== null) &&
    input.toolMessages.length === 0 &&
    input.streamSegments.length === 0 &&
    !input.reasoning?.items.length &&
    !input.queue?.length &&
    !input.pendingInputs?.length &&
    !input.guardianNotices?.length &&
    // An older page can supply the saved receipt for the fallback in the retained tail.
    !input.fallbackRunError &&
    !input.compactionStatus &&
    !input.subagentWait &&
    !input.questionPrompts?.some((prompt) => prompt.status !== "pending")
  );
}

function personPrompt(item: RenderChatItem | undefined): MessageGroup["messages"][number] | null {
  const entry = item?.kind === "group" && item.role === "user" ? item.messages[0] : undefined;
  const record = asRecord(entry?.message);
  const provenance = asRecord(record?.provenance)?.kind;
  return entry &&
    record?.role === "user" &&
    provenance !== "inter_session" &&
    provenance !== "internal_system"
    ? entry
    : null;
}

function countSourceKeys(history: readonly unknown[], counts = new Map<string | null, number>()) {
  for (const message of history) {
    const key = transcriptMessageSourceKey(message);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function sameSeamItem(previous: RenderChatItem, next: RenderChatItem, same: SameChatItem): boolean {
  const rekeyed = next.kind === "group" ? { ...next, key: previous.key } : next;
  return same(previous, rekeyed) || JSON.stringify(previous) === JSON.stringify(rekeyed);
}

const promptIndex = (items: readonly RenderChatItem[], message: unknown) =>
  items.findIndex((item) => item.kind === "group" && item.messages[0]?.message === message);

export function prependOlderChatItems(
  previous: { messages: readonly unknown[]; items: readonly RenderChatItem[]; facts: PrependFacts },
  input: BuildChatItemsProps,
  inputOrder: ChatInputOrderState,
  same: SameChatItem,
) {
  const { messages: retained, facts, items: retainedItems } = previous;
  const added = input.messages.length - retained.length;
  if (
    !facts.history ||
    added <= 0 ||
    !canPrepend(input) ||
    retained.some((message, index) => message !== input.messages[added + index])
  ) {
    return null;
  }
  const anchors: { index: number; prompt: MessageGroup["messages"][number] }[] = [];
  for (let index = 1; index < retainedItems.length && anchors.length < 4; index++) {
    const prompt = personPrompt(retainedItems[index]);
    if (prompt) {
      anchors.push({ index, prompt });
    }
  }
  const cuts = anchors.map(({ prompt }) => retained.indexOf(prompt.message));
  const [, turn, next] = anchors;
  if (
    !turn ||
    !next ||
    cuts.length < 4 ||
    cuts.some((cut, index) => cut <= (cuts[index - 1] ?? 0))
  ) {
    return null;
  }
  const history = displayChatHistory(input);
  const pageLength = history.length - facts.history.length;
  if (
    pageLength < 0 ||
    facts.history.some((message, index) => message !== history[pageLength + index])
  ) {
    return null;
  }
  const pageHistory = history.slice(0, pageLength);
  if (
    input.stream !== null &&
    pageHistory.some(
      (message) =>
        transcriptRunId(message) === input.runId ||
        persistedSteerTargetRunId(message) === input.runId,
    )
  ) {
    return null;
  }
  const sourceKeys = (facts.sourceKeys ??= countSourceKeys(facts.history));
  const pageKeys = countSourceKeys(pageHistory);
  if ([...pageKeys.keys()].some((key) => sourceKeys.has(key))) {
    return null;
  }
  const seam = retained.slice(0, cuts[3]);
  const replyPeople = [...(input.replyPeople ?? []), ...(facts.people ?? [])];
  const probe = turn.prompt.message;
  const seamFacts: ChatItemsFacts = { firsts: new Map(), indexedDividers: [], probe };
  const pageFacts: ChatItemsFacts = { firsts: new Map(), indexedDividers: [], probe };
  const ledger: ChatInputOrderState = { keys: [] };
  const before = buildChatItems(
    { ...input, messages: seam, replyPeople },
    { keys: [] },
    "transcript",
    seamFacts,
  );
  const after = buildChatItems(
    { ...input, messages: [...input.messages.slice(0, added), ...seam], replyPeople },
    ledger,
    "transcript",
    pageFacts,
  );
  const start = promptIndex(after, probe);
  const end = promptIndex(after, next.prompt.message);
  const seamStart = promptIndex(before, probe);
  const seamEnd = promptIndex(before, next.prompt.message);
  const seamTurn = before.slice(seamStart, seamEnd);
  const seamHistory = seamFacts.history ?? [];
  const ledgerStart = ledger.keys.indexOf(turn.prompt.key);
  const retainedLedgerStart = inputOrder.keys.indexOf(turn.prompt.key);
  const pageMessages = new Set(pageHistory);
  const headMessages = new Set(retained.slice(0, cuts[1]));
  const head = after.slice(0, start);
  let live: { offset: number; item: Extract<RenderChatItem, { kind: "stream" }> } | undefined;
  if (input.stream !== null) {
    const working = input.runWorking && !input.runFinalizing;
    const offset = working ? -2 : -1;
    const prior = retainedItems.at(offset);
    const current = after.at(offset);
    if (
      prior?.kind !== "stream" ||
      !prior.isStreaming ||
      prior.runId !== input.runId ||
      current?.kind !== "stream" ||
      !current.isStreaming ||
      current.key !== prior.key ||
      current.startedAt !== input.streamStartedAt ||
      prior.startedAt !== input.streamStartedAt ||
      (working &&
        (!same(retainedItems.at(-1)!, after.at(-1)!) ||
          retainedItems.at(-1)?.kind !== "reading-indicator"))
    ) {
      return null;
    }
    live = { offset, item: { ...prior, text: current.text } };
  }
  const archived = input.archiveNotice?.key;
  const count = (counts: ReadonlyMap<string, number> | undefined, runId: string) =>
    counts?.get(runId) ?? 0;
  if (
    start < 0 ||
    seamStart < 0 ||
    seamEnd < 0 ||
    end - start !== seamTurn.length ||
    next.index - turn.index !== seamTurn.length ||
    ledgerStart < 0 ||
    retainedLedgerStart < 0 ||
    pageFacts.history?.length !== pageLength + seamHistory.length ||
    [...pageHistory, ...seamHistory].some(
      (message, index) => message !== pageFacts.history![index],
    ) ||
    [...countSourceKeys(seamHistory)].some(
      ([key, seen]) => seen > 1 !== (sourceKeys.get(key) ?? 0) > 1,
    ) ||
    seamTurn.some(
      (item, index) =>
        !sameSeamItem(item, after[start + index]!, same) ||
        !sameSeamItem(retainedItems[turn.index + index]!, item, same),
    ) ||
    pageFacts.modelBefore !== seamFacts.modelBefore ||
    pageFacts.fallbackBefore !== seamFacts.fallbackBefore ||
    [...(pageFacts.completionIds ?? [])].some(
      (id) => facts.completionIds?.has(id) && !seamFacts.completionIds?.has(id),
    ) ||
    [...pageFacts.firsts].some(
      ([key, message]) => pageMessages.has(message) && facts.firsts.has(key),
    ) ||
    facts.indexedDividers.some((message) => !headMessages.has(message)) ||
    (pageFacts.people?.size ?? 0) >= 2 !== (facts.people?.size ?? 0) >= 2 ||
    [...(pageFacts.currentReplies ?? [])].some(
      (runId) =>
        count(facts.prompts, runId) !== count(seamFacts.prompts, runId) &&
        count(pageFacts.prompts, runId) < 2,
    ) ||
    [...(facts.currentReplies ?? [])].some(
      (runId) =>
        count(pageFacts.prompts, runId) !== count(seamFacts.prompts, runId) &&
        count(facts.prompts, runId) < 2,
    ) ||
    (archived !== undefined &&
      [...head, ...retainedItems.slice(0, turn.index)].some((item) => item.key === archived))
  ) {
    return null;
  }
  inputOrder.keys = [
    ...ledger.keys.slice(0, ledgerStart),
    ...inputOrder.keys.slice(retainedLedgerStart),
  ];
  for (const [key, seen] of pageKeys) {
    sourceKeys.set(key, seen);
  }
  for (const [key, message] of pageFacts.firsts) {
    if (pageMessages.has(message)) {
      facts.firsts.set(key, message);
    }
  }
  const prompts = new Map(facts.prompts);
  for (const [runId, seen] of pageFacts.prompts ?? []) {
    prompts.set(runId, seen + count(facts.prompts, runId) - count(seamFacts.prompts, runId));
  }
  return {
    head,
    live,
    retainedFrom: turn.index,
    facts: {
      ...facts,
      history,
      completionIds: new Set([...(facts.completionIds ?? []), ...(pageFacts.completionIds ?? [])]),
      hasContentBeforeProgress:
        pageFacts.hasContentBeforeProgress === true || facts.hasContentBeforeProgress === true,
      indexedDividers: [
        ...pageFacts.indexedDividers.filter((message) => pageMessages.has(message)),
        ...facts.indexedDividers,
      ],
      people: pageFacts.people,
      prompts,
      currentReplies: new Set([
        ...(facts.currentReplies ?? []),
        ...(pageFacts.currentReplies ?? []),
      ]),
    },
  };
}
