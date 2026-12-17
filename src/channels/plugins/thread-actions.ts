import {
  type ChannelMessageActionName,
  resolveChannelMessageActionFacts,
} from "./message-action-names.js";
import type { ChannelThreadingAdapter } from "./types.core.js";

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
    | (K extends "create" ? "topic-create" : K extends "reply" ? "send" : never);
};

const operations = Object.keys(threadCommands) as ThreadOperation[];
const commandNames = new Set<string>(Object.values(threadCommands));

export function resolveActionThreadTarget(
  action: ChannelMessageActionName,
  threading?: ChannelThreadingAdapter,
) {
  return (
    resolveChannelMessageActionFacts(action)?.threadTarget ??
    // A target-addressed sticker goes to the thread itself. Side-band channels
    // declare a reader only when their sticker handler accepts a topic.
    (threading?.deliveryThreadIds?.[action] ||
    (action === "sticker" && threading?.isThreadAddressedByTarget)
      ? "delivery"
      : undefined)
  );
}

export function isCliThreadAction(action: string): action is CliThreadAction {
  return commandNames.has(action);
}

export function resolveThreadActions(
  available: readonly ChannelMessageActionName[],
  declared: ChannelThreadActions = {},
): ChannelThreadActions {
  return Object.fromEntries(
    operations.flatMap((operation) => {
      const action = declared[operation] ?? threadCommands[operation];
      return available.includes(action) ? [[operation, action]] : [];
    }),
  );
}
