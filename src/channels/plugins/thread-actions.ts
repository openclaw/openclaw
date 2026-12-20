import {
  CHANNEL_THREAD_COMMANDS,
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

export type DeliveryChannel = Pick<ChannelPlugin, "id" | "capabilities" | "threading">;

export function acceptsDeliveryThreadId(plugin: Partial<DeliveryChannel>): boolean {
  // Catalogs can include partial channel descriptors. Only a declared opt-out
  // or a message-only reply changes the existing delivery contract.
  return (
    plugin.capabilities?.threads !== false &&
    plugin.threading?.operations?.reply?.action !== "reply"
  );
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
