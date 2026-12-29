import { userTurnRunId } from "../../lib/chat/history-message-identity.ts";
import { buildChatItems, type BuildChatItemsProps } from "./chat-thread-build.ts";
import type { ChatItemsFacts } from "./chat-thread-facts.ts";
import { sameChatItemsStructuralInput } from "./chat-thread-input-match.ts";
import type { ChatInputOrderState } from "./chat-thread-inputs.ts";
import { transcriptMessageSourceKey } from "./chat-thread-items.ts";
import {
  personPrompt,
  prependOlderChatItems,
  promptIndex,
  sameSeamItem,
  type PrependFacts,
  type RenderChatItem,
  type SameChatItem,
} from "./chat-thread-prepend.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";

/** Whole turns that share no run or source with the other parts. Identity means unchanged. */
export type TranscriptPart = Readonly<{
  items: readonly RenderChatItem[];
  messages: readonly unknown[];
  claims: ReadonlySet<string>;
}>;

/** What the settled turns may not share with the turns that are still rebuilt. */
type SettledTurns = {
  runId: BuildChatItemsProps["runId"];
  parts: readonly TranscriptPart[];
  /** First message of the rebuilt window; the turn it opens only supplies context. */
  window: number;
  /** First message after the settled turns. */
  split: number;
  prompt: unknown;
  lead: readonly RenderChatItem[];
  history: unknown[];
  order: string[];
  completions: ReadonlySet<string>;
  seed?: ChatItemsFacts["seed"];
};

export type TranscriptProjection = {
  items: RenderChatItem[];
  facts: PrependFacts;
  parts?: readonly TranscriptPart[];
  settled?: SettledTurns;
};
type Previous = TranscriptProjection & { input: BuildChatItemsProps };
type Matching = {
  same: SameChatItem;
  stabilize: (previous: RenderChatItem[], next: RenderChatItem[]) => RenderChatItem[];
};

const messageRunIds = (message: unknown) =>
  [userTurnRunId(message), persistedSteerTargetRunId(message), transcriptRunId(message)].filter(
    (runId): runId is string => Boolean(runId),
  );

const messageClaims = (message: unknown) => [
  ...messageRunIds(message).map((runId) => `run:${runId}`),
  `source:${transcriptMessageSourceKey(message)}`,
];

const createPart = (
  items: readonly RenderChatItem[],
  messages: readonly unknown[],
): TranscriptPart => ({ items, messages, claims: new Set(messages.flatMap(messageClaims)) });

const joinItems = (parts: readonly TranscriptPart[]) => parts.flatMap(({ items }) => items);

const claimed = (parts: readonly TranscriptPart[], claims: Iterable<string>) =>
  [...claims].some((claim) => parts.some((part) => part.claims.has(claim)));

function splitParts(previous: Previous, items: number, messages: number) {
  const before: TranscriptPart[] = [];
  const after: TranscriptPart[] = [];
  let itemsLeft = items;
  let messagesLeft = messages;
  for (const part of previous.parts ?? [createPart(previous.items, previous.input.messages)]) {
    if (itemsLeft >= part.items.length) {
      before.push(part);
    } else if (itemsLeft <= 0) {
      after.push(part);
    } else {
      before.push(createPart(part.items.slice(0, itemsLeft), part.messages.slice(0, messagesLeft)));
      after.push(createPart(part.items.slice(itemsLeft), part.messages.slice(messagesLeft)));
    }
    itemsLeft -= part.items.length;
    messagesLeft -= part.messages.length;
  }
  return [before, after] as const;
}

/** Inputs that restyle a whole transcript, unlike those of a running reply. */
const readSettings = (input: BuildChatItemsProps) => ({
  locale: input.locale,
  archiveNotice: input.archiveNotice,
  fallbackRunError: input.fallbackRunError,
  projectAutomations: input.projectAutomations,
  showReasoning: input.showReasoning,
  canResend: input.canResend,
  showToolCalls: input.showToolCalls,
  persistCommentary: input.persistCommentary,
  revealedMessageKeys: input.revealedMessageKeys,
  replyPeople: input.replyPeople,
  replyLocalPerson: input.replyLocalPerson,
  searchOpen: input.searchOpen,
});

/** Adds an older page in front of turns that no longer change. */
function prependPage(
  previous: Previous,
  input: BuildChatItemsProps,
  order: ChatInputOrderState,
  { same, stabilize }: Matching,
): (TranscriptProjection & { parts: readonly TranscriptPart[] }) | null {
  const { items, facts } = previous;
  const added = input.messages.length - previous.input.messages.length;
  const page = prependOlderChatItems(
    { messages: previous.input.messages, items, facts },
    input,
    order,
    same,
  );
  if (!page) {
    return null;
  }
  const [, retained] = splitParts(previous, page.retainedFrom, page.retainedMessages);
  const head = stabilize(items.slice(0, page.retainedFrom), page.head);
  const first = createPart(head, input.messages.slice(0, added + page.retainedMessages));
  const next = [...head, ...items.slice(page.retainedFrom)];
  return {
    items: next,
    facts: page.facts,
    parts: claimed(retained, first.claims)
      ? [createPart(next, input.messages)]
      : [first, ...retained],
  };
}

function settlePage(
  settled: SettledTurns,
  previous: Previous,
  input: BuildChatItemsProps,
  order: ChatInputOrderState,
  matching: Matching,
): { settled: SettledTurns; facts: PrependFacts } | null {
  const { paneId, sessionKey } = input;
  const added = input.messages.length - previous.input.messages.length;
  const idle = {
    paneId,
    sessionKey,
    ...readSettings(input),
    toolMessages: [],
    streamSegments: [],
    stream: null,
    streamStartedAt: null,
  };
  const live = order.keys.length - settled.order.length;
  const history = previous.facts.history ?? [];
  const settledHistory = history.slice(0, Math.max(0, history.indexOf(settled.prompt)));
  const context = settledHistory.length - settled.history.length;
  const pageOrder = { ...order };
  const page = prependPage(
    {
      input: { ...idle, messages: previous.input.messages.slice(0, settled.split) },
      items: joinItems(settled.parts),
      parts: settled.parts,
      facts: { ...previous.facts, history: settledHistory, sourceKeys: undefined },
    },
    { ...idle, messages: input.messages.slice(0, added + settled.split) },
    pageOrder,
    matching,
  );
  if (!page) {
    return null;
  }
  return {
    facts: page.facts,
    settled: {
      ...settled,
      parts: page.parts,
      window: settled.window + added,
      split: settled.split + added,
      history: page.facts.history!.slice(0, page.facts.history!.length - context),
      order: pageOrder.keys.slice(0, pageOrder.keys.length - live),
    },
  };
}

const same = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

/** Attribution depends on the turn before, which the window's first turn does not have. */
const sameTurn = (left: readonly RenderChatItem[], right: readonly RenderChatItem[]) =>
  left.length === right.length &&
  left.every((item, index) => {
    const other = right[index]!;
    return item.kind === "group" && other.kind === "group"
      ? item.key === other.key &&
          item.messages.length === other.messages.length &&
          item.messages.every(({ message }, at) => same(message, other.messages[at]!.message))
      : same(item, other);
  });

function build(
  input: BuildChatItemsProps,
  from: number,
  people: Iterable<string>,
  order: ChatInputOrderState,
  seed: ChatItemsFacts["seed"],
) {
  const facts: ChatItemsFacts = { firsts: new Map(), indexedDividers: [], seed };
  const items = buildChatItems(
    {
      ...input,
      messages: input.messages.slice(from),
      replyPeople: [...(input.replyPeople ?? []), ...people],
    },
    order,
    "transcript",
    facts,
  );
  return { items, facts };
}

/** Whether everything still running belongs to the turns after the split. */
function staysRecent(
  input: BuildChatItemsProps,
  parts: readonly TranscriptPart[],
  split: number,
): boolean {
  const live = [...input.messages.slice(split), ...input.toolMessages];
  const owners = [
    input,
    input.reasoning,
    input.compactionStatus,
    input.liveContextHandoff,
    input.liveContinuation,
    input.subagentWait,
    ...input.streamSegments,
    ...(input.guardianNotices ?? []),
    ...(input.questionPrompts ?? []),
    ...(input.pendingInputs ?? []),
    ...(input.queue ?? []).flatMap(({ sendRunId, displayTargetRunId }) => [
      { runId: sendRunId },
      { runId: displayTargetRunId },
    ]),
    { runId: input.soleActiveRunId },
  ].flatMap((owner) => (owner?.runId ? [`run:${owner.runId}`] : []));
  return !claimed(parts, new Set([...owners, ...live.flatMap(messageClaims)]));
}

function settle(
  previous: Previous,
  order: ChatInputOrderState,
  sameItem: SameChatItem,
): SettledTurns | undefined {
  const { input, items, facts } = previous;
  const { messages } = input;
  const { history } = facts;
  if (!history) {
    return undefined;
  }
  const starts = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    for (const runId of messageRunIds(message)) {
      if (!starts.has(runId)) {
        starts.set(runId, index);
      }
    }
  }
  const prompts: { item: number; message: number; value: unknown }[] = [];
  let prompted = 0;
  let floor = messages.length;
  let scanned = messages.length;
  for (let index = items.length - 1; index > 0; index--) {
    const value = personPrompt(items[index])?.message;
    const message = value === undefined ? -1 : messages.lastIndexOf(value, scanned - 1);
    if (message < 0) {
      continue;
    }
    for (; scanned > message; scanned--) {
      for (const runId of messageRunIds(messages[scanned - 1])) {
        floor = Math.min(floor, starts.get(runId) ?? floor);
      }
    }
    prompted += 1;
    if (prompted > 1 && message <= floor) {
      prompts.push({ item: index, message, value });
      if (prompts.length === 2) {
        break;
      }
    }
  }
  const [first, lead] = prompts;
  if (!first || !lead?.message) {
    return undefined;
  }
  for (const seed of [undefined, facts.end]) {
    const window = build(input, lead.message, facts.people ?? [], { ...order }, seed);
    const start = promptIndex(window.items, first.value);
    const settledHistory = history.length - (window.facts.history?.length ?? 0);
    if (
      start > 0 &&
      window.facts.end?.model === facts.end?.model &&
      window.facts.end?.fallback === facts.end?.fallback &&
      window.items.length - start === items.length - first.item &&
      window.items
        .slice(start)
        .every((item, index) => sameSeamItem(items[first.item + index]!, item, sameItem))
    ) {
      const orderStart = order.keys.indexOf(personPrompt(items[lead.item])!.key);
      const [parts] = splitParts(previous, first.item, first.message);
      return orderStart < 0
        ? undefined
        : {
            runId: input.runId,
            parts,
            window: lead.message,
            split: first.message,
            prompt: first.value,
            lead: window.items.slice(0, start),
            history: history.slice(0, settledHistory),
            order: order.keys.slice(0, orderStart),
            completions: new Set(window.facts.completionIds),
            seed,
          };
    }
  }
  return undefined;
}

/** Projects a changed transcript from the previous one, or returns null when it must be rebuilt. */
export function updateChatItems(
  previous: Previous,
  input: BuildChatItemsProps,
  order: ChatInputOrderState,
  matching: Matching,
): TranscriptProjection | null {
  const { input: before } = previous;
  let { facts } = previous;
  const added = input.messages.length - before.messages.length;
  const older =
    added > 0 && added < input.messages.length && input.messages[added] === before.messages[0];
  if (older && sameChatItemsStructuralInput(before, { ...input, messages: before.messages })) {
    const page = prependPage(previous, input, order, matching);
    if (page) {
      return page;
    }
  }
  if (
    input.searchOpen ||
    input.initialTurnId ||
    input.guardianNotices?.some((notice) => notice.permissionMissing) ||
    !sameChatItemsStructuralInput(before, { ...before, ...readSettings(input) })
  ) {
    return null;
  }
  let settled =
    previous.settled?.runId === input.runId
      ? previous.settled
      : settle(previous, order, matching.same);
  if (settled && older) {
    const page = settlePage(settled, previous, input, order, matching);
    settled = page?.settled;
    facts = page?.facts ?? facts;
  }
  if (!settled || input.messages.length <= settled.split) {
    return null;
  }
  const { parts, split } = settled;
  const from = older ? added : 0;
  if (
    before.messages
      .slice(0, split - from + 1)
      .some((message, index) => message !== input.messages[from + index])
  ) {
    return null;
  }
  if (!staysRecent(input, parts, split)) {
    return null;
  }
  const nextOrder = { ...order };
  const { items, facts: latest } = build(
    input,
    settled.window,
    facts.people ?? [],
    nextOrder,
    settled.seed,
  );
  const start = promptIndex(items, settled.prompt);
  if (
    start < 0 ||
    !sameTurn(items.slice(0, start), settled.lead) ||
    latest.indexedDividers.length > 0 ||
    (latest.people?.size ?? 0) >= 2 !== (facts.people?.size ?? 0) >= 2 ||
    [...latest.firsts].some(([key, message]) => (facts.firsts.get(key) ?? message) !== message) ||
    [...(latest.completionIds ?? [])].some((id) => !settled.completions.has(id))
  ) {
    return null;
  }
  order.keys = [...settled.order, ...nextOrder.keys];
  order.targets = nextOrder.targets;
  order.unresolved = nextOrder.unresolved;
  const head = joinItems(parts);
  const tail = matching.stabilize(
    previous.items.slice(previous.items.indexOf(head.at(-1)!) + 1),
    items.slice(start),
  );
  return {
    items: [...head, ...tail],
    parts: [...parts, createPart(tail, input.messages.slice(split))],
    settled,
    facts: {
      ...latest,
      history: [...settled.history, ...(latest.history ?? [])],
      firsts: new Map([...facts.firsts, ...latest.firsts]),
      completionIds: new Set([...(facts.completionIds ?? []), ...(latest.completionIds ?? [])]),
      indexedDividers: facts.indexedDividers,
      prompts: new Map([...(facts.prompts ?? []), ...(latest.prompts ?? [])]),
      lastReplyByPromptRun: new Map([
        ...(facts.lastReplyByPromptRun ?? []),
        ...(latest.lastReplyByPromptRun ?? []),
      ]),
    },
  };
}
