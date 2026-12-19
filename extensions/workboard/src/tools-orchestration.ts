import { jsonResult, readStringParam } from "openclaw/plugin-sdk/core";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Type } from "typebox";
import { redactClaimToken, redactDispatchResult } from "./card-redaction.js";
import {
  presentWorkboardBoard,
  presentWorkboardBoards,
  requireReadableSessionReferences,
  type SessionReferenceGateway,
} from "./sessions-board-references.js";
import { resolveSessionsBoardToolReader } from "./sessions-board-visibility.js";
import type { WorkboardMutationScope } from "./store-inputs.js";
import type { WorkboardStore } from "./store.js";
import {
  askField,
  askKindField,
  boundCardIdField,
  cardIdField,
  createWorkboardCardMutations,
  claimTokenField,
  dispatchModeField,
  maxConcurrentPerOwnerField,
  parallelizableField,
  strictObject,
  withWorkboardOperatorAsk,
  workspaceField,
} from "./tools-card-mutations.js";
import { sessionsBoardScopeField } from "./tools-sessions-board-scope.js";
import { resolveBoundBoardId, type VoiceBoardBinding } from "./voice-board-binding.js";

const CardIdSchema = strictObject({
  id: cardIdField(),
  token: claimTokenField(),
});
const ScopedClaimTokenField = claimTokenField("Claim token for claimed cards.");
const OptionalNextStatusField = Type.Optional(
  Type.String({ description: "Optional next status." }),
);
const OptionalOperatorNoteField = Type.Optional(
  Type.String({ description: "Optional operator note." }),
);

// Schemas are module-owned; each factory call binds fresh execution and claim authority.
const toolSchemas = {
  boards: strictObject({}),
  board_create: strictObject({
    id: Type.String({ description: "Board id." }),
    kind: Type.Optional(
      Type.Union([Type.Literal("cards"), Type.Literal("sessions")], {
        description: "Board kind, set only at creation. Default cards.",
      }),
    ),
    scope: sessionsBoardScopeField,
    name: Type.Optional(Type.String({ description: "Display name." })),
    description: Type.Optional(Type.String({ description: "Board description." })),
    icon: Type.Optional(Type.String({ description: "Short icon or label." })),
    color: Type.Optional(Type.String({ description: "Display color token." })),
    automationJobId: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()], {
        description: "Owning automation job id, or null to unlink the board.",
      }),
    ),
    defaultWorkspace: workspaceField(),
    orchestration: Type.Optional(
      strictObject({
        autoDecompose: Type.Optional(
          Type.Boolean({ description: "Mark ready triage cards for decomposition." }),
        ),
        autoDecomposePerDispatch: Type.Optional(
          Type.Number({ description: "Maximum orchestration candidates per dispatch." }),
        ),
        maxActivePerOwner: Type.Optional(
          Type.Number({ description: "Cards one owner or agent may run at once. Default 1." }),
        ),
        defaultAssignee: Type.Optional(Type.String({ description: "Default assignee." })),
        orchestratorProfile: Type.Optional(
          Type.String({ description: "Orchestrator profile id." }),
        ),
      }),
    ),
  }),
  board_archive: strictObject({
    id: Type.String({ description: "Board id." }),
    archived: Type.Optional(Type.Boolean({ description: "Archive when true." })),
  }),
  board_delete: strictObject({ id: Type.String({ description: "Board id." }) }),
  stats: strictObject({
    boardId: Type.Optional(Type.String({ description: "Optional board id filter." })),
  }),
  specify: strictObject({
    id: cardIdField(),
    title: Type.Optional(Type.String({ description: "Clarified title." })),
    notes: Type.Optional(Type.String({ description: "Clarified notes or acceptance criteria." })),
    agentId: Type.Optional(Type.String({ description: "Assigned agent id." })),
    priority: Type.Optional(Type.String({ description: "low, normal, high, or urgent." })),
    labels: Type.Optional(Type.Array(Type.String(), { description: "Card labels." })),
    boardId: Type.Optional(Type.String({ description: "Board id." })),
    tenant: Type.Optional(Type.String({ description: "Tenant or routing namespace." })),
    skills: Type.Optional(Type.Array(Type.String(), { description: "Suggested skills." })),
    workspace: workspaceField(),
    maxRuntimeSeconds: Type.Optional(Type.Number({ description: "Runtime budget." })),
    maxRetries: Type.Optional(Type.Number({ description: "Retry budget." })),
    parallelizable: parallelizableField(),
    maxConcurrentPerOwner: maxConcurrentPerOwnerField(),
    dispatchMode: dispatchModeField(),
    ask: askField(),
    askKind: askKindField(),
    summary: Type.Optional(Type.String({ description: "Specification summary comment." })),
    token: Type.Optional(Type.String({ description: "Claim token for claimed cards." })),
  }),
  decompose: strictObject({
    id: cardIdField(),
    token: Type.Optional(Type.String({ description: "Claim token for claimed cards." })),
    summary: Type.Optional(Type.String({ description: "Decomposition summary." })),
    completeParent: Type.Optional(
      Type.Boolean({
        description: "Complete the parent after child creation. Default true.",
      }),
    ),
    children: Type.Array(
      strictObject({
        title: Type.String({ description: "Child title." }),
        notes: Type.Optional(Type.String({ description: "Child notes." })),
        agentId: Type.Optional(Type.String({ description: "Assigned agent id." })),
        priority: Type.Optional(Type.String({ description: "low, normal, high, or urgent." })),
        labels: Type.Optional(Type.Array(Type.String())),
        boardId: Type.Optional(Type.String()),
        tenant: Type.Optional(Type.String()),
        skills: Type.Optional(Type.Array(Type.String())),
        workspace: workspaceField(),
        maxRuntimeSeconds: Type.Optional(Type.Number()),
        maxRetries: Type.Optional(Type.Number()),
        parallelizable: parallelizableField(),
        maxConcurrentPerOwner: maxConcurrentPerOwnerField(),
        dispatchMode: dispatchModeField(),
        idempotencyKey: Type.Optional(Type.String()),
      }),
    ),
  }),
  notify_subscribe: strictObject({
    boardId: Type.Optional(Type.String({ description: "Board id. Default default." })),
    cardId: Type.Optional(Type.String({ description: "Card id." })),
    sessionKey: Type.Optional(Type.String({ description: "Session key." })),
    runId: Type.Optional(Type.String({ description: "Run id." })),
    target: Type.Optional(Type.String({ description: "Human-readable target." })),
    eventKinds: Type.Optional(
      Type.Array(Type.String(), { description: "completed, failed, stale." }),
    ),
  }),
  notify_list: strictObject({
    boardId: Type.Optional(Type.String({ description: "Board id." })),
    cardId: Type.Optional(Type.String({ description: "Card id." })),
  }),
  notify_events: strictObject({
    subscriptionId: Type.Optional(Type.String({ description: "Subscription id." })),
    boardId: Type.Optional(Type.String({ description: "Board id." })),
    cardId: Type.Optional(Type.String({ description: "Card id." })),
    limit: Type.Optional(Type.Number({ description: "Maximum events. Default 50." })),
  }),
  notify_advance: strictObject({
    subscriptionId: Type.String({ description: "Subscription id." }),
    limit: Type.Optional(Type.Number({ description: "Maximum events. Default 50." })),
  }),
  notify_unsubscribe: strictObject({ id: Type.String({ description: "Subscription id." }) }),
  promote: strictObject({
    id: cardIdField(),
    token: ScopedClaimTokenField,
    force: Type.Optional(Type.Boolean({ description: "Bypass dependency or schedule holds." })),
    reason: OptionalOperatorNoteField,
  }),
  reassign: strictObject({
    id: boundCardIdField(),
    token: ScopedClaimTokenField,
    agentId: Type.Optional(Type.String({ description: "New assignee id." })),
    status: OptionalNextStatusField,
    resetFailures: Type.Optional(Type.Boolean({ description: "Reset failure count." })),
    reason: OptionalOperatorNoteField,
  }),
  reclaim: strictObject({
    id: cardIdField(),
    token: ScopedClaimTokenField,
    status: OptionalNextStatusField,
    reason: OptionalOperatorNoteField,
  }),
  dispatch: strictObject({
    boardId: Type.Optional(Type.String({ description: "Optional board id filter." })),
  }),
  worker_log: strictObject({
    id: cardIdField(),
    level: Type.Optional(Type.String({ description: "info, warning, or error." })),
    message: Type.String({ description: "Worker log message." }),
    sessionKey: Type.Optional(Type.String({ description: "Linked session key." })),
    runId: Type.Optional(Type.String({ description: "Linked run id." })),
    token: ScopedClaimTokenField,
  }),
  protocol_violation: strictObject({
    id: cardIdField(),
    detail: Type.Optional(Type.String({ description: "Violation detail." })),
    sessionKey: Type.Optional(Type.String({ description: "Linked session key." })),
    runId: Type.Optional(Type.String({ description: "Linked run id." })),
    token: ScopedClaimTokenField,
  }),
};

export function createWorkboardOrchestrationTools(params: {
  store: WorkboardStore;
  ownerId: string;
  runId: string | undefined;
  voiceBoard?: VoiceBoardBinding;
  agentId?: string;
  interaction?: Omit<NonNullable<WorkboardMutationScope["interaction"]>, "at">;
  mover?: WorkboardMutationScope["mover"];
  gateway?: SessionReferenceGateway;
  context?: OpenClawPluginToolContext;
}): AnyAgentTool[] {
  const { store, ownerId, gateway, voiceBoard, agentId, interaction } = params;
  const sessionReader = () =>
    params.context ? resolveSessionsBoardToolReader(params.context) : undefined;
  const { readScopedCardToolParams, scopedCardMutation, claimedCardMutation } =
    createWorkboardCardMutations(
      store,
      ownerId,
      params.runId,
      voiceBoard,
      agentId,
      interaction,
      params.mover,
    );
  return [
    {
      name: "workboard_boards",
      label: "Workboard Boards",
      description:
        "List Workboard board namespaces with active, archived, and status counts, plus each cards board's classification palette (name and color, up to the operator-configured limit) that card labels draw from.",
      parameters: toolSchemas.boards,
      execute: async () =>
        jsonResult({
          boards: await presentWorkboardBoards(
            gateway,
            (await store.listBoards()).boards,
            await sessionReader(),
          ),
        }),
    },
    {
      name: "workboard_board_create",
      label: "Workboard Board Create",
      description:
        "Create or update a Workboard board with persisted SQLite metadata. Choose kind sessions and optionally set scope on creation to track matching sessions. Card tools do not apply to Sessions boards. Board kind cannot change after creation. Use workboard_sessions_board_update to edit an existing scope.",
      parameters: toolSchemas.board_create,
      execute: async (_toolCallId, rawParams) => {
        const canRead = await sessionReader();
        return jsonResult({
          board: await presentWorkboardBoard(
            gateway,
            await store.upsertBoard(asNonArrayRecord(rawParams), (keys) =>
              requireReadableSessionReferences(gateway, keys, canRead),
            ),
            canRead,
          ),
        });
      },
    },
    {
      name: "workboard_board_archive",
      label: "Workboard Board Archive",
      description: "Archive or restore persisted Workboard board metadata.",
      parameters: toolSchemas.board_archive,
      execute: async (_toolCallId, rawParams) => {
        const record = asNonArrayRecord(rawParams);
        return jsonResult({
          board: await presentWorkboardBoard(
            gateway,
            await store.archiveBoard(record.id, record.archived),
            await sessionReader(),
          ),
        });
      },
    },
    {
      name: "workboard_board_delete",
      label: "Workboard Board Delete",
      description: "Delete a Workboard board that has no active or archived cards.",
      parameters: toolSchemas.board_delete,
      execute: async (_toolCallId, rawParams) =>
        jsonResult(await store.deleteBoard(asNonArrayRecord(rawParams).id)),
    },
    {
      name: "workboard_stats",
      label: "Workboard Stats",
      description: "Summarize Workboard counts by status and assignee for one board or all boards.",
      parameters: toolSchemas.stats,
      execute: async (_toolCallId, rawParams) => {
        const record = asNonArrayRecord(rawParams);
        return jsonResult(await store.stats({ boardId: record.boardId }));
      },
    },
    {
      name: "workboard_runs",
      label: "Workboard Runs",
      description: "List persisted Workboard run attempts for one card.",
      parameters: CardIdSchema,
      execute: async (_toolCallId, rawParams) => {
        const id = readStringParam(asNonArrayRecord(rawParams), "id", { required: true });
        const card = await store.requireCardByIdOrPrefix(id);
        const result = await store.runs(card.id);
        return jsonResult({ ...result, card: redactClaimToken(result.card) });
      },
    },
    {
      name: "workboard_specify",
      label: "Workboard Specify",
      description:
        "Turn a rough triage/backlog Workboard card into a specified todo card after reasoning through the requirements.",
      parameters: toolSchemas.specify,
      execute: scopedCardMutation((id, record, scope) =>
        store.specify(id, withWorkboardOperatorAsk(record), scope),
      ),
    },
    {
      name: "workboard_decompose",
      label: "Workboard Decompose",
      description:
        "Fan out a Workboard card into linked child cards and optionally complete the parent orchestration card. Children inherit the parent's dispatchMode unless they explicitly choose native or external.",
      parameters: toolSchemas.decompose,
      execute: async (_toolCallId, rawParams) => {
        const { record, id, scope } = await readScopedCardToolParams(asNonArrayRecord(rawParams));
        const result = await store.decompose(id, record, scope);
        return jsonResult({
          parent: redactClaimToken(result.parent),
          children: result.children.map(redactClaimToken),
        });
      },
    },
    {
      name: "workboard_notify_subscribe",
      label: "Workboard Notify Subscribe",
      description: "Persist a Workboard notification subscription in the plugin SQLite store.",
      parameters: toolSchemas.notify_subscribe,
      execute: async (_toolCallId, rawParams) =>
        jsonResult({
          subscription: await store.subscribeNotifications(asNonArrayRecord(rawParams)),
        }),
    },
    {
      name: "workboard_notify_list",
      label: "Workboard Notify List",
      description: "List persisted Workboard notification subscriptions.",
      parameters: toolSchemas.notify_list,
      execute: async (_toolCallId, rawParams) =>
        jsonResult(await store.listNotificationSubscriptions(asNonArrayRecord(rawParams))),
    },
    {
      name: "workboard_notify_events",
      label: "Workboard Notify Events",
      description: "Read replay-safe Workboard notification events without advancing cursors.",
      parameters: toolSchemas.notify_events,
      execute: async (_toolCallId, rawParams) =>
        jsonResult(await store.notificationEvents(asNonArrayRecord(rawParams))),
    },
    {
      name: "workboard_notify_advance",
      label: "Workboard Notify Advance",
      description: "Read Workboard notification events and advance the subscription cursor.",
      parameters: toolSchemas.notify_advance,
      execute: async (_toolCallId, rawParams) =>
        jsonResult(await store.advanceNotificationEvents(asNonArrayRecord(rawParams))),
    },
    {
      name: "workboard_notify_unsubscribe",
      label: "Workboard Notify Unsubscribe",
      description: "Delete a persisted Workboard notification subscription.",
      parameters: toolSchemas.notify_unsubscribe,
      execute: async (_toolCallId, rawParams) => {
        const id = readStringParam(asNonArrayRecord(rawParams), "id", { required: true });
        return jsonResult(await store.deleteNotificationSubscription(id));
      },
    },
    {
      name: "workboard_promote",
      label: "Workboard Promote",
      description:
        "Promote a todo card into ready, optionally forcing past dependency or schedule holds. Unblock blocked cards first.",
      parameters: toolSchemas.promote,
      execute: scopedCardMutation((id, record, scope) => store.promote(id, record, scope)),
    },
    {
      name: "workboard_reassign",
      label: "Workboard Reassign",
      description: "Change a card assignee and optionally reset failure state during recovery.",
      parameters: toolSchemas.reassign,
      execute: scopedCardMutation((id, record, scope) => store.reassign(id, record, scope)),
    },
    {
      name: "workboard_reclaim",
      label: "Workboard Reclaim",
      description:
        "Release a stale claim and stop running attempts so another agent can pick it up.",
      parameters: toolSchemas.reclaim,
      execute: scopedCardMutation((id, record, scope) => store.reclaim(id, record, scope)),
    },
    {
      name: "workboard_dispatch",
      label: "Workboard Dispatch",
      description:
        "Advance persisted board state without launching workers: promote unblocked cards, reclaim expired claims, and block timed-out runs.",
      parameters: toolSchemas.dispatch,
      execute: async (_toolCallId, rawParams) => {
        const record = asNonArrayRecord(rawParams);
        const boardId =
          record.boardId !== undefined || !voiceBoard
            ? record.boardId
            : resolveBoundBoardId(voiceBoard, "cards", (await store.listBoards()).boards);
        const result = await store.dispatch({ boardId });
        return jsonResult(redactDispatchResult(result));
      },
    },
    {
      name: "workboard_worker_log",
      label: "Workboard Worker Log",
      description: "Append a persisted worker log entry to a Workboard card.",
      parameters: toolSchemas.worker_log,
      execute: scopedCardMutation((id, record, scope) => store.addWorkerLog(id, record, scope)),
    },
    {
      name: "workboard_protocol_violation",
      label: "Workboard Protocol Violation",
      description:
        "Block a card and record a worker protocol violation when work stops without complete/block.",
      parameters: toolSchemas.protocol_violation,
      execute: claimedCardMutation((id, record, scope) =>
        store.recordProtocolViolation(id, record, scope),
      ),
    },
  ];
}
