import type { Static } from "typebox";
import { Type } from "typebox";
import { SESSION_VIEWER_PRESENCE_MAX_KEYS } from "../session-limits.js";
import { closedObject } from "./closed-object.js";
import { ChatSendSessionKeyString, NonEmptyString } from "./primitives.js";

export { SESSION_VIEWER_PRESENCE_MAX_KEYS } from "../session-limits.js";

/** Replaces the sessions this connection is currently rendering. */
export const SessionsViewerPresenceSetParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKeys: Type.Array(ChatSendSessionKeyString, {
    maxItems: SESSION_VIEWER_PRESENCE_MAX_KEYS,
  }),
});

/** Canonical session keys retained for this connection's viewer presence. */
export const SessionsViewerPresenceSetResultSchema = closedObject({
  sessionKeys: Type.Array(ChatSendSessionKeyString, {
    maxItems: SESSION_VIEWER_PRESENCE_MAX_KEYS,
  }),
});

/** Reports a window focus on sessions this connection is rendering, with the same key limits. */
export const SessionsViewerPresenceFocusedParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKeys: Type.Array(ChatSendSessionKeyString, {
    maxItems: SESSION_VIEWER_PRESENCE_MAX_KEYS,
  }),
});

export const SessionsViewerPresenceFocusedResultSchema = closedObject({});

export const SessionsNewChatShownParamsSchema = closedObject({
  agentId: NonEmptyString,
  model: Type.Optional(NonEmptyString),
  /** The harness picked with that model, as sessions.create takes it. */
  agentRuntime: Type.Optional(NonEmptyString),
  shown: Type.Optional(Type.Boolean()),
});

export const SessionsNewChatShownResultSchema = closedObject({});

export type SessionsViewerPresenceSetParams = Static<typeof SessionsViewerPresenceSetParamsSchema>;
export type SessionsViewerPresenceSetResult = Static<typeof SessionsViewerPresenceSetResultSchema>;
export type SessionsViewerPresenceFocusedParams = Static<
  typeof SessionsViewerPresenceFocusedParamsSchema
>;
export type SessionsViewerPresenceFocusedResult = Static<
  typeof SessionsViewerPresenceFocusedResultSchema
>;
export type SessionsNewChatShownParams = Static<typeof SessionsNewChatShownParamsSchema>;
export type SessionsNewChatShownResult = Static<typeof SessionsNewChatShownResultSchema>;
