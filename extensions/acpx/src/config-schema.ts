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
  "vibe",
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
    vibe: z.boolean().optional(),
  })
  .optional();

const ACPX_PERMISSION_MODES = ["approve-all", "approve-reads", "deny-all"] as const;
export type AcpxPermissionMode = (typeof ACPX_PERMISSION_MODES)[number];

const ACPX_NON_INTERACTIVE_POLICIES = ["deny", "fail"] as const;
export type AcpxNonInteractivePermissionPolicy = (typeof ACPX_NON_INTERACTIVE_POLICIES)[number];

export const DEFAULT_ACPX_TIMEOUT_SECONDS = 120;
export const ACPX_REFRESH_LAUNCH_ID_ENV = "ACPX_REFRESH_LAUNCH_ID";

export type McpServerConfig = z.output<typeof McpServerConfigSchema>;

export type ResolvedAcpxPluginConfig = {
  cwd: string;
  stateDir: string;
  probeAgent?: string;
  permissionMode: AcpxPermissionMode;
  nonInteractivePermissions: AcpxNonInteractivePermissionPolicy;
  pluginToolsMcpBridge: boolean;
  openClawToolsMcpBridge: boolean;
  timeoutSeconds?: number;
  agentProcessEnvAllow?: string[];
  agentProcessEnvBlock?: string[];
  mcpServers: Record<string, McpServerConfig>;
  agents: Record<string, AcpxAgentCommand>;
  refreshLaunchIdAgents: ReadonlySet<string>;
};

const nonEmptyTrimmedString = (message: string) =>
  z.string({ error: message }).trim().min(1, { error: message });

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
        passRefreshLaunchId: z.boolean().optional(),
      }),
    )
    .optional(),
});
