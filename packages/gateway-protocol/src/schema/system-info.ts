import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { GatewayCompletionRouteSchema } from "./model-runtime-options.js";
import { GatewayEventLoopHealthSchema, GatewayProcessMemorySchema } from "./runtime-vitals.js";

/** Empty request payload for Gateway host system information. */
export const SystemInfoParamsSchema = closedObject({});

/** Where utility completions execute; absent when no owner can serve them. */
const UtilityModelRuntimeSchema = Type.Optional(GatewayCompletionRouteSchema);

const UtilityModelStatusSchema = Type.Union([
  closedObject({
    status: Type.Literal("auto"),
    model: Type.String({ minLength: 1 }),
    runtime: UtilityModelRuntimeSchema,
  }),
  closedObject({
    status: Type.Literal("configured"),
    model: Type.String({ minLength: 1 }),
    runtime: UtilityModelRuntimeSchema,
  }),
  closedObject({ status: Type.Literal("disabled") }),
  closedObject({ status: Type.Literal("unavailable") }),
]);

const nonnegativeInteger = Type.Integer({ minimum: 0 });
const SessionHealthSchema = closedObject({
  stuckCount: nonnegativeInteger,
  stuckSamples: Type.Optional(
    Type.Array(
      closedObject({ sessionKey: Type.String({ minLength: 1 }), idleMs: nonnegativeInteger }),
      { maxItems: 5 },
    ),
  ),
  turnErrors: nonnegativeInteger,
  replyLatency: closedObject({
    p95Ms: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    sampleCount: nonnegativeInteger,
  }),
  pendingQueue: closedObject({ depth: nonnegativeInteger, maxWaitMs: nonnegativeInteger }),
});

/** Gateway host identity and resource snapshot. */
export const SystemInfoResultSchema = closedObject({
  machineName: Type.String(),
  hostname: Type.String(),
  platform: Type.String(),
  release: Type.String(),
  arch: Type.String(),
  osLabel: Type.String(),
  lanAddress: Type.Optional(Type.String()),
  port: Type.Optional(Type.Integer()),
  nodeVersion: Type.String(),
  pid: Type.Integer(),
  /** Process-start identity for invalidating work that cannot survive a Gateway restart. */
  processInstanceId: Type.Optional(Type.String({ minLength: 1 })),
  uptimeMs: Type.Integer(),
  cpuCount: Type.Integer(),
  cpuModel: Type.Optional(Type.String()),
  loadAverage: Type.Optional(Type.Tuple([Type.Number(), Type.Number(), Type.Number()])),
  memoryTotalBytes: Type.Integer(),
  memoryFreeBytes: Type.Integer(),
  sessionHealth: Type.Optional(SessionHealthSchema),
  eventLoop: Type.Optional(GatewayEventLoopHealthSchema),
  processMemory: Type.Optional(GatewayProcessMemorySchema),
  diskTotalBytes: Type.Optional(Type.Integer()),
  diskAvailableBytes: Type.Optional(Type.Integer()),
  diskPath: Type.Optional(Type.String()),
  disks: Type.Optional(
    Type.Array(
      closedObject({
        path: Type.String({ minLength: 1 }),
        totalBytes: Type.Integer({ minimum: 1 }),
        availableBytes: Type.Integer({ minimum: 0 }),
      }),
    ),
  ),
  /** Resolved utility model for the configured default agent. */
  defaultAgentUtilityModel: Type.Optional(UtilityModelStatusSchema),
});

// Wire types derive directly from local schema consts so public d.ts graphs never
// pull in the ProtocolSchemas registry.
export type SystemInfoParams = Static<typeof SystemInfoParamsSchema>;
export type SystemInfoResult = Static<typeof SystemInfoResultSchema>;
