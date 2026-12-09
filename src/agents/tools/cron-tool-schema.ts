/** Model-facing schema and input validation for the cron tool. */
import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { Type, type TSchema } from "typebox";
import {
  AutomationOutcomeSchema,
  AutomationResultSummarySchema,
} from "../../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import { CyberAccessProgramSchema } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import { parseCronPacingBounds } from "../../cron/pacing.js";
import type { CronPacing } from "../../cron/types.js";
import { isCronModelManagementAllowed } from "../../gateway/cron-creator-authority-grant.js";
import { isCronSessionKey } from "../../sessions/session-key-utils.js";
import { isRecord } from "../../utils.js";
import { createCachedToolSchema } from "../schema/cached-schema.js";
import {
  optionalNonNegativeIntegerSchema,
  optionalPositiveIntegerSchema,
  optionalStringEnum,
  stringEnum,
} from "../schema/typebox.js";
import type { CronToolOptions } from "./cron-tool.types.js";
import { gatewayCallOptionSchemaProperties } from "./gateway-schema.js";

/** Only config and session facts shape the listing; execution enforces each turn's authority. */
export function resolveCronToolListing(
  opts: CronToolOptions | undefined,
  config: CronToolOptions["config"],
) {
  const callerScoped = !isCronModelManagementAllowed(config);
  const selfRemoveOnly =
    Boolean(opts?.selfRemoveOnlyJobId?.trim()) &&
    (!opts?.agentSessionKey?.trim() || isCronSessionKey(opts.agentSessionKey));
  return { callerScoped, selfRemoveOnly };
}

export const CRON_CREATION_PLAN_MAX_SLOTS = 24;
export const CronCreationSlotsSchema = Type.Array(
  Type.Object(
    {
      slotId: Type.String({ minLength: 1, maxLength: 64 }),
      name: Type.String({ minLength: 1, maxLength: 200 }),
    },
    { additionalProperties: false },
  ),
  {
    minItems: 1,
    maxItems: CRON_CREATION_PLAN_MAX_SLOTS,
    description: "Plan: ordered slots, with distinct IDs and user-facing names.",
  },
);

export const REMINDER_CONTEXT_MESSAGES_MAX = 10;
export const CRON_TOOL_LIST_MAX_LIMIT = 200;

// Spell out job properties for the model-facing schema; runtime validation
// still happens in normalizeCronJob* to avoid nested union schemas. One object
// schema serves both add (full job) and update (partial patch; null clears) so
// the near-duplicate shape ships once per prompt instead of twice.

const CRON_ACTIONS = [
  "status",
  "list",
  "get",
  "plan",
  "add",
  "update",
  "remove",
  "run",
  "runs",
  "wake",
  "bind",
  "scratch_get",
  "scratch_set",
  "record_result",
  "next_check",
] as const;

const CRON_SELF_ACTIONS = ["status", "list", "get", "remove", "runs"] as const;

const CRON_SCHEDULE_KINDS = ["at", "every", "cron", "stream", "event"] as const;
// When cron.triggers.enabled is explicitly false, the scheduler rejects
// stream schedules, script payloads, and condition triggers, so the
// model-facing schema must not advertise them.
const CRON_SCHEDULE_KINDS_TRIGGERS_DISABLED = ["at", "every", "cron"] as const;
const CRON_WAKE_MODES = ["now", "next-heartbeat"] as const;
const CRON_PAYLOAD_KINDS = ["systemEvent", "agentTurn", "script"] as const;
const CRON_PAYLOAD_KINDS_TRIGGERS_DISABLED = ["systemEvent", "agentTurn"] as const;
const CRON_DELIVERY_MODES = ["none", "announce", "webhook"] as const;
const CRON_RUN_MODES = ["due", "force"] as const;

type CronToolSchemaOptions = {
  agentSessionKey?: string;
  /** Gateway-wide management fields; omitted when config limits every turn to caller scope. */
  management?: boolean;
  allowCommandJobs?: boolean;
  selfRemoveOnly?: boolean;
  activeRun?: boolean;
  nextCheckEnabled?: boolean;
  /**
   * Whether cron.triggers.enabled is on for this deployment. When false, the
   * trigger-gated surfaces (job trigger, script payloads, stream
   * schedules) are omitted from the advertised schema so models cannot be
   * tempted into calls the scheduler always rejects. Defaults to true so
   * config-less callers keep the full surface.
   */
  triggersEnabled?: boolean;
};

function nullableStringSchema(description: string) {
  return Type.Optional(Type.Union([Type.String(), Type.Null()], { description }));
}
function nullableStringArraySchema(description: string) {
  return Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()], { description }));
}

function deliveryStringSchema(description: string) {
  return nullableStringSchema(`${description}, or null to clear`);
}

function createCronScheduleSchema(params: {
  triggersEnabled: boolean;
  management: boolean;
}): TSchema {
  return Type.Optional(
    Type.Object(
      {
        kind: optionalStringEnum(
          [
            ...(params.triggersEnabled
              ? CRON_SCHEDULE_KINDS
              : CRON_SCHEDULE_KINDS_TRIGGERS_DISABLED),
            ...(params.management ? ["on-exit"] : []),
          ],
          { description: "Schedule kind" },
        ),
        ...(params.triggersEnabled
          ? {
              source: Type.Optional(
                Type.String({ description: "Installed event-source plugin ID (kind=event)" }),
              ),
              options: Type.Optional(
                Type.Record(Type.String(), Type.Unknown(), {
                  description: "Event source options from its plugin catalog (kind=event)",
                }),
              ),
            }
          : {}),
        at: Type.Optional(
          Type.String({
            description:
              "One-shot ISO date/time. For local time, omit the offset and supply tz; do not convert to UTC.",
          }),
        ),
        everyMs: optionalPositiveIntegerSchema({
          description: "Interval ms (kind=every)",
          maximum: MAX_DATE_TIMESTAMP_MS,
        }),
        anchorMs: optionalNonNegativeIntegerSchema({
          description: "Start anchor ms (kind=every)",
          maximum: MAX_DATE_TIMESTAMP_MS,
        }),
        expr: Type.Optional(
          Type.String({
            description:
              'Cron wall-time expr; never UTC-convert. Missing tz preserves the existing cron timezone on update; otherwise Gateway local. Example "0 18 * * *", "Asia/Shanghai".',
          }),
        ),
        tz: Type.Optional(
          Type.String({
            description:
              'IANA zone for at/cron wall-clock fields, e.g. "Asia/Shanghai". Without tz: offsetless at is UTC; cron keeps its zone on update, otherwise Gateway host local timezone.',
          }),
        ),
        staggerMs: optionalNonNegativeIntegerSchema({
          description: "Jitter ms (kind=cron)",
          maximum: MAX_DATE_TIMESTAMP_MS,
        }),
        ...(params.triggersEnabled || params.management
          ? {
              command: Type.Optional(
                Type.Union(
                  [
                    Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
                    ...(params.management ? [Type.String()] : []),
                  ],
                  {
                    description:
                      "Supervised source argv (kind=stream; disabled when cron.triggers.enabled=false)",
                  },
                ),
              ),
              cwd: Type.Optional(Type.String({ description: "Working directory (kind=stream)" })),
              mode: optionalStringEnum(["line", "match"] as const, {
                description:
                  "Stream output: line accepts every line; match uses the match regex without a trigger script",
              }),
              match: Type.Optional(
                Type.String({
                  description:
                    "Regex source for mode=match, e.g. ERROR; matching output is appended to the payload",
                }),
              ),
              batchMs: optionalNonNegativeIntegerSchema(),
              maxBatchBytes: optionalNonNegativeIntegerSchema(),
            }
          : {}),
      },
      { additionalProperties: true },
    ),
  );
}

function createCronPacingSchema(): TSchema {
  const pacing = Type.Object(
    {
      min: Type.Optional(Type.String({ description: "Minimum dynamic delay" })),
      max: Type.Optional(Type.String({ description: "Maximum dynamic delay" })),
    },
    {
      additionalProperties: false,
      description: "Dynamic-cadence bounds; at least one of min or max is required",
    },
  );
  return Type.Optional(Type.Union([pacing, Type.Null()]));
}

export function assertCronPacingInput(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isRecord(value)) {
    throw new Error("cron pacing must be an object");
  }
  parseCronPacingBounds(value as CronPacing);
}

function createCronPayloadSchema(params: {
  triggersEnabled: boolean;
  management: boolean;
}): TSchema {
  return Type.Optional(
    Type.Object(
      {
        kind: optionalStringEnum(
          [
            ...(params.triggersEnabled ? CRON_PAYLOAD_KINDS : CRON_PAYLOAD_KINDS_TRIGGERS_DISABLED),
            ...(params.management ? ["command"] : []),
          ],
          { description: "Payload kind" },
        ),
        text: Type.Optional(Type.String({ description: "systemEvent text" })),
        message: Type.Optional(Type.String({ description: "agentTurn prompt" })),
        ...(params.management
          ? {
              argv: Type.Optional(
                Type.Array(Type.String(), { description: "Existing command job argv" }),
              ),
            }
          : {}),
        ...(params.triggersEnabled
          ? {
              script: Type.Optional(Type.String({ description: "Headless code-mode script" })),
            }
          : {}),
        model: nullableStringSchema("Model override, or null to clear"),
        thinking: Type.Optional(Type.String({ description: "Thinking override" })),
        timeoutSeconds: Type.Optional(
          Type.Union([Type.Number({ minimum: 0 }), Type.Null()], {
            description:
              "Timeout seconds (0 = none); null restores the default on update (omission preserves it)",
          }),
        ),
        ...(params.triggersEnabled
          ? {
              toolBudget: optionalPositiveIntegerSchema({
                description: "Maximum script tool calls",
              }),
            }
          : {}),
        lightContext: Type.Optional(
          Type.Boolean({
            description: "Lightweight bootstrap context (skip full workspace context)",
          }),
        ),
        includeReasoning: Type.Optional(
          Type.Boolean({ description: "Include reasoning with a meaningful delivered result" }),
        ),
        skipIfScratchEmpty: Type.Optional(
          Type.Boolean({
            description: "agentTurn: skip a run whose scratch checklist is explicitly empty",
          }),
        ),
        allowUnsafeExternalContent: Type.Optional(
          Type.Boolean({ description: "Allow untrusted external content in prompt" }),
        ),
        fallbacks: nullableStringArraySchema("Fallback models, or null to clear"),
        toolsAllow: nullableStringArraySchema(
          'Tool policy override. Omit on add or set null on update to use the default: plain agentTurn jobs store ["*"] and inherit their owner conversation policy; scripts, triggers, and captured app authority store creator tools. This normalization is expected, not a reason to edit or recreate the job. [] disables all tools; omit on update to preserve the existing policy.',
        ),
      },
      { additionalProperties: true },
    ),
  );
}

function createCronTriggerSchema(): TSchema {
  const trigger = Type.Object(
    {
      script: Type.String({ minLength: 1, maxLength: 65_536 }),
      once: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  );
  return Type.Optional(Type.Union([trigger, Type.Null()]));
}

function createCronDeliverySchema(): TSchema {
  const failureDestinationObject = Type.Object(
    {
      channel: deliveryStringSchema("Failure delivery channel"),
      to: deliveryStringSchema("Failure delivery target"),
      accountId: deliveryStringSchema("Failure delivery account"),
      mode: Type.Optional(
        Type.Union([Type.Literal("announce"), Type.Literal("webhook"), Type.Null()]),
      ),
    },
    { additionalProperties: true },
  );
  const completionDestinationObject = Type.Object(
    {
      mode: Type.Literal("webhook"),
      to: Type.String({
        minLength: 1,
        description: "Completion webhook target; only valid with delivery.mode=announce",
      }),
    },
    { additionalProperties: true },
  );

  return Type.Optional(
    Type.Object(
      {
        mode: optionalStringEnum(CRON_DELIVERY_MODES, { description: "Delivery mode" }),
        target: Type.Optional(
          Type.Union([Type.Literal("owner"), Type.Null()], {
            description: "owner: resolve the owner's direct message at delivery, never a group",
          }),
        ),
        directPolicy: Type.Optional(
          Type.Union([stringEnum(["allow", "block"]), Type.Null()], {
            description: "block: never deliver to a direct message",
          }),
        ),
        channel: deliveryStringSchema("Delivery channel"),
        to: deliveryStringSchema("Delivery target"),
        threadId: Type.Optional(
          Type.Union([Type.String(), Type.Number(), Type.Null()], {
            description: "Thread/topic id; set only when the user names that topic",
          }),
        ),
        bestEffort: Type.Optional(
          Type.Boolean({
            description:
              "Omitted/false requires requested delivery for successful completion; true lets successful execution complete and delete a one-shot despite failed/unknown delivery. Intentional silence succeeds in either mode.",
          }),
        ),
        accountId: deliveryStringSchema("Delivery account"),
        failureDestination: Type.Optional(
          Type.Union([failureDestinationObject, Type.Null()], {
            description:
              "Failure-alert route override; required-delivery failures bypass after but share the execution-alert cooldown; null clears.",
          }),
        ),
        completionDestination: Type.Optional(
          Type.Union([completionDestinationObject, Type.Null()], {
            description: "Completion webhook; requires delivery.mode=announce; null clears.",
          }),
        ),
      },
      { additionalProperties: true },
    ),
  );
}

// Keep the policy object first for restricted-provider projections; runtime
// validation must still accept the documented false sentinel.
function createCronFailureAlertSchema(): TSchema {
  return Type.Optional(
    Type.Union(
      [
        Type.Object(
          {
            after: optionalPositiveIntegerSchema({
              description:
                "Consecutive execution failures before alert; delivery failures bypass this threshold",
            }),
            channel: Type.Optional(Type.String({ description: "Alert channel" })),
            to: Type.Optional(Type.String({ description: "Alert target" })),
            cooldownMs: optionalNonNegativeIntegerSchema({ description: "Alert cooldown ms" }),
            includeSkipped: Type.Optional(Type.Boolean({ description: "Count skipped runs." })),
            mode: optionalStringEnum(["announce", "webhook"] as const),
            accountId: Type.Optional(Type.String()),
          },
          { additionalProperties: true },
        ),
        Type.Literal(false),
        Type.Null(),
      ],
      {
        description:
          "Failure alert policy/route override; null clears. Route-backed jobs default to after=2 for execution failures and cooldownMs=3600000 for all failure alerts; false disables execution/delivery alerts but not the auto-disable safety notice.",
      },
    ),
  );
}

// Flattened schema: runtime validates per-action requirements.
export function createCronToolSchema(options?: CronToolSchemaOptions): TSchema {
  return cronToolSchemas(options);
}

const cronToolSchemas = createCachedToolSchema({
  key: (options?: CronToolSchemaOptions) =>
    JSON.stringify([
      options?.triggersEnabled !== false,
      options?.management === true,
      options?.allowCommandJobs !== false,
      options?.selfRemoveOnly === true,
      options?.activeRun === true,
      options?.nextCheckEnabled === true,
      Boolean(options?.agentSessionKey?.trim()),
    ]),
  build: buildCronToolSchema,
});

function buildCronToolSchema(options?: CronToolSchemaOptions): TSchema {
  const triggersEnabled = options?.triggersEnabled !== false;
  const management = options?.management === true;
  const job = Type.Optional(
    Type.Object(
      {
        name: Type.Optional(Type.String({ description: "Job name" })),
        declarationKey: Type.Optional(
          Type.String({
            description: "Key to avoid duplicate declarations (add only).",
            minLength: 1,
            maxLength: 200,
          }),
        ),
        displayName: Type.Optional(
          Type.Union([Type.String({ maxLength: 200 }), Type.Null()], {
            description: "Human-readable label; null clears it",
          }),
        ),
        owner: Type.Optional(
          Type.Object(
            {
              agentId: Type.Optional(Type.String()),
              sessionKey: Type.Optional(Type.String()),
            },
            { additionalProperties: false },
          ),
        ),
        schedule: createCronScheduleSchema({
          triggersEnabled,
          management: management && options?.allowCommandJobs !== false,
        }),
        pacing: createCronPacingSchema(),
        activeHours: Type.Optional(
          Type.Union(
            [
              Type.Object(
                {
                  start: Type.String(),
                  end: Type.String(),
                  timezone: Type.Optional(Type.String()),
                },
                { additionalProperties: false },
              ),
              Type.Null(),
            ],
            { description: "End-exclusive execution window, manual runs included" },
          ),
        ),
        cyberAccessProgram: Type.Optional(
          Type.Union([CyberAccessProgramSchema, Type.Null()], {
            description:
              "Access for this scheduled agent turn: standard, daybreak_blue, or daybreak_red. Subject to current role and account grants at execution. Null clears the override.",
          }),
        ),
        restartRetry: Type.Optional(
          Type.Union([stringEnum(["once", "none"]), Type.Null()], {
            description:
              "Retry an interrupted time-scheduled agent turn once after a Gateway restart, or not at all. Null clears the saved policy on update.",
          }),
        ),
        idleOnly: Type.Optional(
          Type.Union([Type.Boolean(), Type.Null()], {
            description:
              "True waits for agent-wide quiet, including other cron jobs and foreground sessions, not just the target session; continuations may defer indefinitely on busy shared agents. False/unset uses normal admission; null clears.",
          }),
        ),
        ...(triggersEnabled ? { trigger: createCronTriggerSchema() } : {}),
        sessionTarget: Type.Optional(
          Type.String({
            description:
              "current | isolated | main | session:<key>; omitted = current for agentTurn, main for systemEvent",
          }),
        ),
        wakeMode: optionalStringEnum(CRON_WAKE_MODES, {
          description: 'main jobs: "now" (default) or "next-heartbeat"',
        }),
        payload: createCronPayloadSchema({
          triggersEnabled,
          management: management && options?.allowCommandJobs !== false,
        }),
        delivery: createCronDeliverySchema(),
        // Session-scoped updates reject retargeting; do not advertise it to the model.
        ...(management || !options?.agentSessionKey?.trim()
          ? { agentId: nullableStringSchema("Agent id, or null to clear it") }
          : {}),
        description: Type.Optional(Type.String({ description: "Human description" })),
        enabled: Type.Optional(Type.Boolean()),
        deleteAfterRun: Type.Optional(
          Type.Boolean({
            description:
              "Delete one-shot after successful completion: delivery confirmed, not requested, intentionally silent, or explicitly bestEffort. Failed/unknown required delivery retains it disabled.",
          }),
        ),
        sessionKey: nullableStringSchema("Explicit session key, or null to clear it"),
        failureAlert: createCronFailureAlertSchema(),
      },
      {
        additionalProperties: true,
        description:
          'Job fields. action="add": full job. action="update": partial patch — only supplied fields change; null clears.',
      },
    ),
  );
  const schema = Type.Object(
    {
      action: stringEnum(
        options?.selfRemoveOnly
          ? [
              ...CRON_ACTIONS.filter((action) =>
                CRON_SELF_ACTIONS.some((allowed) => allowed === action),
              ),
              ...(options.activeRun
                ? [
                    "scratch_get",
                    "scratch_set",
                    "record_result",
                    ...(options.nextCheckEnabled ? ["next_check"] : []),
                  ]
                : []),
            ]
          : CRON_ACTIONS,
      ),
      ...gatewayCallOptionSchemaProperties(),
      ...(!options?.selfRemoveOnly
        ? {
            names: Type.Optional(
              Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
                minItems: 1,
                maxItems: CRON_CREATION_PLAN_MAX_SLOTS,
                description:
                  "Plan: supply all automation names from the request in order, even for one job.",
              }),
            ),
            position: optionalPositiveIntegerSchema({
              maximum: CRON_CREATION_PLAN_MAX_SLOTS,
              description: "Add: one-based position in your plan; omit for a single job.",
            }),
            slots: Type.Optional(CronCreationSlotsSchema),
            planId: Type.Optional(
              Type.String({
                description: "Optional explicit binding for callers using slots instead of names.",
              }),
            ),
            slotId: Type.Optional(
              Type.String({
                description: "Optional explicit slot binding; not needed with names and position.",
              }),
            ),
          }
        : {}),
      includeDisabled: Type.Optional(
        Type.Boolean({ description: "List: false by default; true includes disabled saved jobs." }),
      ),
      limit: optionalPositiveIntegerSchema({
        maximum: CRON_TOOL_LIST_MAX_LIMIT,
        description: 'Maximum jobs or runs returned by action="list" or action="runs"',
      }),
      offset: optionalNonNegativeIntegerSchema({
        description:
          "Use nextOffset for the next list, runs, or scratch_get page (scratch_get also requires expectedRevision).",
      }),
      job,
      toolsAllowMode: Type.Optional(
        Type.Literal("exact", {
          description:
            'Add/update: use "exact" to keep the requested toolsAllow without configured default tools. Omitted adds cron.defaultTools before policy checks. An explicit [] always stays tool-less.',
        }),
      ),
      jobId: Type.Optional(Type.String()),
      id: Type.Optional(Type.String()),
      content: Type.Optional(Type.Union([Type.String({ maxLength: 262144 }), Type.Null()])),
      expectedRevision: optionalNonNegativeIntegerSchema(),
      maxChars: optionalPositiveIntegerSchema({
        description:
          "scratch_get: smaller page size in UTF-16 units for retrying a cut read at the same offset.",
      }),
      outcome: Type.Optional(AutomationOutcomeSchema),
      summary: Type.Optional(AutomationResultSummarySchema),
      in: Type.Optional(
        Type.String({
          description: 'Relative duration for action="next_check" (for example, "15m")',
        }),
      ),
      text: Type.Optional(Type.String({ description: 'systemEvent text for action="wake"' })),
      mode: optionalStringEnum(CRON_WAKE_MODES, {
        description: 'Wake mode for action="wake" (default next-heartbeat)',
      }),
      runMode: optionalStringEnum(CRON_RUN_MODES, {
        description:
          'Run mode for action="run": omitted defaults to "due"; use "force" to trigger now.',
      }),
      runId: Type.Optional(
        Type.String({ description: 'Run id from action="run" to read with action="runs"' }),
      ),
      contextMessages: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: REMINDER_CONTEXT_MESSAGES_MAX,
          description: "Embed this many recent chat lines in reminder text",
        }),
      ),
      agentId: Type.Optional(
        Type.String({
          description:
            'List filter for `action: "list"`; wake target override for `action: "wake"` (defaults to the calling agent when omitted on wake)',
        }),
      ),
      sessionKey: Type.Optional(
        Type.String({
          description:
            'Wake target override for `action: "wake"`: route the event to another session owned by the calling agent. Defaults to the resolved calling-session key when omitted.',
        }),
      ),
    },
    { additionalProperties: true },
  );
  if (options?.selfRemoveOnly) {
    return Type.Pick(schema, [
      "action",
      "timeoutMs",
      "includeDisabled",
      "jobId",
      "id",
      "in",
      "runId",
      ...(options.activeRun
        ? ["content", "expectedRevision", "offset", "maxChars", "outcome", "summary"]
        : []),
    ]);
  }
  return schema;
}
