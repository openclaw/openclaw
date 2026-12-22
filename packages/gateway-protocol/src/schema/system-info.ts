import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { GatewayCompletionRouteSchema } from "./model-runtime-options.js";
import { GatewayEventLoopHealthSchema, GatewayProcessMemorySchema } from "./runtime-vitals.js";

export const SystemInfoParamsSchema = closedObject({});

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

export const SystemInfoResultSchema = closedObject({
  machineName: Type.String(),
  hostname: Type.String(),
  platform: Type.String(),
  release: Type.String(),
  arch: Type.String(),
  osLabel: Type.String(),
  lanAddress: Type.Optional(Type.String()),
  port: Type.Optional(Type.Integer()),
  runtime: Type.Optional(Type.Union([Type.Literal("node"), Type.Literal("bun")])),
  nodeVersion: Type.String(),
  pid: Type.Integer(),
  processInstanceId: Type.Optional(Type.String({ minLength: 1 })),
  uptimeMs: Type.Integer(),
  hostUptimeMs: Type.Optional(Type.Integer({ minimum: 0 })),
  cpuCount: Type.Integer(),
  cpuModel: Type.Optional(Type.String()),
  loadAverage: Type.Optional(Type.Tuple([Type.Number(), Type.Number(), Type.Number()])),
  memoryTotalBytes: Type.Integer(),
  memoryFreeBytes: Type.Integer(),
  eventLoop: Type.Optional(GatewayEventLoopHealthSchema),
  processMemory: Type.Optional(GatewayProcessMemorySchema),
  diskTotalBytes: Type.Optional(Type.Integer()),
  diskAvailableBytes: Type.Optional(Type.Integer()),
  diskAvailableWithPurgeableBytes: Type.Optional(Type.Integer()),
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
  defaultAgentUtilityModel: Type.Optional(UtilityModelStatusSchema),
});

export type SystemInfoParams = Static<typeof SystemInfoParamsSchema>;
export type SystemInfoResult = Static<typeof SystemInfoResultSchema>;

export const SYSTEMS_HISTORY_MAX_WINDOW_MS = 6 * 60 * 60 * 1000;

export const SystemsHistoryParamsSchema = closedObject({
  windowMs: Type.Optional(
    Type.Integer({ minimum: 60_000, maximum: SYSTEMS_HISTORY_MAX_WINDOW_MS }),
  ),
  sinceMs: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const SystemsHostSampleSchema = closedObject({
  atMs: Type.Integer({ minimum: 0 }),
  loadAverage: Type.Optional(Type.Tuple([Type.Number(), Type.Number(), Type.Number()])),
  memoryTotalBytes: Type.Integer({ minimum: 0 }),
  memoryFreeBytes: Type.Integer({ minimum: 0 }),
  diskTotalBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  diskAvailableBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  networkRxBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  networkTxBytes: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const SystemsHistoryResultSchema = closedObject({
  sampledAtMs: Type.Integer({ minimum: 0 }),
  intervalMs: Type.Integer({ minimum: 1 }),
  gateway: Type.Array(SystemsHostSampleSchema),
  nodes: Type.Array(
    closedObject({
      nodeId: Type.String({ minLength: 1 }),
      samples: Type.Array(SystemsHostSampleSchema),
    }),
  ),
});

export type SystemsHistoryParams = Static<typeof SystemsHistoryParamsSchema>;
export type SystemsHostSample = Static<typeof SystemsHostSampleSchema>;
export type SystemsHistoryResult = Static<typeof SystemsHistoryResultSchema>;
