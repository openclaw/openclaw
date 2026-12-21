import type { Static } from "typebox";
import { Type } from "typebox";
import { ApprovalChannelReviewerSchema, ApprovalScopeSchema } from "./approvals.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const ExecApprovalsAllowlistEntrySchema = closedObject({
  id: Type.Optional(NonEmptyString),
  pattern: Type.String(),
  source: Type.Optional(Type.Literal("allow-always")),
  commandText: Type.Optional(Type.String()),
  argPattern: Type.Optional(Type.String()),
  lastUsedAt: Type.Optional(Type.Number({ minimum: 0 })),
  lastUsedCommand: Type.Optional(Type.String()),
  lastResolvedPath: Type.Optional(Type.String()),
});

const ExecApprovalsPolicyFields = {
  security: Type.Optional(Type.String()),
  ask: Type.Optional(Type.String()),
  askFallback: Type.Optional(Type.String()),
  autoAllowSkills: Type.Optional(Type.Boolean()),
  allowAlways: Type.Optional(Type.Boolean()),
};

const ExecSecuritySchema = stringLiteralUnion(["deny", "allowlist", "full"]);
const ExecAskSchema = stringLiteralUnion(["off", "on-miss", "always"]);

const ExecApprovalsResolvedDefaultsSchema = closedObject({
  security: ExecSecuritySchema,
  ask: ExecAskSchema,
  askFallback: ExecSecuritySchema,
  autoAllowSkills: Type.Boolean(),
  allowAlways: Type.Optional(Type.Boolean()),
});

const ExecApprovalsDefaultsSchema = closedObject(ExecApprovalsPolicyFields);

const ExecApprovalsAgentSchema = closedObject({
  ...ExecApprovalsPolicyFields,
  allowlist: Type.Optional(Type.Array(ExecApprovalsAllowlistEntrySchema)),
  mcpTools: Type.Optional(
    Type.Array(
      closedObject({
        server: Type.String({ minLength: 1, pattern: "\\S" }),
        tool: Type.String({ minLength: 1, pattern: "\\S" }),
        source: Type.Literal("allow-always"),
        addedAt: Type.Number({ minimum: 0 }),
        lastUsedAt: Type.Optional(Type.Number({ minimum: 0 })),
      }),
    ),
  ),
});

const ExecApprovalsFileSchema = closedObject({
  version: Type.Literal(1),
  socket: Type.Optional(
    closedObject({
      path: Type.Optional(Type.String()),
      token: Type.Optional(Type.String()),
    }),
  ),
  defaults: Type.Optional(ExecApprovalsDefaultsSchema),
  agents: Type.Optional(Type.Record(Type.String(), ExecApprovalsAgentSchema)),
});

export const ExecApprovalsSnapshotSchema = closedObject({
  path: NonEmptyString,
  exists: Type.Boolean(),
  hash: NonEmptyString,
  file: ExecApprovalsFileSchema,
  resolvedDefaults: Type.Optional(ExecApprovalsResolvedDefaultsSchema),
});

const NativeExecApprovalActionSchema = stringLiteralUnion(["allow", "deny", "prompt"]);

const NativeExecApprovalRuleSchema = closedObject({
  pattern: NonEmptyString,
  action: NativeExecApprovalActionSchema,
  shells: Type.Optional(Type.Array(NonEmptyString)),
  description: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
});

const NativeExecApprovalConstraintsSchema = closedObject({
  baseHashRequired: Type.Optional(Type.Boolean()),
  defaultAllowAllowed: Type.Optional(Type.Boolean()),
  broadAllowRulesAllowed: Type.Optional(Type.Boolean()),
  dangerousAllowRulesAllowed: Type.Optional(Type.Boolean()),
});

export const ExecApprovalsNodeSnapshotSchema = Type.Object(
  {
    path: Type.Optional(Type.String()),
    exists: Type.Optional(Type.Boolean()),
    hash: Type.Optional(Type.String()),
    file: Type.Optional(ExecApprovalsFileSchema),
    resolvedDefaults: Type.Optional(ExecApprovalsResolvedDefaultsSchema),
    enabled: Type.Optional(Type.Boolean()),
    baseHash: Type.Optional(NonEmptyString),
    defaultAction: Type.Optional(NativeExecApprovalActionSchema),
    rules: Type.Optional(Type.Array(NativeExecApprovalRuleSchema)),
    constraints: Type.Optional(NativeExecApprovalConstraintsSchema),
    message: Type.Optional(Type.String()),
  },
  {
    additionalProperties: false,
    oneOf: [
      {
        required: ["path", "exists", "hash", "file"],
        not: {
          anyOf: [
            { required: ["enabled"] },
            { required: ["baseHash"] },
            { required: ["defaultAction"] },
            { required: ["rules"] },
            { required: ["constraints"] },
            { required: ["message"] },
          ],
        },
      },
      {
        properties: { enabled: { const: true }, hash: { minLength: 1 } },
        required: ["enabled", "hash", "defaultAction", "rules"],
        not: {
          anyOf: [
            { required: ["path"] },
            { required: ["exists"] },
            { required: ["file"] },
            { required: ["resolvedDefaults"] },
            { required: ["message"] },
          ],
        },
      },
      {
        properties: { enabled: { const: false } },
        required: ["enabled"],
        not: {
          anyOf: [
            { required: ["path"] },
            { required: ["exists"] },
            { required: ["hash"] },
            { required: ["file"] },
            { required: ["resolvedDefaults"] },
            { required: ["baseHash"] },
            { required: ["defaultAction"] },
            { required: ["rules"] },
            { required: ["constraints"] },
          ],
        },
      },
    ],
  },
);

export const ExecApprovalsGetParamsSchema = closedObject({
  expectedOwnerId: Type.Optional(NonEmptyString),
});

export const ExecApprovalsSetParamsSchema = closedObject({
  file: ExecApprovalsFileSchema,
  baseHash: Type.Optional(NonEmptyString),
  expectedOwnerId: Type.Optional(NonEmptyString),
});

export const ExecApprovalsNodeGetParamsSchema = closedObject({
  nodeId: NonEmptyString,
});

const NativeExecApprovalPolicySchema = closedObject({
  defaultAction: Type.Optional(NativeExecApprovalActionSchema),
  rules: Type.Array(NativeExecApprovalRuleSchema),
});

export const ExecApprovalsNodeSetParamsSchema = Type.Object(
  {
    nodeId: NonEmptyString,
    file: Type.Optional(ExecApprovalsFileSchema),
    native: Type.Optional(NativeExecApprovalPolicySchema),
    baseHash: Type.Optional(NonEmptyString),
  },
  {
    additionalProperties: false,
    oneOf: [
      { required: ["file"], not: { required: ["native"] } },
      {
        required: ["native", "baseHash"],
        not: { required: ["file"] },
      },
    ],
  },
);

export const ExecApprovalGetParamsSchema = closedObject({
  id: NonEmptyString,
});

const ExecApprovalPolicySnapshotSchema = closedObject({
  ...ExecApprovalsResolvedDefaultsSchema.properties,
  allowlistRules: Type.Array(
    closedObject({
      pattern: Type.String(),
      argPattern: Type.Optional(Type.String()),
      source: Type.Optional(Type.Literal("allow-always")),
    }),
  ),
});

const NativeExecApprovalCommitFields = {
  agentId: NonEmptyString,
  command: Type.String(),
  uses: Type.Array(
    closedObject({
      match: ExecApprovalsAllowlistEntrySchema,
      resolvedPath: Type.Optional(Type.String()),
    }),
    { maxItems: 256 },
  ),
  grants: Type.Array(
    closedObject({
      pattern: NonEmptyString,
      argPattern: Type.Optional(Type.String()),
      resolvedPath: Type.Optional(Type.String()),
    }),
    { maxItems: 256 },
  ),
  authorization: closedObject({
    source: stringLiteralUnion([
      "current-policy",
      "ask-fallback",
      "explicit-approval",
      "auto-review",
    ]),
    security: ExecSecuritySchema,
    ask: ExecAskSchema,
    allowlistSatisfied: Type.Boolean(),
    policySnapshot: Type.Optional(ExecApprovalPolicySnapshotSchema),
    requireAutoAllowSkills: Type.Optional(Type.Boolean()),
  }),
};

export const ExecApprovalsNativeCommitParamsSchema = closedObject({
  ...NativeExecApprovalCommitFields,
  expectedOwnerId: NonEmptyString,
});

export const ExecApprovalsNativeRequestSchema = Type.Union([
  closedObject({ operation: Type.Literal("get") }),
  closedObject({
    operation: Type.Literal("set"),
    file: ExecApprovalsFileSchema,
    baseHash: NonEmptyString,
  }),
  closedObject({ operation: Type.Literal("commit"), ...NativeExecApprovalCommitFields }),
]);

export const ExecApprovalRequestParamsSchema = closedObject({
  id: Type.Optional(NonEmptyString),
  command: Type.Optional(NonEmptyString),
  commandArgv: Type.Optional(Type.Array(Type.String())),
  systemRunPlan: Type.Optional(
    closedObject({
      argv: Type.Array(Type.String()),
      cwd: Type.Union([Type.String(), Type.Null()]),
      commandText: Type.String(),
      transportCommandText: Type.Optional(Type.String()),
      transportShellPayload: Type.Optional(Type.String()),
      commandPreview: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      agentId: Type.Union([Type.String(), Type.Null()]),
      sessionKey: Type.Union([Type.String(), Type.Null()]),
      policySnapshot: Type.Optional(ExecApprovalPolicySnapshotSchema),
      mutableFileOperand: Type.Optional(
        Type.Union([
          closedObject({
            argvIndex: Type.Integer({ minimum: 0 }),
            path: Type.String(),
            sha256: Type.String(),
          }),
          Type.Null(),
        ]),
      ),
      executableBinding: Type.Optional(
        Type.Object({
          commands: Type.Array(Type.Array(Type.String())),
          operands: Type.Array(
            Type.Object({
              argv: Type.Array(Type.String()),
              kind: stringLiteralUnion(["mutable", "identity"]),
              snapshot: Type.Object({
                argvIndex: Type.Integer({ minimum: 0 }),
                path: Type.String(),
                sha256: Type.Optional(Type.String()),
              }),
              executable: Type.Optional(Type.Literal(true)),
              invocationPath: Type.Optional(Type.String()),
              loginShellPayload: Type.Optional(Type.Literal(true)),
              pathSearch: Type.Optional(
                Type.Object({
                  path: Type.Optional(Type.String()),
                  pathExt: Type.Optional(Type.String()),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
  env: Type.Optional(Type.Record(NonEmptyString, Type.String())),
  cwd: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  nodeId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  host: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  security: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  ask: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  acceptsNote: Type.Optional(Type.Boolean()),
  warningText: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  scope: Type.Optional(ApprovalScopeSchema),
  unavailableDecisions: Type.Optional(
    Type.Array(Type.String({ enum: ["allow-always"] }), {
      minItems: 1,
      maxItems: 1,
    }),
  ),
  commandSpans: Type.Optional(
    Type.Array(
      closedObject({
        startIndex: Type.Integer({
          minimum: 0,
          description: "Inclusive UTF-16 code unit offset into command.",
        }),
        endIndex: Type.Integer({
          minimum: 1,
          description:
            "Exclusive UTF-16 code unit offset into command; must be greater than startIndex and no greater than command.length.",
        }),
      }),
    ),
  ),
  agentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  resolvedPath: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sessionKey: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sessionId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  runId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  toolCallId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  turnSourceChannel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  turnSourceTo: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  turnSourceAccountId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
  approvalReviewerDeviceIds: Type.Optional(
    Type.Array(NonEmptyString, {
      description:
        "Trusted approval-runtime metadata naming operator devices that may review this approval; ordinary Gateway clients may send the field, but the Gateway only binds it for internal approval-runtime requests.",
    }),
  ),
  requireDeliveryRoute: Type.Optional(Type.Boolean()),
  suppressDelivery: Type.Optional(Type.Boolean()),
  deliverToApprovalClientsOnly: Type.Optional(Type.Boolean()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  twoPhase: Type.Optional(Type.Boolean()),
});

export const ExecApprovalResolveParamsSchema = closedObject({
  id: NonEmptyString,
  decision: NonEmptyString,
  reviewer: Type.Optional(ApprovalChannelReviewerSchema),
  grantExpiresInDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
});

export const ExecApprovalGrantsListParamsSchema = closedObject({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
});

export const ExecApprovalStandingGrantSchema = closedObject({
  grantId: NonEmptyString,
  mintedByApprovalId: NonEmptyString,
  agentId: NonEmptyString,
  cronJobId: NonEmptyString,
  cronJobName: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]),
  command: Type.String({ minLength: 1, maxLength: 512 }),
  cwd: Type.Union([Type.String({ minLength: 1, maxLength: 512 }), Type.Null()]),
  createdAtMs: Type.Integer({ minimum: 0 }),
  expiresAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  revokedAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  revokedBy: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]),
  lastUsedAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  useCount: Type.Integer({ minimum: 0 }),
});

export const ExecApprovalGrantsListResultSchema = closedObject({
  grants: Type.Array(ExecApprovalStandingGrantSchema, { maxItems: 500 }),
});

export const ExecApprovalGrantsRevokeParamsSchema = closedObject({
  grantId: NonEmptyString,
});

export const ExecApprovalGrantsRevokeResultSchema = closedObject({
  outcome: stringLiteralUnion(["revoked", "already-revoked", "not-found"]),
});

export type ExecApprovalsGetParams = Static<typeof ExecApprovalsGetParamsSchema>;
export type ExecApprovalsSetParams = Static<typeof ExecApprovalsSetParamsSchema>;
export type ExecApprovalsNativeCommitParams = Static<typeof ExecApprovalsNativeCommitParamsSchema>;
export type ExecApprovalsNativeRequest = Static<typeof ExecApprovalsNativeRequestSchema>;
export type ExecApprovalsNodeGetParams = Static<typeof ExecApprovalsNodeGetParamsSchema>;
export type ExecApprovalsNodeSnapshot = Static<typeof ExecApprovalsNodeSnapshotSchema>;
export type ExecApprovalsNodeSetParams = Static<typeof ExecApprovalsNodeSetParamsSchema>;
export type ExecApprovalsSnapshot = Static<typeof ExecApprovalsSnapshotSchema>;
export type ExecApprovalGetParams = Static<typeof ExecApprovalGetParamsSchema>;
export type ExecApprovalRequestParams = Static<typeof ExecApprovalRequestParamsSchema>;
export type ExecApprovalResolveParams = Static<typeof ExecApprovalResolveParamsSchema>;
export type ExecApprovalGrantsListParams = Static<typeof ExecApprovalGrantsListParamsSchema>;
export type ExecApprovalStandingGrant = Static<typeof ExecApprovalStandingGrantSchema>;
export type ExecApprovalGrantsListResult = Static<typeof ExecApprovalGrantsListResultSchema>;
export type ExecApprovalGrantsRevokeParams = Static<typeof ExecApprovalGrantsRevokeParamsSchema>;
export type ExecApprovalGrantsRevokeResult = Static<typeof ExecApprovalGrantsRevokeResultSchema>;
