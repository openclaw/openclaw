import { readStringOrNumberParam } from "../../agents/tools/common.js";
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
const messageIdKeys = ["messageId", "message_id"] as const;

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
): { action: ChannelMessageActionName; args: Record<string, unknown>; rootMessageId?: string } {
  const operations = plugin?.threading?.operations;
  const adapt = () => {
    const request = plugin?.actions?.resolveCliActionRequest?.({ action, args }) ?? {
      action,
      args,
    };
    const { cliThreadRootMessageId: _preview, ...options } = request.args;
    return { action: request.action, args: options };
  };
  function finishReply(
    request: ReturnType<typeof adapt>,
    destination?: ReturnType<NonNullable<ChannelThreadOperations["reply"]>["resolveTarget"]>,
  ) {
    const aliases = plugin?.actions?.messageActionTargetAliases?.[request.action];
    const deliveryAliases =
      aliases?.deliveryTargetAliases ?? (aliases?.resolveDeliveryTarget ? aliases.aliases : []);
    const options = request.args;
    if (destination) {
      const { messageId, ...address } = destination;
      for (const key of [
        "to",
        "channelId",
        "channel_id",
        "threadId",
        "thread_id",
        ...deliveryAliases,
      ]) {
        delete options[key];
      }
      for (const key of messageIdKeys) {
        if (messageId || !aliases?.aliases.includes(key)) {
          delete options[key];
        }
      }
      if (messageId) {
        options.messageId = messageId;
      }
      Object.assign(options, address);
    }
    for (const key of messageIdKeys) {
      if (options[key] == null) {
        delete options[key];
      }
    }
    const ids = messageIdKeys
      .filter((key) => Object.hasOwn(options, key) && !deliveryAliases.includes(key))
      .map((key) => ({
        id: readStringOrNumberParam(options, key),
        aliased: aliases?.aliases.includes(key),
      }));
    const [first, second] = ids;
    if (first && second) {
      const different = first.id !== second.id;
      const twoRoots = !first.aliased && !second.aliased;
      if (!first.id || !second.id || (different && twoRoots)) {
        throw new Error("Use one message ID for the thread root and replyTo for a separate quote.");
      }
      if (different && !aliases?.deliveryTargetAliases) {
        return request;
      }
    }
    const root = destination ? destination.messageId : ids.find((field) => !field.aliased)?.id;
    return args.dryRun === true && root ? { ...request, rootMessageId: root } : request;
  }
  if (action === "thread-reply") {
    const { target, threadId } = args;
    if (operations?.reply) {
      if (
        typeof target !== "string" ||
        !target.trim() ||
        (threadId !== undefined && (typeof threadId !== "string" || !threadId.trim()))
      ) {
        throw new Error("Provide a thread destination and a nonempty --thread-id when needed.");
      }
      const { messageId: rawMessageId, ...destination } = operations.reply.resolveTarget({
        target: target.trim(),
        threadId: threadId?.trim(),
        replyTo: typeof args.replyTo === "string" ? args.replyTo.trim() || undefined : undefined,
      });
      const messageId = rawMessageId?.trim();
      if (
        !destination.target.trim() ||
        destination.threadId?.trim() === "" ||
        messageId === "" ||
        (operations.reply.action === "reply" && !messageId)
      ) {
        throw new Error("The channel could not resolve a thread destination.");
      }
      return finishReply(
        { action: operations.reply.action, args: adapt().args },
        { ...destination, messageId },
      );
    }
    if (threadId !== undefined) {
      throw new Error("This channel does not accept a separate --thread-id for thread replies.");
    }
  }
  const request = adapt();
  if (
    action === "thread-reply" &&
    (request.action === "thread-reply" || request.action === "reply") &&
    plugin?.actions?.resolveCliActionRequest
  ) {
    return finishReply(request);
  }
  return action === "thread-create" && operations?.create
    ? { action: operations.create, args: request.args }
    : request;
}
