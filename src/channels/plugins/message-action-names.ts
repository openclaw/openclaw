import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type ChannelMessageActionReadPolicy =
  | { readonly kind: "none" }
  | {
      readonly kind: "conversation-read";
      readonly targetlessCache: "deny" | "bundled-current-context";
    };

type ChannelMessageActionFacts = {
  readonly readPolicy: ChannelMessageActionReadPolicy;
  readonly targetMode: "to" | "channelId" | "none";
  readonly optionalTarget?: true;
  readonly fencedRead?: true;
  readonly readOnly?: true;
  readonly sendsContent?: true;
  readonly scheduledWrite?: "operator" | "provider";
  readonly crossContext?: "marker" | "guard";
  readonly threadTarget?: "explicit" | "contextual" | "no-inherit" | "delivery" | "parent";
  readonly bindThreadAccount?: true;
  readonly preferChannelId?: true;
  readonly operatorOnly?: true;
};

const NO_CONVERSATION_READ = { readPolicy: { kind: "none" }, targetMode: "none" } as const;
const CONVERSATION_READ = {
  readPolicy: { kind: "conversation-read", targetlessCache: "deny" },
  targetMode: "to",
} as const;
const RETRIEVAL = {
  ...CONVERSATION_READ,
  targetMode: "none",
  fencedRead: true,
  readOnly: true,
} as const;
const TARGETED_RETRIEVAL = { ...RETRIEVAL, targetMode: "to" } as const;
const CONTENT_SEND = {
  ...NO_CONVERSATION_READ,
  targetMode: "to",
  sendsContent: true,
  threadTarget: "delivery",
  crossContext: "marker",
} as const;
const MARKED_CONTENT = {
  ...NO_CONVERSATION_READ,
  targetMode: "to",
  crossContext: "marker",
} as const;
const GUARDED_ACTION = {
  ...NO_CONVERSATION_READ,
  targetMode: "to",
  crossContext: "guard",
} as const;
const BOUND_THREAD_ACTION = { ...GUARDED_ACTION, bindThreadAccount: true } as const;
const THREAD_CREATE = {
  ...BOUND_THREAD_ACTION,
  threadTarget: "parent",
  preferChannelId: true,
} as const;
const THREAD_CONTROL = { ...BOUND_THREAD_ACTION, threadTarget: "explicit" } as const;
const TARGETED_ACTION = { ...NO_CONVERSATION_READ, targetMode: "to" } as const;
const CHANNEL_TARGETED_ACTION = { ...NO_CONVERSATION_READ, targetMode: "channelId" } as const;
const PROVIDER_WRITE = {
  ...CONVERSATION_READ,
  scheduledWrite: "provider",
  crossContext: "guard",
} as const;

const CHANNEL_MESSAGE_ACTION_DEFINITIONS = [
  { name: "send", ...CONTENT_SEND },
  { name: "broadcast", ...NO_CONVERSATION_READ },
  { name: "poll", ...MARKED_CONTENT, threadTarget: "delivery" },
  { name: "poll-vote", ...CONVERSATION_READ, crossContext: "guard" },
  { name: "react", ...CONVERSATION_READ },
  { name: "reactions", ...TARGETED_RETRIEVAL },
  { name: "read", ...TARGETED_RETRIEVAL },
  { name: "edit", ...PROVIDER_WRITE },
  { name: "unsend", ...CONVERSATION_READ },
  { name: "reply", ...MARKED_CONTENT, threadTarget: "delivery" },
  { name: "sendWithEffect", ...CONTENT_SEND },
  { name: "renameGroup", ...TARGETED_ACTION },
  { name: "setGroupIcon", ...TARGETED_ACTION },
  { name: "addParticipant", ...TARGETED_ACTION },
  { name: "removeParticipant", ...TARGETED_ACTION },
  { name: "leaveGroup", ...TARGETED_ACTION },
  { name: "sendAttachment", ...CONTENT_SEND },
  { name: "delete", ...PROVIDER_WRITE },
  { name: "pin", ...PROVIDER_WRITE },
  { name: "unpin", ...PROVIDER_WRITE },
  { name: "list-pins", ...TARGETED_RETRIEVAL },
  { name: "permissions", ...TARGETED_RETRIEVAL },
  { name: "thread-create", ...THREAD_CREATE },
  { name: "thread-list", ...RETRIEVAL, threadTarget: "no-inherit", optionalTarget: true },
  { name: "thread-reply", ...CONTENT_SEND, preferChannelId: true },
  { name: "thread-close", ...THREAD_CONTROL },
  { name: "thread-reopen", ...THREAD_CONTROL },
  { name: "thread-hide", ...THREAD_CONTROL },
  { name: "thread-unhide", ...THREAD_CONTROL },
  { name: "thread-delete", ...THREAD_CONTROL, operatorOnly: true },
  { name: "search", ...RETRIEVAL },
  { name: "sticker", ...MARKED_CONTENT },
  {
    name: "sticker-search",
    ...RETRIEVAL,
    readPolicy: { kind: "conversation-read", targetlessCache: "bundled-current-context" },
  },
  { name: "member-info", ...RETRIEVAL },
  { name: "role-info", ...RETRIEVAL },
  { name: "emoji-list", ...RETRIEVAL },
  { name: "emoji-upload", ...NO_CONVERSATION_READ },
  { name: "sticker-upload", ...NO_CONVERSATION_READ },
  { name: "role-add", ...NO_CONVERSATION_READ },
  { name: "role-remove", ...NO_CONVERSATION_READ },
  { name: "channel-info", ...RETRIEVAL, targetMode: "channelId" },
  { name: "channel-list", ...RETRIEVAL },
  { name: "channel-create", ...NO_CONVERSATION_READ },
  { name: "conversation-open", ...NO_CONVERSATION_READ },
  { name: "channel-edit", ...CHANNEL_TARGETED_ACTION, scheduledWrite: "operator" },
  { name: "channel-delete", ...CHANNEL_TARGETED_ACTION },
  { name: "channel-move", ...CHANNEL_TARGETED_ACTION },
  { name: "category-create", ...NO_CONVERSATION_READ },
  { name: "category-edit", ...NO_CONVERSATION_READ },
  { name: "category-delete", ...NO_CONVERSATION_READ },
  { name: "topic-create", ...THREAD_CREATE },
  { name: "topic-edit", ...BOUND_THREAD_ACTION, threadTarget: "contextual", preferChannelId: true },
  { name: "voice-status", ...RETRIEVAL },
  { name: "event-list", ...RETRIEVAL },
  { name: "event-create", ...NO_CONVERSATION_READ },
  { name: "timeout", ...NO_CONVERSATION_READ },
  { name: "kick", ...NO_CONVERSATION_READ },
  { name: "ban", ...NO_CONVERSATION_READ },
  { name: "set-profile", ...NO_CONVERSATION_READ },
  { name: "set-presence", ...NO_CONVERSATION_READ },
  { name: "download-file", ...RETRIEVAL, threadTarget: "no-inherit" },
  { name: "upload-file", ...CONTENT_SEND },
] as const satisfies readonly ({ readonly name: string } & ChannelMessageActionFacts)[];

type ActionNames<Definitions extends readonly { readonly name: string }[]> = {
  -readonly [Index in keyof Definitions]: Definitions[Index]["name"];
};

export const CHANNEL_MESSAGE_ACTION_NAMES: Readonly<
  ActionNames<typeof CHANNEL_MESSAGE_ACTION_DEFINITIONS>
> =
  // SAFETY: Mapping each row's name preserves the exact tuple order and length.
  CHANNEL_MESSAGE_ACTION_DEFINITIONS.map(({ name }) => name) as ActionNames<
    typeof CHANNEL_MESSAGE_ACTION_DEFINITIONS
  >;

export type ChannelMessageActionName = (typeof CHANNEL_MESSAGE_ACTION_NAMES)[number];

export const CHANNEL_THREAD_COMMANDS = Object.freeze({
  create: "thread-create",
  list: "thread-list",
  reply: "thread-reply",
  edit: "topic-edit",
  close: "thread-close",
  reopen: "thread-reopen",
  hide: "thread-hide",
  unhide: "thread-unhide",
  delete: "thread-delete",
} as const satisfies Record<string, ChannelMessageActionName>);

export type ChannelThreadActions = {
  [K in keyof typeof CHANNEL_THREAD_COMMANDS]?:
    | (typeof CHANNEL_THREAD_COMMANDS)[K]
    | (K extends "create" ? "topic-create" : K extends "reply" ? "send" | "reply" : never);
};

const CHANNEL_MESSAGE_ACTION_FACTS = new Map<string, ChannelMessageActionFacts>(
  CHANNEL_MESSAGE_ACTION_DEFINITIONS.map((action) => [action.name, action]),
);

export function resolveChannelMessageActionFacts(
  action: unknown,
): ChannelMessageActionFacts | undefined {
  return typeof action === "string" ? CHANNEL_MESSAGE_ACTION_FACTS.get(action) : undefined;
}

export function isChannelMessageActionName(action: string): action is ChannelMessageActionName {
  return CHANNEL_MESSAGE_ACTION_FACTS.has(action);
}

export function isBoundThreadControl(action: string): action is ChannelMessageActionName {
  const facts = resolveChannelMessageActionFacts(action);
  return facts?.bindThreadAccount === true && !facts.operatorOnly;
}

export function isMessageToolSendActionName(action: unknown): boolean {
  const normalized = normalizeOptionalString(action) ?? "";
  return resolveChannelMessageActionFacts(normalized)?.sendsContent === true;
}
