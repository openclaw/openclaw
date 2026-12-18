import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  canOfferExecMachines,
  type ExecTargetDefaults,
  isRequestedExecTargetAllowed,
} from "./bash-tools.exec-target.js";
import { createCachedToolSchema } from "./schema/cached-schema.js";
import { executionTitleSchema, optionalStringEnum } from "./schema/typebox.js";

const EXEC_TOOL_HOST_VALUES = ["auto", "sandbox", "gateway", "node"] as const;
const PROCESS_TOOL_ACTIONS = [
  "list",
  "poll",
  "log",
  "write",
  "send-keys",
  "submit",
  "paste",
  "kill",
  "clear",
  "remove",
] as const;

const baseExecSchema = Type.Object({
  title: executionTitleSchema(),
  command: Type.String({ description: "Shell command." }),
  workdir: Type.Optional(
    Type.String({
      description: "Working directory. Empty = default. Whitespace-only invalid.",
    }),
  ),
  env: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: "Literal overrides. Omit to inherit.",
    }),
  ),
  yieldMs: Type.Optional(
    Type.Number({
      description: "Delay in ms before returning a handle. Default 10000, max 120000.",
    }),
  ),
  awaitResults: Type.Optional(
    Type.Boolean({
      description:
        "Wait up to two minutes for a bounded command. If still running, use the returned process handle when available. Not for servers.",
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
  host: optionalStringEnum(EXEC_TOOL_HOST_VALUES, {
    description: "Omit: named node or configured host. auto: configured host.",
  }),
  ask: Type.Optional(
    Type.String({
      description: "Request stricter approval. Channel calls cannot override host ask=off.",
    }),
  ),
  node: Type.Optional(
    Type.String({
      description: "Paired node ID/name. Implies host=node.",
    }),
  ),
});

export const execSchema = Type.Object(
  {
    action: optionalStringEnum(["run", "list_machines"] as const),
    machine: Type.Optional(Type.String()),
    ...baseExecSchema.properties,
    command: Type.Optional(baseExecSchema.properties.command),
  },
  {
    if: { required: ["action"], properties: { action: { const: "list_machines" } } },
    else: { required: ["command"] },
  },
);

export function createExecSchema(defaults?: ExecTargetDefaults) {
  return execSchemas(defaults).standard;
}

export function createExecCompletionSchema(defaults?: ExecTargetDefaults) {
  return execSchemas(defaults).completion;
}

const execSchemas = createCachedToolSchema({
  key: (defaults?: ExecTargetDefaults) =>
    `${defaults?.sandboxRequired ? "sandbox" : (defaults?.host ?? "auto")}:${Boolean(defaults?.sandbox)}:${canOfferExecMachines(defaults)}`,
  build: buildExecSchemas,
});

function buildExecSchemas(defaults?: ExecTargetDefaults) {
  const sandboxAvailable = Boolean(defaults?.sandbox);
  const configuredTarget = defaults?.sandboxRequired ? "sandbox" : (defaults?.host ?? "auto");
  const hosts = EXEC_TOOL_HOST_VALUES.filter(
    (requestedTarget) =>
      requestedTarget === "auto" ||
      ((requestedTarget !== "sandbox" || sandboxAvailable) &&
        isRequestedExecTargetAllowed({ configuredTarget, requestedTarget, sandboxAvailable })),
  );
  const standard = Type.Object({
    ...(canOfferExecMachines(defaults) ? execSchema : baseExecSchema).properties,
    host: optionalStringEnum(hosts, {
      description: `Default/auto: ${configuredTarget === "auto" ? (sandboxAvailable ? "sandbox" : "gateway") : configuredTarget}.`,
    }),
  });
  return { standard, completion: Type.Omit(standard, ["yieldMs", "background"]) };
}

export const nodeExecSchema = Type.Object({
  title: execSchema.properties.title,
  command: baseExecSchema.properties.command,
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
    description: "Process action (list|poll|log|write|send-keys|submit|paste|kill|clear|remove)",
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
