import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { ApprovalChannelReviewerSchema, ApprovalScopeSchema } from "./approvals.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

const MAX_PLUGIN_APPROVAL_TIMEOUT_MS = 600_000;
const PLUGIN_APPROVAL_TITLE_MAX_LENGTH = 80;
const PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH = 512;

type SingleTypeSchema = TSchema & { type: string; enum?: readonly (string | null)[] };

// A JSON Schema type array preserves concrete generated client types while
function nullableMetadata<T extends SingleTypeSchema>(schema: T) {
  return Type.Unsafe<Static<T> | null>({
    ...schema,
    type: [schema.type, "null"],
    ...(schema.enum ? { enum: [...schema.enum, null] } : {}),
  });
}

export const PluginApprovalRequestParamsSchema = closedObject({
  pluginId: Type.Optional(nullableMetadata(NonEmptyString)),
  title: Type.String({ minLength: 1, maxLength: PLUGIN_APPROVAL_TITLE_MAX_LENGTH }),
  description: Type.String({ minLength: 1, maxLength: PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH }),
  reviewEvidence: Type.Optional(
    Type.String({
      description:
        "Complete live-request evidence, available only through authenticated exact-ID review. Not included in approval events, lists, history, channels, or push notifications.",
    }),
  ),
  detail: Type.Optional(
    nullableMetadata(
      Type.String({
        minLength: 1,
        maxLength: 16_384,
        description:
          "Reviewer-surface-only detail; not delivered to channels or push notifications.",
      }),
    ),
  ),
  severity: Type.Optional(nullableMetadata(Type.String({ enum: ["info", "warning", "critical"] }))),
  scope: Type.Optional(
    Type.Unsafe<Static<typeof ApprovalScopeSchema> | null>({
      ...ApprovalScopeSchema,
      type: ["object", "null"],
      anyOf: [...ApprovalScopeSchema.anyOf, Type.Null()],
    }),
  ),
  toolName: Type.Optional(nullableMetadata(Type.String())),
  toolCallId: Type.Optional(nullableMetadata(Type.String())),
  policySubject: Type.Optional(
    closedObject({
      pluginKey: NonEmptyString,
      tool: Type.Optional(NonEmptyString),
    }),
  ),
  mcpTool: Type.Optional(
    closedObject({
      server: Type.String({ minLength: 1, pattern: "\\S" }),
      tool: Type.String({ minLength: 1, pattern: "\\S" }),
    }),
  ),
  allowedDecisions: Type.Optional(
    nullableMetadata(
      Type.Array(Type.String({ enum: ["allow-once", "allow-always", "deny"] }), {
        minItems: 1,
        maxItems: 3,
      }),
    ),
  ),
  agentId: Type.Optional(nullableMetadata(Type.String())),
  sessionKey: Type.Optional(nullableMetadata(Type.String())),
  approvalReviewerDeviceIds: Type.Optional(
    nullableMetadata(
      Type.Array(NonEmptyString, {
        description:
          "Trusted runtime metadata naming operator devices that may review this approval; ordinary Gateway clients may send the field, but the Gateway only binds it for host-authorized requests.",
      }),
    ),
  ),
  turnSourceChannel: Type.Optional(nullableMetadata(Type.String())),
  turnSourceTo: Type.Optional(nullableMetadata(Type.String())),
  turnSourceAccountId: Type.Optional(nullableMetadata(Type.String())),
  turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PLUGIN_APPROVAL_TIMEOUT_MS })),
  twoPhase: Type.Optional(Type.Boolean()),
});

export const PluginApprovalResolveParamsSchema = closedObject({
  id: NonEmptyString,
  decision: NonEmptyString,
  reviewer: Type.Optional(ApprovalChannelReviewerSchema),
});

export type PluginApprovalRequestParams = Static<typeof PluginApprovalRequestParamsSchema>;
export type PluginApprovalResolveParams = Static<typeof PluginApprovalResolveParamsSchema>;
