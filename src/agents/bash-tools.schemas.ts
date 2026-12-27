import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  isSecretEgressProxyActive,
  secretEgressProxyRestrictsTraffic,
} from "../secrets/egress-proxy/registry.js";
import { isRequestedExecTargetAllowed, resolveExecHost } from "./bash-tools.exec-target.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { PROCESS_ACTION_GUIDANCE, PROCESS_TOOL_ACTIONS } from "./bash-tools.process-actions.js";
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
  reportOnExit: Type.Optional(
    Type.Boolean({
      description:
        "Set true when the user is waiting for your final update after this command exits in the background. Omit or set false for internal checks.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Start an independent service now. It keeps running after this call, the turn, request Stop and a one-shot CLI exit. Without pty, on a Gateway host with a systemd user manager or a macOS login session, it also survives a Gateway restart but takes no process input. Session reset, new, delete or archive stops it, and a subagent's services stop when the subagent ends; stop it earlier with process kill. Use yieldMs for ordinary work. No built-in timeout; timeoutSeconds or a configured default applies.",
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
  "host" | "sandbox" | "sandboxRequired" | "elevated"
>;

function offersSecretProxyOptOut(defaults?: ExecSchemaDefaults): boolean {
  if (!isSecretEgressProxyActive() || secretEgressProxyRestrictsTraffic()) {
    return false;
  }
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
    `${defaults?.sandboxRequired ? "sandbox" : (defaults?.host ?? "auto")}:${Boolean(defaults?.sandbox)}:${defaults?.sandbox?.placement === true}:${offersSecretProxyOptOut(defaults)}`,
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
  return offersSecretProxyOptOut(defaults)
    ? {
        standard: complete,
        completion: Type.Omit(complete, ["yieldMs", "background", "reportOnExit"]),
      }
    : {
        standard: Type.Omit(complete, ["secretProxy"]),
        completion: Type.Omit(complete, ["secretProxy", "yieldMs", "background", "reportOnExit"]),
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
