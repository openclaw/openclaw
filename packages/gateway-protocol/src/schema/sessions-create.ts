import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { HumanMentionsSchema } from "./human-mentions.js";
import { ChatAttachmentsSchema } from "./logs-chat.js";
import { NonEmptyString, SessionLabelString } from "./primitives.js";
import { SessionCommunicationPolicySchema } from "./sessions-communication.js";
import {
  CyberAccessProgramSchema,
  SessionDeviceFolderSchema,
  SessionPermissionModeSchema,
  SessionRepositorySourceSchema,
  SessionToolOverridesSchema,
} from "./sessions-row.js";
import { SessionVisibilitySchema } from "./sessions-sharing-values.js";

export {
  SESSION_CREATE_RETRY_WINDOW_MS,
  SESSION_CREATE_IDEMPOTENCY_RETENTION_MS,
} from "../session-limits.js";

export const SessionsCreateParamsSchema = closedObject({
  key: Type.Optional(NonEmptyString),
  idempotencyKey: Type.Optional(NonEmptyString),
  agentId: Type.Optional(NonEmptyString),
  surface: Type.Optional(
    Type.Union([Type.Literal("plugin-dock"), Type.Literal("side-chat")], {
      description:
        "Immutable origin for a new operator-created conversation. Side chat requires a parent fork. Preserves creator identity and permissions; ignored when adopting an existing session.",
    }),
  ),
  label: Type.Optional(SessionLabelString),
  displayName: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 500,
      description:
        "Prepared presentation title for a newly created session. Unlike label it is not unique and never claims a label; ignored when adopting an existing key.",
    }),
  ),
  titleSource: Type.Optional(
    Type.String({
      maxLength: 1_000,
      description:
        "Submitted topic for background naming when the first turn is sent separately. Does not start a turn; ignored when adopting an existing session.",
    }),
  ),
  category: Type.Optional(SessionLabelString),
  model: Type.Optional(NonEmptyString),
  agentRuntime: Type.Optional(NonEmptyString),
  contextWindow: Type.Optional(NonEmptyString),
  thinkingLevel: Type.Optional(NonEmptyString),
  cyberAccessProgram: Type.Optional(Type.Union([CyberAccessProgramSchema, Type.Null()])),
  fastMode: Type.Optional(
    Type.Union([Type.Boolean(), Type.Literal("auto"), Type.Literal("ultrafast")]),
  ),
  permissionMode: Type.Optional(SessionPermissionModeSchema),
  communication: Type.Optional(SessionCommunicationPolicySchema),
  toolOverrides: Type.Optional(SessionToolOverridesSchema),
  incognito: Type.Optional(Type.Boolean()),
  visibility: Type.Optional(SessionVisibilitySchema),
  catalogId: Type.Optional(NonEmptyString),
  parentSessionKey: Type.Optional(NonEmptyString),
  spawnDepth: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        "Spawn-lineage depth for spawn-owned creations (visible subagent sessions); requires parentSessionKey. Omitted creations persist as root sessions (depth 0).",
    }),
  ),
  fork: Type.Optional(
    Type.Boolean({ description: "Fork the parent transcript; requires parentSessionKey." }),
  ),
  forkFrom: Type.Optional(
    Type.Literal("last-completed", {
      description:
        "Fork through the parent's last completed assistant message; requires fork=true.",
    }),
  ),
  emitCommandHooks: Type.Optional(Type.Boolean()),
  succeedsParent: Type.Optional(
    Type.Boolean({
      description:
        "When sessions.create creates a distinct child, whether that child succeeds its parent and emits the parent's terminal session_end. Requires parentSessionKey and emitCommandHooks. False keeps the parent active; omission preserves legacy behavior.",
    }),
  ),
  sidebarRoot: Type.Optional(
    Type.Boolean({
      description:
        "Place the new session at the sidebar top level while keeping its parent link for inherited settings and hooks. Refused for a hidden subagent run; ignored when adopting an existing session.",
    }),
  ),
  nestUnderParent: Type.Optional(
    Type.Literal(true, {
      description:
        "Record that the new session belongs under parentSessionKey, not only inherits from it. Saved when both are persistent chats of the same agent and the new one has no category; otherwise the session is created without a placement. Requires parentSessionKey and excludes sidebarRoot: true. Ignored when adopting an existing session.",
    }),
  ),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
  task: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  widgetPrompt: Type.Optional(Type.Literal(true)),
  mentions: Type.Optional(HumanMentionsSchema),
  attachments: Type.Optional(ChatAttachmentsSchema),
  projectId: Type.Optional(
    Type.String({
      minLength: 1,
      description: "Start in a registered project; operator.write.",
    }),
  ),
  projectGitUrl: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 2048,
      description: "Prepare a remote project before the initial agent turn; operator.write.",
    }),
  ),
  repository: Type.Optional(SessionRepositorySourceSchema),
  deviceFolder: Type.Optional(SessionDeviceFolderSchema),
  worktree: Type.Optional(Type.Boolean()),
  worktreeSource: Type.Optional(
    Type.Literal("empty", {
      description:
        "Start a fresh isolated workspace without copying a repository or agent workspace. Requires worktree=true; cannot be combined with cwd, project, repository, catalog, execNode, or worktreeBaseRef.",
    }),
  ),
  worktreeBaseRef: Type.Optional(
    Type.String({
      minLength: 1,
      description: "Base ref for the new managed worktree branch. Requires worktree=true.",
    }),
  ),
  worktreeName: Type.Optional(
    Type.String({
      pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
      description: "Managed worktree name; becomes branch openclaw/<name>. Requires worktree=true.",
    }),
  ),
  execNode: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Bind session exec to host=node with this node id/name. Requires operator.admin.",
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Absolute Gateway working directory, managed-worktree source directory, or working directory on execNode. Gateway paths outside configured agent workspaces and all execNode paths require operator.admin.",
    }),
  ),
});

export type SessionsCreateParams = Static<typeof SessionsCreateParamsSchema>;
