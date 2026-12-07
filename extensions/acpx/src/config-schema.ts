/**
 * ACPX plugin configuration schema and public config types. Runtime setup uses
 * this file as the single source of truth for validation and defaulting.
 */
import { z } from "zod";
import type { AcpxAgentCommand } from "./command-line.js";

export const ACPX_NATIVE_AGENT_IDS = [
  "opencode",
  "qwen",
  "pi",
  "kilocode",
  "copilot",
  "grok-build",
  "qoder",
  "antigravity",
] as const;
export type AcpxNativeAgentId = (typeof ACPX_NATIVE_AGENT_IDS)[number];
export const AcpxNativeAgentsSchema = z
  .strictObject({
    opencode: z.boolean().optional(),
    qwen: z.boolean().optional(),
    pi: z.boolean().optional(),
    kilocode: z.boolean().optional(),
    copilot: z.boolean().optional(),
    "grok-build": z.boolean().optional(),
    qoder: z.boolean().optional(),
    antigravity: z.boolean().optional(),
  })
  .optional();

const ACPX_PERMISSION_MODES = ["approve-all", "approve-reads", "deny-all"] as const;
/** Permission policy applied to interactive ACPX tool requests. */
export type AcpxPermissionMode = (typeof ACPX_PERMISSION_MODES)[number];

const ACPX_NON_INTERACTIVE_POLICIES = ["deny", "fail"] as const;
/** Permission policy applied when ACPX cannot ask a human for approval. */
export type AcpxNonInteractivePermissionPolicy = (typeof ACPX_NON_INTERACTIVE_POLICIES)[number];

/** Default timeout for ACPX startup and control operations. */
export const DEFAULT_ACPX_TIMEOUT_SECONDS = 120;
/** Default idle timeout before reaping retained persistent ACP worker processes (0 disables). */
export const DEFAULT_ACPX_IDLE_WORKER_TIMEOUT_SECONDS = 900;
/** Default maximum number of idle retained persistent ACP worker processes kept warm (0 disables). */
export const DEFAULT_ACPX_MAX_RETAINED_WORKERS = 4;

/** Raw MCP server command config accepted from plugin configuration. */
export type McpServerConfig = z.output<typeof McpServerConfigSchema>;

/** Fully resolved ACPX config consumed by the runtime service. */
export type ResolvedAcpxPluginConfig = {
  cwd: string;
  stateDir: string;
  probeAgent?: string;
  permissionMode: AcpxPermissionMode;
  nonInteractivePermissions: AcpxNonInteractivePermissionPolicy;
  pluginToolsMcpBridge: boolean;
  openClawToolsMcpBridge: boolean;
  timeoutSeconds?: number;
  idleWorkerTimeoutSeconds: number;
  maxRetainedWorkers: number;
  agentProcessEnvAllow?: string[];
  agentProcessEnvBlock?: string[];
  mcpServers: Record<string, McpServerConfig>;
  agents: Record<string, AcpxAgentCommand>;
};

const nonEmptyTrimmedString = (message: string) =>
  z.string({ error: message }).trim().min(1, { error: message });

// Mirrors acpx's name contract (non-empty, no '=' or NUL) and also rejects
// whitespace, which only appears in config through typos.
const envNameListSchema = (option: string) => {
  const message = `${option} must be an array of environment variable names`;
  const name = z
    .string({ error: message })
    .regex(/^[^=\s]+$/, { error: message })
    .refine((value) => !value.includes("\0"), { error: message });
  return z.array(name, { error: message }).optional();
};

const McpServerConfigSchema = z.object({
  command: nonEmptyTrimmedString("command must be a non-empty string").describe(
    "Command to run the MCP server",
  ),
  args: z
    .array(z.string({ error: "args must be an array of strings" }), {
      error: "args must be an array of strings",
    })
    .optional()
    .describe("Arguments to pass to the command"),
  env: z
    .record(z.string(), z.string({ error: "env values must be strings" }), {
      error: "env must be an object of strings",
    })
    .optional()
    .describe("Environment variables for the MCP server"),
});

/** Zod schema for validating raw ACPX plugin config from OpenClaw config. */
export const AcpxPluginConfigSchema = z.strictObject({
  nativeAgents: AcpxNativeAgentsSchema,
  cwd: nonEmptyTrimmedString("cwd must be a non-empty string").optional(),
  stateDir: nonEmptyTrimmedString("stateDir must be a non-empty string").optional(),
  probeAgent: nonEmptyTrimmedString("probeAgent must be a non-empty string").optional(),
  permissionMode: z
    .enum(ACPX_PERMISSION_MODES, {
      error: `permissionMode must be one of: ${ACPX_PERMISSION_MODES.join(", ")}`,
    })
    .optional(),
  nonInteractivePermissions: z
    .enum(ACPX_NON_INTERACTIVE_POLICIES, {
      error: `nonInteractivePermissions must be one of: ${ACPX_NON_INTERACTIVE_POLICIES.join(", ")}`,
    })
    .optional(),
  pluginToolsMcpBridge: z.boolean({ error: "pluginToolsMcpBridge must be a boolean" }).optional(),
  openClawToolsMcpBridge: z
    .boolean({ error: "openClawToolsMcpBridge must be a boolean" })
    .optional(),
  timeoutSeconds: z
    .number({ error: "timeoutSeconds must be a number >= 0.001" })
    .min(0.001, { error: "timeoutSeconds must be a number >= 0.001" })
    .default(DEFAULT_ACPX_TIMEOUT_SECONDS),
  idleWorkerTimeoutSeconds: z
    .number({ error: "idleWorkerTimeoutSeconds must be a number >= 0" })
    .min(0, { error: "idleWorkerTimeoutSeconds must be a number >= 0" })
    .default(DEFAULT_ACPX_IDLE_WORKER_TIMEOUT_SECONDS),
  maxRetainedWorkers: z
    .number({ error: "maxRetainedWorkers must be an integer >= 0" })
    .int({ error: "maxRetainedWorkers must be an integer >= 0" })
    .min(0, { error: "maxRetainedWorkers must be an integer >= 0" })
    .default(DEFAULT_ACPX_MAX_RETAINED_WORKERS),
  agentProcessEnvAllow: envNameListSchema("agentProcessEnvAllow"),
  agentProcessEnvBlock: envNameListSchema("agentProcessEnvBlock"),
  piSessionCatalog: z
    .strictObject({
      enabled: z.boolean({ error: "piSessionCatalog.enabled must be a boolean" }).default(true),
    })
    .optional(),
  mcpServers: z.record(z.string(), McpServerConfigSchema).optional(),
  agents: z
    .record(
      z.string(),
      z.strictObject({
        command: nonEmptyTrimmedString("agents.<id>.command must be a non-empty string"),
        args: z.array(z.string({ error: "args must be an array of strings" })).optional(),
      }),
    )
    .optional(),
});
