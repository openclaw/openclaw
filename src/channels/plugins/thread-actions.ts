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
): { action: ChannelMessageActionName; args: Record<string, unknown> } {
  const operations = plugin?.threading?.operations;
  const adapt = () =>
    plugin?.actions?.resolveCliActionRequest?.({ action, args }) ?? { action, args };
  function finishReply(request: ReturnType<typeof adapt>, typedRoot?: string) {
    const { cliThreadRootMessageId: _preview, ...options } = request.args;
    // SDK readers prefer an own camel-case key, even when unset. Remove
    // absent values from the dispatch payload before comparing the IDs.
    for (const key of messageIdKeys) {
      if (options[key] == null) {
        delete options[key];
      }
    }
    const fields = messageIdKeys.filter((key) => Object.hasOwn(options, key));
    const [field, other] = fields;
    const aliases = plugin?.actions?.messageActionTargetAliases?.[request.action];
    // A hook can declare one spelling as a destination and the other as
    // a resource. Dispatch validates the destination against target. Neither is a root.
    const destinations = aliases?.deliveryTargetAliases;
    if (
      field &&
      other &&
      aliases &&
      destinations &&
      fields.every((key) => aliases.aliases.includes(key)) &&
      destinations.includes(field) !== destinations.includes(other)
    ) {
      return { action: request.action, args: options };
    }
    // Each key is present, so the SDK reads that exact spelling. Compare
    // its canonical ID without changing the plugin's original values.
    const id = field && readStringOrNumberParam(options, field);
    if (other && (!id || id !== readStringOrNumberParam(options, other))) {
      throw new Error("Use one message ID for the thread root and replyTo for a separate quote.");
    }
    const root =
      typedRoot ??
      (!operations?.reply && fields.some((key) => !aliases?.aliases.includes(key))
        ? id
        : undefined);
    // Only this resolver can supply the preview anchor. A hook can copy
    // its input, but cannot turn a resource alias into a routing decision.
    if (args.dryRun === true && root) {
      options.cliThreadRootMessageId = root;
    }
    return { action: request.action, args: options };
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
      // The hook validates and translates plugin options. A copied alias must
      // never restore a second destination after the adapter resolved it.
      const options = { ...adapt().args };
      const aliases = plugin?.actions?.messageActionTargetAliases?.[operations.reply.action];
      // A resolver without a delivery list owns the entire alias set. Mixed
      // resource and delivery aliases must declare which fields route the send.
      const deliveryAliases =
        aliases?.deliveryTargetAliases ?? (aliases?.resolveDeliveryTarget ? aliases.aliases : []);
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
      // A translated quote can be a resource. Only an explicit root from
      // resolveTarget owns both message ID spellings and the preview anchor.
      for (const key of messageIdKeys) {
        if (messageId || !aliases?.aliases.includes(key)) {
          delete options[key];
        }
      }
      if (messageId) {
        options.messageId = messageId;
      }
      return finishReply(
        { action: operations.reply.action, args: { ...options, ...destination } },
        messageId,
      );
    }
    if (threadId !== undefined) {
      throw new Error("This channel does not accept a separate --thread-id for thread replies.");
    }
  }
  const request = adapt();
  if (
    action === "thread-reply" &&
    request.action === "thread-reply" &&
    plugin?.actions?.resolveCliActionRequest
  ) {
    return finishReply(request);
  }
  return action === "thread-create" && operations?.create
    ? { action: operations.create, args: request.args }
    : request;
}
