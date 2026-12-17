import {
  type ChannelMessageActionName,
  resolveChannelMessageActionFacts,
} from "./message-action-names.js";
import type { ChannelThreadingAdapter } from "./types.core.js";
import type { ChannelPlugin } from "./types.plugin.js";

const threadCommands = {
  create: "thread-create",
  list: "thread-list",
  reply: "thread-reply",
  edit: "topic-edit",
  close: "thread-close",
  reopen: "thread-reopen",
  hide: "thread-hide",
  unhide: "thread-unhide",
  delete: "thread-delete",
} as const satisfies Record<string, ChannelMessageActionName>;

type ThreadOperation = keyof typeof threadCommands;
export type CliThreadAction = (typeof threadCommands)[ThreadOperation];
export type ChannelThreadActions = {
  [K in ThreadOperation]?:
    | (typeof threadCommands)[K]
    | (K extends "create" ? "topic-create" : K extends "reply" ? "send" | "reply" : never);
};

export type ChannelThreadOperations = Omit<ChannelThreadActions, "reply"> & {
  reply?: {
    action: NonNullable<ChannelThreadActions["reply"]>;
    resolveTarget: (input: { target: string; threadId?: string; replyTo?: string }) => {
      target: string;
      threadId?: string;
      messageId?: string;
    };
  };
};

const operationNames = Object.keys(threadCommands) as ThreadOperation[];
const commandNames = new Set<string>(Object.values(threadCommands));

export function resolveActionThreadTarget(
  action: ChannelMessageActionName,
  threading?: ChannelThreadingAdapter,
) {
  return (
    resolveChannelMessageActionFacts(action)?.threadTarget ??
    (threading?.deliveryThreadIds?.[action] ||
    (action === "sticker" && threading?.isThreadAddressedByTarget)
      ? "delivery"
      : undefined)
  );
}

type DeliveryChannel = Pick<ChannelPlugin, "id" | "capabilities" | "threading">;

export function acceptsDeliveryThreadId(plugin: Partial<DeliveryChannel>): boolean {
  // Catalogs can include partial channel descriptors. Only a declared opt-out
  // or a message-only reply changes the existing delivery contract.
  return plugin.capabilities?.threads !== false && plugin.threading?.operations?.reply?.action !== "reply";
}

export function deliveryThreadIssue(plugin: DeliveryChannel, threadId: unknown): string | undefined {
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
      const action = routes[operation] ?? threadCommands[operation];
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
