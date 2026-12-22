import { type Static, Type } from "typebox";
import { NODE_PERMISSION_STATES } from "../node-permissions.js";
import { NODE_PRESENCE_ALIVE_REASONS } from "../node-presence.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";
import { hasValidNodeHostResources } from "./validation-invariants.js";

export { NODE_PRESENCE_ALIVE_REASONS } from "../node-presence.js";

const NodePluginToolNameSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$",
});

const NodeSkillNameSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
});

const NodePendingWorkTypeSchema = Type.String({
  enum: ["status.request", "location.request"],
});

const NodePendingWorkPrioritySchema = Type.String({
  enum: ["normal", "high"],
});

export const NodePresenceAliveReasonSchema = Type.Enum(NODE_PRESENCE_ALIVE_REASONS, {
  type: "string",
});

export const NodePresenceAlivePayloadSchema = closedObject({
  trigger: NodePresenceAliveReasonSchema,
  sentAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  displayName: Type.Optional(NonEmptyString),
  version: Type.Optional(NonEmptyString),
  platform: Type.Optional(NonEmptyString),
  deviceFamily: Type.Optional(NonEmptyString),
  modelIdentifier: Type.Optional(NonEmptyString),
  pushTransport: Type.Optional(NonEmptyString),
});

export const NodePresenceActivityPayloadSchema = Type.Union([
  closedObject({
    idleSeconds: Type.Integer({ minimum: 0, maximum: 2_592_000 }),
    source: Type.Optional(stringLiteralUnion(["app", "system"])),
    saturated: Type.Optional(Type.Boolean()),
  }),
  closedObject({
    action: Type.Literal("clear"),
  }),
]);

const NodeLoadAverageSchema = Type.Number({ minimum: 0, maximum: 100_000 });

export const NodeHostStatsPayloadSchema = Type.Refine(
  closedObject({
    cpuCount: Type.Integer({ minimum: 1, maximum: 4_096 }),
    loadAverage: Type.Optional(
      Type.Tuple([NodeLoadAverageSchema, NodeLoadAverageSchema, NodeLoadAverageSchema]),
    ),
    memoryTotalBytes: Type.Integer({ minimum: 0 }),
    memoryFreeBytes: Type.Integer({ minimum: 0 }),
    diskTotalBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    diskAvailableBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    diskAvailableWithPurgeableBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    cpuModel: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    uptimeMs: Type.Optional(Type.Integer({ minimum: 0 })),
    networkRxBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    networkTxBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  }),
  hasValidNodeHostResources,
  () => "free resources must not exceed totals and disk values must be paired",
);

export const NodeEventResultSchema = closedObject({
  ok: Type.Boolean(),
  event: NonEmptyString,
  handled: Type.Boolean(),
  reason: Type.Optional(NonEmptyString),
});

export const NodePairListParamsSchema = closedObject({});

export const NodePairApproveParamsSchema = closedObject({ requestId: NonEmptyString });

export const NodePairRejectParamsSchema = closedObject({ requestId: NonEmptyString });

export const NodePairRemoveParamsSchema = closedObject({ nodeId: NonEmptyString });

export const NodeRenameParamsSchema = closedObject({
  nodeId: NonEmptyString,
  displayName: NonEmptyString,
});

export const NodeUpdateParamsSchema = closedObject({ nodeId: NonEmptyString });

/** Latest known step of an update requested with `node.update`. */
export const NodeUpdateStatusSchema = closedObject({
  requestId: Type.String({ minLength: 1, maxLength: 128 }),
  phase: Type.Union([
    Type.Literal("preparing"),
    Type.Literal("waiting"),
    Type.Literal("restarting"),
    Type.Literal("done"),
    Type.Literal("failed"),
  ]),
  targetVersion: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reason: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
});

export type NodeUpdateStatus = Static<typeof NodeUpdateStatusSchema>;

export const NodeListParamsSchema = closedObject({});

export const NodePluginToolDescriptorSchema = closedObject({
  pluginId: NonEmptyString,
  name: NodePluginToolNameSchema,
  description: NonEmptyString,
  parameters: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  command: Type.Optional(NonEmptyString),
  mcp: Type.Optional(
    closedObject({
      server: NonEmptyString,
      tool: NonEmptyString,
    }),
  ),
});

export const NodePluginToolsUpdateParamsSchema = closedObject({
  tools: Type.Array(NodePluginToolDescriptorSchema),
});

export type NodePluginToolDescriptor = Static<typeof NodePluginToolDescriptorSchema>;
export type NodePluginToolsUpdateParams = Static<typeof NodePluginToolsUpdateParamsSchema>;

export const NodeSkillDescriptorSchema = closedObject({
  name: NodeSkillNameSchema,
  description: Type.String({ minLength: 1, maxLength: 1024 }),
  content: Type.String({ minLength: 1, maxLength: 64 * 1024 }),
});

export const NodeSkillsUpdateParamsSchema = closedObject({
  skills: Type.Array(NodeSkillDescriptorSchema, { maxItems: 64 }),
});

export type NodeSkillDescriptor = Static<typeof NodeSkillDescriptorSchema>;
export type NodeSkillsUpdateParams = Static<typeof NodeSkillsUpdateParamsSchema>;

export const NodePendingAckParamsSchema = closedObject({
  ids: Type.Array(NonEmptyString, { minItems: 1 }),
});

export const NodeDescribeParamsSchema = closedObject({ nodeId: NonEmptyString });

export const NodeInvokeParamsSchema = closedObject({
  nodeId: NonEmptyString,
  command: NonEmptyString,
  params: Type.Optional(Type.Unknown()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
  idempotencyKey: NonEmptyString,
  sessionKey: Type.Optional(NonEmptyString),
  turnSourceChannel: Type.Optional(Type.String()),
  turnSourceTo: Type.Optional(Type.String()),
  turnSourceAccountId: Type.Optional(Type.String()),
  turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
});

export const NodePermissionDetailsSchema = closedObject({
  capabilities: Type.Array(NonEmptyString, { minItems: 1, uniqueItems: true }),
  state: Type.Enum(NODE_PERMISSION_STATES),
});

export type NodePermissionDetails = Static<typeof NodePermissionDetailsSchema>;

export const NodeInvokeResultParamsSchema = closedObject({
  id: NonEmptyString,
  nodeId: NonEmptyString,
  ok: Type.Boolean(),
  payload: Type.Optional(Type.Unknown()),
  payloadJSON: Type.Optional(Type.String()),
  error: Type.Optional(
    closedObject({
      code: Type.Optional(NonEmptyString),
      message: Type.Optional(NonEmptyString),
      details: Type.Optional(NodePermissionDetailsSchema),
    }),
  ),
});

export const NodeInvokeProgressParamsSchema = closedObject({
  invokeId: NonEmptyString,
  nodeId: NonEmptyString,
  seq: Type.Integer({ minimum: 0 }),
  chunk: Type.String({ maxLength: 16 * 1024 }),
});

export const NodeEventParamsSchema = closedObject({
  event: NonEmptyString,
  payload: Type.Optional(Type.Unknown()),
  payloadJSON: Type.Optional(Type.String()),
});

export const NodePendingDrainParamsSchema = closedObject({
  maxItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
});

const NodePendingDrainItemSchema = closedObject({
  id: NonEmptyString,
  type: NodePendingWorkTypeSchema,
  priority: Type.String({ enum: ["default", "normal", "high"] }),
  createdAtMs: Type.Integer({ minimum: 0 }),
  expiresAtMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export const NodePendingDrainResultSchema = closedObject({
  nodeId: NonEmptyString,
  revision: Type.Integer({ minimum: 0 }),
  items: Type.Array(NodePendingDrainItemSchema),
  hasMore: Type.Boolean(),
});

export const NodePendingEnqueueParamsSchema = closedObject({
  nodeId: NonEmptyString,
  type: NodePendingWorkTypeSchema,
  priority: Type.Optional(NodePendingWorkPrioritySchema),
  expiresInMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 86_400_000 })),
  wake: Type.Optional(Type.Boolean()),
});

export const NodePendingEnqueueResultSchema = closedObject({
  nodeId: NonEmptyString,
  revision: Type.Integer({ minimum: 0 }),
  queued: NodePendingDrainItemSchema,
  wakeTriggered: Type.Boolean(),
});

export const NodeInvokeRequestEventSchema = closedObject({
  id: NonEmptyString,
  nodeId: NonEmptyString,
  command: NonEmptyString,
  traceparent: Type.Optional(Type.String({ maxLength: 128 })),
  paramsJSON: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
  idempotencyKey: Type.Optional(NonEmptyString),
});

export const NodeInvokeInputEventSchema = closedObject({
  id: NonEmptyString,
  nodeId: NonEmptyString,
  seq: Type.Integer({ minimum: 0 }),
  payloadJSON: Type.String({ maxLength: 16 * 1024 }),
});

export const NodeInvokeCancelEventSchema = closedObject({
  invokeId: NonEmptyString,
  nodeId: NonEmptyString,
});

export type NodePairListParams = Static<typeof NodePairListParamsSchema>;
export type NodePairApproveParams = Static<typeof NodePairApproveParamsSchema>;
export type NodePairRejectParams = Static<typeof NodePairRejectParamsSchema>;
export type NodePairRemoveParams = Static<typeof NodePairRemoveParamsSchema>;
export type NodeRenameParams = Static<typeof NodeRenameParamsSchema>;
export type NodeUpdateParams = Static<typeof NodeUpdateParamsSchema>;
export type NodeListParams = Static<typeof NodeListParamsSchema>;
export type NodePendingAckParams = Static<typeof NodePendingAckParamsSchema>;
export type NodeDescribeParams = Static<typeof NodeDescribeParamsSchema>;
export type NodeInvokeParams = Static<typeof NodeInvokeParamsSchema>;
export type NodeInvokeResultParams = Static<typeof NodeInvokeResultParamsSchema>;
export type NodeInvokeProgressParams = Static<typeof NodeInvokeProgressParamsSchema>;
export type NodeInvokeInputEvent = Static<typeof NodeInvokeInputEventSchema>;
export type NodeInvokeCancelEvent = Static<typeof NodeInvokeCancelEventSchema>;
export type NodeEventParams = Static<typeof NodeEventParamsSchema>;
export type NodeEventResult = Static<typeof NodeEventResultSchema>;
export type NodePresenceAlivePayload = Static<typeof NodePresenceAlivePayloadSchema>;
export type NodePresenceAliveReason = Static<typeof NodePresenceAliveReasonSchema>;
export type NodePresenceActivityPayload = Static<typeof NodePresenceActivityPayloadSchema>;
export type NodeHostStatsPayload = Static<typeof NodeHostStatsPayloadSchema>;
export type NodePendingDrainParams = Static<typeof NodePendingDrainParamsSchema>;
export type NodePendingDrainResult = Static<typeof NodePendingDrainResultSchema>;
export type NodePendingEnqueueParams = Static<typeof NodePendingEnqueueParamsSchema>;
export type NodePendingEnqueueResult = Static<typeof NodePendingEnqueueResultSchema>;
