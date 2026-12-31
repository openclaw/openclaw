import { parseIpAddressOrCidr } from "@openclaw/net-policy/ip";
import { z } from "zod";
import { LoggingLevelSchema } from "./zod-schema.root-support.js";

const MetricNamePrefixSchema = z
  .string()
  .max(128)
  .regex(/^(?:[A-Za-z][A-Za-z0-9_./-]*)?$/);

export const DiagnosticsConfigSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    flags: z.array(z.string()).optional(),
    otel: z
      .strictObject({
        enabled: z.boolean().optional(),
        endpoint: z.string().optional(),
        tracesEndpoint: z.string().optional(),
        metricsEndpoint: z.string().optional(),
        logsEndpoint: z.string().optional(),
        protocol: z.literal("http/protobuf").optional(),
        headers: z.record(z.string(), z.string()).optional(),
        serviceName: z.string().optional(),
        metricNamePrefix: MetricNamePrefixSchema.optional(),
        traces: z.boolean().optional(),
        metrics: z.boolean().optional(),
        logs: z.boolean().optional(),
        logsExporter: z
          .union([z.literal("otlp"), z.literal("stdout"), z.literal("both")])
          .optional(),
        sampleRate: z.number().min(0).max(1).optional(),
        flushIntervalMs: z.number().int().nonnegative().optional(),
        captureContent: z.boolean().optional(),
        captureModelServerAddress: z.boolean().optional(),
        controlUi: z.boolean().optional(),
        httpTraceparentProxies: z
          .array(
            z
              .string()
              .refine(
                (peer) => parseIpAddressOrCidr(peer) !== undefined,
                "Expected a proxy IP address or CIDR",
              ),
          )
          .optional(),
        postgresTraceComment: z.boolean().optional(),
      })
      .optional(),
    cacheTrace: z
      .strictObject({
        enabled: z.boolean().optional(),
      })
      .optional(),
  })
  .optional();

export const LoggingConfigSchema = z
  .strictObject({
    level: LoggingLevelSchema.optional(),
    file: z.string().optional(),
    maxFileBytes: z.number().int().positive().optional(),
    consoleLevel: LoggingLevelSchema.optional(),
    consoleStyle: z.union([z.literal("pretty"), z.literal("json")]).optional(),
    redactPatterns: z.array(z.string()).optional(),
    audit: z
      .strictObject({
        enabled: z.boolean().optional(),
        executionIdentity: z.boolean().optional(),
        messages: z.union([z.literal("off"), z.literal("direct"), z.literal("all")]).optional(),
        /** Record committed Gateway display-name changes in admin history. Default: false. */
        profileChanges: z.boolean().optional(),
      })
      .optional(),
  })
  .optional();
