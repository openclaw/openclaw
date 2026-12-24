import { z } from "zod";
import { updateFailureSchema, type TriageUpdateFailure } from "../commands/triage-update.js";

export const updateRepairBudgetSchema = z.object({
  maxTurns: z.number().int().nonnegative().default(3),
  wallClockMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  perTurnMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  maxToolCalls: z.number().int().nonnegative().default(40),
});
export const updateRepairValidationSchema = z.object({
  ok: z.boolean(),
  score: z.number().finite(),
  summary: z.string(),
  stopReason: z.string().max(1024).optional(),
});
export const UPDATE_REPAIR_TEXT_MAX_CHARS = 1024;
const text = z.string().max(UPDATE_REPAIR_TEXT_MAX_CHARS);
const wireValidation = updateRepairValidationSchema.extend({ summary: text });
const status = z.enum(["repaired", "improved", "unrepaired", "unavailable", "aborted"]);
const turn = z.number().int().positive();
const attempt = z.object({
  turn,
  model: text,
  provider: text,
  durationMs: z.number().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  validation: wireValidation,
  summary: text,
});
const event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("route-selected"), model: text, provider: text }),
  z.object({ type: z.literal("turn-started"), turn, model: text, provider: text }),
  attempt.extend({ type: z.literal("turn-finished") }),
  z.object({
    type: z.literal("validation"),
    turn: z.number().int().nonnegative(),
    validation: wireValidation,
  }),
  z.object({ type: z.literal("stopped"), status, reason: text.optional() }),
]);
const repairTarget = z.object({
  stateDir: z.string(),
  configPath: z.string(),
  workspaceDir: z.string(),
  installRoot: z.string(),
  environment: z.record(z.string(), z.string().optional()).optional(),
});
const requester = z
  .object({
    channel: text.optional(),
    accountId: text.optional(),
    senderId: text.optional(),
    authorizationSource: text.optional(),
  })
  .optional();
const turnResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("completed"),
    model: text,
    provider: text,
    toolCalls: z.number().int().nonnegative(),
    summary: text,
    timedOut: z.boolean(),
  }),
  z.object({ status: z.enum(["unavailable", "aborted"]), reason: text }),
]);
const updateRepairWorkerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    candidateRehearsal: z.literal(true).optional(),
    repairTurns: z.literal(true).optional(),
    executorDelegation: z.literal("pid-start-v1").optional(),
  }),
  z.object({ type: z.literal("turn-result"), result: turnResult }),
  z.object({ type: z.literal("validate"), id: turn }),
  z.object({ type: z.literal("cancel-validation"), id: turn }),
  z.object({ type: z.literal("event"), event }),
  z.object({
    type: z.literal("result"),
    result: z.object({
      status,
      attempts: z.array(attempt),
      finalValidation: wireValidation,
      reason: text.optional(),
    }),
  }),
]);
export const updateRepairParentMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    runId: text.optional(),
    requester,
    target: repairTarget,
    failure: updateFailureSchema,
    context: z.object({
      phase: z.enum(["validating", "verifying"]).optional(),
      beforeVersion: text.optional(),
      targetVersion: text.optional(),
      symptoms: z.array(text).max(20).optional(),
    }),
    budget: updateRepairBudgetSchema,
  }),
  z.object({
    type: z.literal("turn"),
    runId: text.min(1),
    requester,
    target: repairTarget,
    executor: z.record(z.string(), z.unknown()),
    prompt: z.string().max(8 * 1024),
    wallClockMs: updateRepairBudgetSchema.shape.wallClockMs,
    timeoutMs: updateRepairBudgetSchema.shape.perTurnMs,
    maxToolCalls: updateRepairBudgetSchema.shape.maxToolCalls,
  }),
  z.object({
    type: z.literal("validation-result"),
    id: turn,
    validation: wireValidation,
  }),
  z.object({ type: z.literal("validation-error"), id: turn, reason: text }),
  z.object({ type: z.literal("cancel"), reason: text }),
]);
export type UpdateRepairWorkerMessage = z.infer<typeof updateRepairWorkerMessageSchema>;
type UpdateRepairParentMessage = z.infer<typeof updateRepairParentMessageSchema>;
export const UPDATE_REPAIR_IPC_MAX_BYTES = 64 * 1024;

export type UpdateRepairTarget = Extract<UpdateRepairParentMessage, { type: "start" }>["target"];
export type UpdateRepairValidation = z.infer<typeof updateRepairValidationSchema>;
export type UpdateRepairResult = Extract<UpdateRepairWorkerMessage, { type: "result" }>["result"];
type UpdateRepairEvent = Extract<UpdateRepairWorkerMessage, { type: "event" }>["event"];
export type UpdateRepairParams = {
  target: UpdateRepairTarget;
  context: TriageUpdateFailure & {
    phase: "validating" | "verifying";
    beforeVersion?: string;
    targetVersion?: string;
    symptoms?: string[];
  };
  validate: (signal: AbortSignal) => Promise<UpdateRepairValidation>;
  budget?: Omit<z.input<typeof updateRepairBudgetSchema>, "maxTurns">;
  onEvent?: (event: UpdateRepairEvent) => void;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
};

export type UpdateRepairTurnResult = z.infer<typeof turnResult>;
export type UpdateRepairTurnMessage = Extract<UpdateRepairParentMessage, { type: "turn" }>;

export type UpdateRepairTurnRunner = (params: {
  prompt: string;
  wallClockMs: number;
  timeoutMs: number;
  maxToolCalls: number;
  signal: AbortSignal;
  isCurrent: () => boolean;
  onRoute: (route: { model: string; provider: string }) => void;
}) => Promise<UpdateRepairTurnResult>;
