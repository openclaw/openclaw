import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  isSecretEgressProxyActive,
  secretEgressProxyRestrictsTraffic,
} from "../secrets/egress-proxy/registry.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { readSecretStoreOnRequestState } from "../secrets/store/secret-store-on-request-state.js";
import { EXEC_SECRETS_MAX } from "./bash-tools.exec-secrets.js";
import { isRequestedExecTargetAllowed, resolveExecHost } from "./bash-tools.exec-target.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { PROCESS_ACTION_GUIDANCE, PROCESS_TOOL_ACTIONS } from "./bash-tools.process-actions.js";
import { githubCredentialEnvironmentExclusions } from "./github-tool-identity-env.js";
import { createCachedToolSchema } from "./schema/cached-schema.js";
import { executionTitleSchema, optionalStringEnum } from "./schema/typebox.js";

const EXEC_TOOL_HOST_VALUES = ["auto", "sandbox", "gateway", "node"] as const;

export const execSchema = Type.Object({
  title: executionTitleSchema(),
  command: Type.String({ description: "Shell command." }),
  workdir: Type.Optional(
    Type.String({
      description:
        "Working directory for the command. Omit/empty string: default; whitespace-only invalid.",
    }),
  ),
  env: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: "Literal overrides; no expansion. Omit to inherit.",
    }),
  ),
  yieldMs: Type.Optional(
    Type.Number({
      description:
        "Milliseconds before returning an ordinary-command handle; default 10000, max 120000.",
    }),
  ),
  awaitResults: Type.Optional(
    Type.Boolean({
      description:
        "Wait for a bounded command to finish. If it is still running after two minutes and process continuation is available, use the returned process handle. Not for detached servers.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Start a service that survives this turn, request Stop and one-shot CLI exit. Without pty on a Gateway with systemd user manager or macOS login, it also survives restart but accepts no input. Session reset, new, deletion, archive, subagent exit or process kill stops it. Use yieldMs for ordinary work. No built-in timeout; timeoutSeconds or a configured default applies.",
    }),
  ),
  replyOnExit: Type.Optional(
    Type.Boolean({
      description:
        "Set true for each background result the user is waiting for. Omit for internal checks.",
    }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Number({
      description:
        "With awaitResults, on nodes, or without a process handle, limits command runtime in seconds. Node approval can add time before launch. Otherwise returns a handle after this wait and lets the command run until the configured exec timeout (default 1800). Larger values extend that limit. With background, sets service lifetime. 0 disables the command timeout.",
    }),
  ),
  pty: Type.Optional(
    Type.Boolean({
      description: "PTY for TTY-required CLIs/coding agents.",
    }),
  ),
  elevated: Type.Optional(
    Type.Boolean({
      description: "Host elevation if allowed.",
    }),
  ),
  secretProxy: Type.Optional(
    Type.Boolean({
      description:
        "Gateway host only. false: skip OpenClaw's secret proxy; the command gets no protected stored secrets. Use for a daemon that detaches itself, or a background service that must survive a Gateway restart, when it needs no stored secret.",
    }),
  ),
  secrets: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: EXEC_SECRETS_MAX,
      description:
        "Gateway host only. Names of on-request stored secrets or env entries this command needs; the secrets tool (action list) shows them, and without that tool you ask the operator. Entries set to always arrive without being named.",
    }),
  ),
  host: optionalStringEnum(EXEC_TOOL_HOST_VALUES, {
    description: "Omit: named node or configured host. auto: configured host.",
  }),
  ask: Type.Optional(
    Type.String({
      description:
        "Requests stricter approvals under tools.exec.mode and host policy; channel-origin calls cannot override host ask=off.",
    }),
  ),
  node: Type.Optional(
    Type.String({
      description: "Node id/name; implies host=node if host is omitted. Other hosts conflict.",
    }),
  ),
});

export function createExecSchema(defaults?: ExecSchemaDefaults) {
  return execSchemas(defaults).standard;
}

export function createExecCompletionSchema(defaults?: ExecSchemaDefaults) {
  return execSchemas(defaults).completion;
}

type ExecSchemaDefaults = Pick<
  ExecToolDefaults,
  "host" | "sandbox" | "sandboxRequired" | "elevated" | "config" | "preparedRunEnvironment"
>;

function offersSecretProxyOptOut(defaults?: ExecSchemaDefaults): boolean {
  if (!isSecretEgressProxyActive() || secretEgressProxyRestrictsTraffic()) {
    return false;
  }
  return mayRunOnGateway(defaults);
}

function offersSecretSelection(defaults?: ExecSchemaDefaults): boolean {
  if (!mayRunOnGateway(defaults)) {
    return false;
  }
  const onRequest = readSecretStoreOnRequestState();
  const names = isSecretEgressProxyActive()
    ? [...onRequest.env, ...onRequest.protected]
    : onRequest.env;
  if (names.length === 0) {
    return false;
  }
  const excluded = new Set(
    defaults?.preparedRunEnvironment?.excludedStoreNames ??
      githubCredentialEnvironmentExclusions({
        config: defaults?.config ?? {},
        sourceConfig: getActiveSecretsRuntimeConfigSnapshot()?.sourceConfig,
      }).excludedStoreNames,
  );
  return names.some((name) => !excluded.has(name));
}

export function mayRunOnGateway(defaults?: ExecSchemaDefaults): boolean {
  if (defaults?.sandboxRequired) {
    return false;
  }
  const mayElevate = defaults?.elevated?.enabled === true && defaults.elevated.allowed;
  return (
    resolveExecHost({ elevated: false }, defaults) === "gateway" ||
    (mayElevate && resolveExecHost({ elevated: true }, defaults) === "gateway")
  );
}

const execSchemas = createCachedToolSchema({
  key: (defaults?: ExecSchemaDefaults) =>
    `${defaults?.sandboxRequired ? "sandbox" : (defaults?.host ?? "auto")}:${Boolean(defaults?.sandbox)}:${defaults?.sandbox?.placement === true}:${offersSecretProxyOptOut(defaults)}:${offersSecretSelection(defaults)}`,
  build: buildExecSchemas,
});

function buildExecSchemas(defaults?: ExecSchemaDefaults) {
  const sandboxAvailable = Boolean(defaults?.sandbox);
  const placementSandbox = defaults?.sandbox?.placement === true;
  const configuredTarget = defaults?.sandboxRequired ? "sandbox" : (defaults?.host ?? "auto");
  const hosts = EXEC_TOOL_HOST_VALUES.filter(
    (requestedTarget) =>
      requestedTarget === "auto" ||
      ((requestedTarget !== "sandbox" || sandboxAvailable) &&
        isRequestedExecTargetAllowed({
          configuredTarget,
          requestedTarget,
          sandboxAvailable,
          placementSandbox,
        })),
  );
  const complete = Type.Object({
    ...execSchema.properties,
    host: optionalStringEnum(hosts, {
      description: `Omit: named node or configured host (${configuredTarget === "auto" ? (sandboxAvailable ? "sandbox" : "gateway") : configuredTarget}). auto: configured host.`,
    }),
  });
  const hidden = [
    ...(offersSecretProxyOptOut(defaults) ? [] : (["secretProxy"] as const)),
    ...(offersSecretSelection(defaults) ? [] : (["secrets"] as const)),
  ];
  return {
    standard: Type.Omit(complete, hidden),
    completion: Type.Omit(complete, [...hidden, "yieldMs", "background", "replyOnExit"]),
  };
}

export const nodeExecSchema = Type.Object({
  title: execSchema.properties.title,
  command: execSchema.properties.command,
  workdir: execSchema.properties.workdir,
  env: execSchema.properties.env,
  timeoutSeconds: execSchema.properties.timeoutSeconds,
  host: optionalStringEnum(["node"] as const, {
    description: "Exec target. Only node is available on this tool surface.",
  }),
  node: execSchema.properties.node,
});

export const PROCESS_OBSERVATION_REPEATABLE = { actions: ["list", "poll", "log"] } as const;

export function isProcessObservationAction(args: unknown): boolean {
  const action = asNonArrayRecord(args).action;
  return (
    typeof action === "string" && PROCESS_OBSERVATION_REPEATABLE.actions.some((a) => a === action)
  );
}

export const processSchema = Type.Object({
  action: Type.String({
    enum: [...PROCESS_TOOL_ACTIONS],
    description: PROCESS_ACTION_GUIDANCE,
  }),
  sessionId: Type.Optional(Type.String({ description: "Required for every action except list." })),
  data: Type.Optional(Type.String({ description: "Data to write for write" })),
  keys: Type.Optional(
    Type.Array(Type.String(), { description: "Key tokens to send for send-keys" }),
  ),
  hex: Type.Optional(Type.Array(Type.String(), { description: "Hex bytes to send for send-keys" })),
  literal: Type.Optional(Type.String({ description: "Literal string for send-keys" })),
  text: Type.Optional(Type.String({ description: "Text to paste for paste" })),
  bracketed: Type.Optional(Type.Boolean({ description: "Wrap paste in bracketed mode" })),
  eof: Type.Optional(Type.Boolean({ description: "Close stdin after write" })),
  offset: Type.Optional(Type.Number({ description: "Log offset" })),
  limit: Type.Optional(Type.Number({ description: "Log length" })),
  timeout: Type.Optional(
    Type.Number({
      description:
        "For poll: wait up to this many milliseconds before returning; max 30000 ms, higher values are clamped to 30000",
      minimum: 0,
    }),
  ),
});
