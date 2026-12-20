import {
  CHANNEL_THREAD_COMMANDS,
  resolveChannelMessageActionFacts,
  type ChannelMessageActionName,
  type ChannelThreadActions,
} from "./message-action-names.js";
import type { ChannelThreadOperations } from "./types.core.js";
import type { ChannelPlugin } from "./types.plugin.js";

type ThreadOperation = keyof typeof CHANNEL_THREAD_COMMANDS;
export type CliThreadAction = (typeof CHANNEL_THREAD_COMMANDS)[ThreadOperation];

// SAFETY: the frozen command map has exactly the own string keys in ThreadOperation.
const operationNames = Object.keys(CHANNEL_THREAD_COMMANDS) as ThreadOperation[];
const commandNames = new Set<string>(Object.values(CHANNEL_THREAD_COMMANDS));

export type DeliveryChannel = Pick<
  ChannelPlugin,
  "id" | "capabilities" | "threading" | "messaging"
>;

export function acceptsDeliveryThreadId(plugin: Partial<DeliveryChannel>): boolean {
  return plugin.capabilities?.threads !== false && plugin.threading?.acceptsThreadId !== false;
}

export function deliveryThreadIssue(
  plugin: DeliveryChannel,
  threadId: unknown,
): string | undefined {
  if (threadId == null) {
    return undefined;
  }
  if (!acceptsDeliveryThreadId(plugin)) {
    return plugin.threading?.operations?.reply?.action === "reply"
      ? `Use a native reply with a message ID on ${plugin.id} instead of sending with threadId.`
      : `Channel ${plugin.id} does not support thread delivery. Remove threadId to send to the conversation.`;
  }
  if (!(typeof threadId === "string" && threadId.trim()) && !Number.isSafeInteger(threadId)) {
    return "Pass threadId as a nonempty string or safe integer.";
  }
  return undefined;
}

export function assertDeliveryThreadId(plugin: DeliveryChannel, threadId: unknown) {
  const issue = deliveryThreadIssue(plugin, threadId);
  if (issue) {
    throw new Error(issue);
  }
}

const unresolvedThreadMessage =
  "Select a thread that belongs to this recipient. To send to the conversation, omit threadId.";

export function applyMessageThreadId(
  args: Record<string, unknown>,
  id: unknown,
  delivery: boolean,
  plugin?: DeliveryChannel,
) {
  if (id == null) {
    throw new Error(unresolvedThreadMessage);
  }
  if (delivery && plugin) {
    assertDeliveryThreadId(plugin, id);
  }
  if (typeof id === "number" && !Number.isSafeInteger(id)) {
    throw new Error("Pass threadId as a string or safe integer.");
  }
  if (typeof id !== "string" && typeof id !== "number") {
    return undefined;
  }
  const value = String(id);
  const threadId = delivery ? value.trim() : value;
  args.threadId = threadId;
  return threadId;
}

export function prepareActionThreadId(
  action: ChannelMessageActionName,
  args: Record<string, unknown>,
  plugin: DeliveryChannel | undefined,
  delivery: boolean,
  source: "action" | "transport" = "action",
) {
  const selected = plugin?.threading?.deliveryThreadIds?.[action]?.(args, source);
  if (typeof selected === "function") {
    if (
      !plugin?.threading?.resolveCurrentChannelId ||
      resolveChannelMessageActionFacts(action)?.targetMode !== "to"
    ) {
      throw new Error("A scoped thread ID requires a resolvable recipient.");
    }
    if (
      selected.scopedThreadId !== undefined &&
      (typeof selected.scopedThreadId !== "string" || !selected.scopedThreadId.trim())
    ) {
      throw new Error("Pass a nonempty scoped thread ID for the selected recipient.");
    }
    return selected;
  }
  const raw = args.threadId;
  if (delivery && selected === undefined && typeof raw === "string" && !raw.trim()) {
    delete args.threadId;
  } else if (selected !== undefined || raw != null) {
    applyMessageThreadId(args, selected === undefined ? raw : selected, delivery, plugin);
  }
  return undefined;
}

export type PreparedDeliveryThread = {
  to: string;
  threadId: string;
  scopedThreadId?: string;
};

function matchesThreadRecipient(plugin: DeliveryChannel, selected: string, to: string) {
  if (selected === to) {
    return true;
  }
  // Directory and wire addresses can differ. Only the selected plugin can
  // establish that both still identify the same recipient.
  const normalize = plugin.messaging?.normalizeTarget;
  const expected = normalize?.(selected)?.trim();
  return Boolean(expected && expected === normalize?.(to)?.trim());
}

export function resolveTransportThreadId<T extends string | number>(
  plugin: DeliveryChannel,
  action: "send" | "poll",
  to: string,
  threadId: T | undefined,
  prepared?: PreparedDeliveryThread,
) {
  if (prepared) {
    if (prepared.threadId !== threadId || !matchesThreadRecipient(plugin, prepared.to, to)) {
      throw new Error(
        "The recipient or thread changed after thread selection. Confirm the intended recipient and select a thread in that conversation before trying again.",
      );
    }
    return threadId;
  }
  if (threadId == null || !plugin.threading?.deliveryThreadIds?.[action]) {
    return threadId;
  }
  const args: Record<string, unknown> = { to, threadId };
  const select = prepareActionThreadId(action, args, plugin, true, "transport");
  if (select) {
    applyMessageThreadId(args, select(to), true, plugin);
  }
  if (typeof args.threadId !== "string") {
    throw new Error(unresolvedThreadMessage);
  }
  return args.threadId;
}

export function isCliThreadAction(action: string): action is CliThreadAction {
  return commandNames.has(action);
}

export function resolveThreadActions(
  available: readonly ChannelMessageActionName[],
  declared: ChannelThreadOperations = {},
): ChannelThreadActions {
  const { reply, ...native } = declared;
  const routes: ChannelThreadActions = { ...native, reply: reply?.action };
  return Object.fromEntries(
    operationNames.flatMap((operation) => {
      const action = routes[operation] ?? CHANNEL_THREAD_COMMANDS[operation];
      return available.includes(action) ? [[operation, action]] : [];
    }),
  );
}

export function resolveCliThreadAction(
  plugin: Pick<ChannelPlugin, "actions" | "threading"> | undefined,
  action: CliThreadAction,
  args: Record<string, unknown>,
): { action: ChannelMessageActionName; args: Record<string, unknown> } {
  const operations = plugin?.threading?.operations;
  if (action === "thread-reply") {
    const { target, threadId, ...rest } = args;
    if (operations?.reply) {
      if (
        typeof target !== "string" ||
        !target.trim() ||
        (threadId !== undefined && (typeof threadId !== "string" || !threadId.trim()))
      ) {
        throw new Error("Provide a thread destination and a nonempty --thread-id when needed.");
      }
      const resolved = operations.reply.resolveTarget({
        target: target.trim(),
        threadId: threadId?.trim(),
        replyTo: typeof args.replyTo === "string" ? args.replyTo.trim() || undefined : undefined,
      });
      if (
        !resolved.target.trim() ||
        resolved.threadId?.trim() === "" ||
        resolved.messageId?.trim() === "" ||
        (operations.reply.action === "reply" && !resolved.messageId)
      ) {
        throw new Error("The channel could not resolve a thread destination.");
      }
      return { action: operations.reply.action, args: { ...rest, ...resolved } };
    }
    if (threadId !== undefined) {
      throw new Error("This channel does not accept a separate --thread-id for thread replies.");
    }
  }
  const request = plugin?.actions?.resolveCliActionRequest?.({ action, args }) ?? { action, args };
  return action === "thread-create" && operations?.create
    ? { action: operations.create, args: request.args }
    : request;
}
