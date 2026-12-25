import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  decodeWorkerRequest,
  WorkerGatewayNamespace,
  workerProtocolIdentifier as identifier,
  workerProtocolObject,
} from "./protocol-record.js";

export const NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES = 256 * 1024;
export const NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES = 64 * 1024;

const REQUEST_MAX_BYTES = 1024 * 1024;
const ARGV_MAX_ITEMS = 128;
const ARG_MAX_BYTES = 128 * 1024;
const ENV_MAX_ENTRIES = 256;
const ENV_VALUE_MAX_BYTES = 32 * 1024;

const AbsolutePath = z.custom<string>(
  (value) =>
    typeof value === "string" &&
    value.length <= 4_096 &&
    !value.includes("\0") &&
    (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)),
  { error: "INVALID_REQUEST: sandbox exec paths must be absolute" },
);

const Request = workerProtocolObject({
  gatewayNamespace: WorkerGatewayNamespace,
  environmentId: identifier("environmentId"),
  sessionId: identifier("sessionId"),
  sessionKey: identifier("sessionKey", 1_024),
  ownerEpoch: z.custom<number>(
    (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1,
    { error: "INVALID_REQUEST: ownerEpoch must be a positive safe integer" },
  ),
  workspaceDir: AbsolutePath,
  cwd: AbsolutePath,
  argv: z
    .custom<string[]>(
      (value) =>
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= ARGV_MAX_ITEMS &&
        value[0] !== "" &&
        value.every(
          (arg) =>
            typeof arg === "string" &&
            !arg.includes("\0") &&
            Buffer.byteLength(arg, "utf8") <= ARG_MAX_BYTES,
        ),
      { error: "INVALID_REQUEST: argv must be a bounded non-empty string array" },
    )
    .transform((argv) => [...argv]),
  env: z.custom<Record<string, string>>(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.entries(value).length <= ENV_MAX_ENTRIES &&
      Object.entries(value).every(
        ([key, entry]) =>
          /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) &&
          typeof entry === "string" &&
          !entry.includes("\0") &&
          Buffer.byteLength(entry, "utf8") <= ENV_VALUE_MAX_BYTES,
      ),
    { error: "INVALID_REQUEST: env must be a bounded record of portable variables" },
  ),
  stdin: z.enum(["pipe-open", "pipe-closed"]),
  pty: z.boolean(),
});
export type NodeWorkerSandboxExecRequest = z.infer<typeof Request>;

export function parseNodeWorkerSandboxExecRequest(
  raw: string | null | undefined,
): NodeWorkerSandboxExecRequest {
  const parsed = Request.safeParse(decodeWorkerRequest(raw, REQUEST_MAX_BYTES, "sandbox exec"));
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues[0]?.message.startsWith("INVALID_REQUEST:")
        ? parsed.error.issues[0].message
        : "INVALID_REQUEST: invalid sandbox exec request",
    );
  }
  return parsed.data;
}

const Data = z.base64().max(Math.ceil(NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES / 3) * 4);

const InputMessage = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stdin"), data: Data }),
  z.strictObject({ type: z.literal("stdin-end") }),
  z.strictObject({ type: z.literal("signal"), signal: z.enum(["SIGTERM", "SIGKILL"]) }),
]);
export type NodeWorkerSandboxExecInputMessage = z.infer<typeof InputMessage>;

const OutputMessage = z.strictObject({ type: z.enum(["stdout", "stderr"]), data: Data });
export type NodeWorkerSandboxExecOutputMessage = z.infer<typeof OutputMessage>;

const Exit = z.strictObject({
  code: z.number().int().nullable(),
  signal: z
    .custom<NodeJS.Signals>(
      (value) => typeof value === "string" && Object.hasOwn(os.constants.signals, value),
    )
    .nullable(),
});
export type NodeWorkerSandboxExecExit = z.infer<typeof Exit>;

export function encodeNodeWorkerSandboxExecMessage(
  message: NodeWorkerSandboxExecInputMessage | NodeWorkerSandboxExecOutputMessage,
): Uint8Array {
  return Buffer.from(JSON.stringify(message), "utf8");
}

function decodeMessage<T>(schema: z.ZodType<T>, bytes: Uint8Array, label: string): T {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error(`Invalid sandbox exec ${label} message.`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid sandbox exec ${label} message.`);
  }
  return parsed.data;
}

export const decodeNodeWorkerSandboxExecInput = (bytes: Uint8Array) =>
  decodeMessage(InputMessage, bytes, "input");

export const decodeNodeWorkerSandboxExecOutput = (bytes: Uint8Array) =>
  decodeMessage(OutputMessage, bytes, "output");

export function parseNodeWorkerSandboxExecExit(value: unknown): NodeWorkerSandboxExecExit {
  const parsed = Exit.safeParse(value);
  if (!parsed.success) {
    throw new Error("Invalid sandbox exec exit status.");
  }
  return parsed.data;
}
