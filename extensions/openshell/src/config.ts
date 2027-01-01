import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildPluginConfigSchema, type OpenClawPluginConfigSchema } from "openclaw/plugin-sdk/core";
import {
  formatPluginConfigIssue,
  mapPluginConfigIssues,
} from "openclaw/plugin-sdk/extension-shared";
import { MAX_TIMER_TIMEOUT_SECONDS } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { z } from "zod";

type ProducedOpenShellPluginConfig = ReturnType<typeof resolveOpenShellPluginConfig>;
type OptionalOpenShellFields = "gateway" | "gatewayEndpoint" | "workspace" | "policy";
export type ResolvedOpenShellPluginConfig = Omit<
  ProducedOpenShellPluginConfig,
  OptionalOpenShellFields
> &
  Partial<Pick<ProducedOpenShellPluginConfig, OptionalOpenShellFields>>;

const DEFAULT_COMMAND = "openshell";
const DEFAULT_MODE = "mirror";
const DEFAULT_SOURCE = "openclaw";
const DEFAULT_REMOTE_WORKSPACE_DIR = "/sandbox";
const DEFAULT_REMOTE_AGENT_WORKSPACE_DIR = "/agent";
const DEFAULT_TIMEOUT_MS = 120_000;
const OPEN_SHELL_MANAGED_REMOTE_PATH = /^\/(?:sandbox|agent)(?:\/|$)/;

const nonEmptyTrimmedString = (message: string) =>
  z.string({ error: message }).trim().min(1, { error: message });

const openShellManagedRemotePath = (fieldName: string) =>
  nonEmptyTrimmedString(`${fieldName} must be a non-empty string`)
    .regex(OPEN_SHELL_MANAGED_REMOTE_PATH, {
      error: (issue) =>
        String(issue.input).startsWith("/")
          ? `OpenShell ${fieldName} must stay under /sandbox or /agent`
          : `OpenShell ${fieldName} must be absolute`,
    })
    .refine((value) => OPEN_SHELL_MANAGED_REMOTE_PATH.test(path.posix.normalize(value)), {
      error: `OpenShell ${fieldName} must stay under /sandbox or /agent`,
    });

const openShellWorkspaceName = z
  .string({ error: "workspace must be a valid OpenShell workspace name" })
  .trim()
  .min(1, { error: "workspace must be a valid OpenShell workspace name" })
  .max(19, { error: "workspace must be at most 19 characters" })
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    error:
      "workspace must contain lowercase alphanumeric characters or single hyphens and must not start or end with a hyphen",
  });

const OpenShellWorkerConfigSchema = z.strictObject({
  agentWorkspace: z
    .strictObject({
      agentId: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      remoteRoot: openShellManagedRemotePath("worker.agentWorkspace.remoteRoot").refine(
        (value) =>
          path.posix.normalize(value) === value &&
          !["/sandbox", "/agent"].includes(value) &&
          !["\\", "\0", "*", "?", "[", "]", "{", "}", "!", "(", ")"].some((part) =>
            value.includes(part),
          ),
        "worker.agentWorkspace.remoteRoot must be a normalized directory below /sandbox or /agent without glob characters",
      ),
    })
    .optional(),
  nodeCommand: nonEmptyTrimmedString("worker.nodeCommand must be a non-empty string").default(
    "openclaw",
  ),
  nodeExecutable: nonEmptyTrimmedString("worker.nodeExecutable must be a non-empty string").default(
    "node",
  ),
  stateDir: openShellManagedRemotePath("worker.stateDir").default("/sandbox/.openclaw-node"),
  model: z.strictObject({
    provider: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9_-]*$/),
    id: z.string().trim().min(1),
    api: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
    baseUrl: z.url().refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      );
    }, "worker.model.baseUrl must be an HTTPS endpoint without credentials, query, or fragment"),
    credentialEnv: z
      .string()
      .regex(
        /^(?!NODE_|OPENCLAW_|OPENSHELL_|PATH$|HOME$|TMPDIR$|TMP$|TEMP$|LANG$|TZ$)[A-Z][A-Z0-9_]*$/,
        "Use a dedicated model credential environment variable, not a runtime control variable",
      ),
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    reasoning: z.boolean().default(false),
    input: z
      .array(z.enum(["text", "image"]))
      .min(1)
      .default(["text"]),
  }),
});

const OpenShellPluginConfigSchema = z.strictObject({
  worker: OpenShellWorkerConfigSchema.optional(),
  mode: z.enum(["mirror", "remote"], { error: "mode must be one of mirror, remote" }).optional(),
  command: nonEmptyTrimmedString("command must be a non-empty string").optional(),
  gateway: nonEmptyTrimmedString("gateway must be a non-empty string").optional(),
  gatewayEndpoint: nonEmptyTrimmedString("gatewayEndpoint must be a non-empty string").optional(),
  workspace: openShellWorkspaceName.optional(),
  from: nonEmptyTrimmedString("from must be a non-empty string").optional(),
  policy: nonEmptyTrimmedString("policy must be a non-empty string").optional(),
  providers: z
    .array(
      z.string({ error: "providers must be an array of strings" }).trim().min(1, {
        error: "providers must be an array of strings",
      }),
      {
        error: "providers must be an array of strings",
      },
    )
    .optional(),
  gpu: z.boolean({ error: "gpu must be a boolean" }).optional(),
  autoProviders: z.boolean({ error: "autoProviders must be a boolean" }).optional(),
  remoteWorkspaceDir: openShellManagedRemotePath("remoteWorkspaceDir").optional(),
  remoteAgentWorkspaceDir: openShellManagedRemotePath("remoteAgentWorkspaceDir").optional(),
  timeoutSeconds: z
    .number({
      error: `timeoutSeconds must be a number between 1 and ${MAX_TIMER_TIMEOUT_SECONDS}`,
    })
    .min(1, { error: "timeoutSeconds must be a number >= 1" })
    .max(MAX_TIMER_TIMEOUT_SECONDS, {
      error: `timeoutSeconds must be a number <= ${MAX_TIMER_TIMEOUT_SECONDS}`,
    })
    .optional(),
});

function normalizeOpenShellRemotePath(value: string): string {
  const normalized = path.posix.normalize(value);
  if (!OPEN_SHELL_MANAGED_REMOTE_PATH.test(normalized)) {
    throw new Error(`OpenShell remote path must stay under /sandbox or /agent: ${value}`);
  }
  return normalized;
}

export function createOpenShellPluginConfigSchema(): OpenClawPluginConfigSchema {
  return buildPluginConfigSchema(OpenShellPluginConfigSchema, {
    safeParse(value) {
      if (value === undefined) {
        return { success: true, data: undefined };
      }
      const parsed = OpenShellPluginConfigSchema.safeParse(value);
      if (parsed.success) {
        return { success: true, data: parsed.data };
      }
      return {
        success: false,
        error: {
          issues: mapPluginConfigIssues(parsed.error.issues),
        },
      };
    },
  });
}

export function resolveOpenShellPluginConfig(value: unknown, config?: OpenClawConfig) {
  const parsed = OpenShellPluginConfigSchema.safeParse(value === undefined ? {} : value);
  if (!parsed.success) {
    const message = formatPluginConfigIssue(parsed.error.issues[0]);
    throw new Error(`Invalid openshell plugin config: ${message}`);
  }
  const cfg = parsed.data;
  return {
    ...(cfg.worker ? { worker: cfg.worker } : {}),
    mode: cfg.mode ?? DEFAULT_MODE,
    command: cfg.command ?? DEFAULT_COMMAND,
    gateway: cfg.gateway,
    gatewayEndpoint: cfg.gatewayEndpoint,
    workspace: cfg.workspace,
    from: cfg.from ?? DEFAULT_SOURCE,
    policy: cfg.policy,
    providers: [...new Set(cfg.providers ?? [])],
    gpu: cfg.gpu ?? false,
    autoProviders: cfg.autoProviders ?? true,
    remoteWorkspaceDir: normalizeOpenShellRemotePath(
      cfg.remoteWorkspaceDir ?? DEFAULT_REMOTE_WORKSPACE_DIR,
    ),
    remoteAgentWorkspaceDir: normalizeOpenShellRemotePath(
      cfg.remoteAgentWorkspaceDir ?? DEFAULT_REMOTE_AGENT_WORKSPACE_DIR,
    ),
    get timeoutMs() {
      return typeof cfg.timeoutSeconds === "number"
        ? Math.floor(cfg.timeoutSeconds * 1000)
        : resolveTimeoutMs("plugin.openshell.command", DEFAULT_TIMEOUT_MS, config);
    },
  };
}

export function resolveOpenShellCreateTimeoutMs(
  config: OpenClawConfig,
  plugin: ResolvedOpenShellPluginConfig,
) {
  const configuredCommand = config.plugins?.entries?.openshell?.config?.timeoutSeconds;
  const createTimeout = resolveTimeoutMs(
    "plugin.openshell.sandbox-create",
    Math.max(300_000, plugin.timeoutMs),
    config,
  );
  return typeof configuredCommand === "number"
    ? Math.max(plugin.timeoutMs, createTimeout)
    : createTimeout;
}
