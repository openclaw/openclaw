import type { ChannelMessageActionName } from "./message-action-names.js";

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

export function isCliThreadAction(action: string): action is CliThreadAction {
  return commandNames.has(action);
}

export function resolveThreadActions(
  available: readonly ChannelMessageActionName[],
  declared: ChannelThreadActions = {},
): ChannelThreadActions {
  const routes: ChannelThreadActions = { ...threadCommands, ...declared };
  for (const operation of operations) {
    const action = routes[operation];
    if (!action || !available.includes(action)) {
      delete routes[operation];
    }
  }
  return routes;
}
