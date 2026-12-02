import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { decodeAgyCatalog } from "./catalog.js";

const directory = "/run/openclaw-antigravity";
const path = directory + "/control.sock";
const MAX_REPLY = 1024 * 1024;
const MAX_REQUEST = 65_536;

export const agyGenerationPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export type AgyOwner = { agentId: string; generation: string };
export type AgyLoginMethod = "oauth-personal" | "oauth-business" | "terminal-login";
type AgyOperation = AgyOwner &
  (
    | { op: "login"; method: AgyLoginMethod }
    | { op: "catalog" | "release" | "view" }
    | { op: "setup-check"; model: string; mode: "startup" | "inference" }
    | { op: "setup-verify" | "setup-verification-link"; model: string }
    | {
        op: "turn";
        model: string;
        conversationId?: string;
        developerInstructions: string;
        toolNames: readonly string[];
        bridge: { url: string; authorization: string };
      }
  );

/** The installer owns the path; never accept a socket from a request or tool. */
async function connectManagedService(signal: AbortSignal): Promise<Socket> {
  if (process.platform !== "linux" || !process.getuid || process.getuid() === 0) {
    throw new Error("A non-root Linux Gateway is required for managed Antigravity sign-in.");
  }
  const [root, endpoint] = await Promise.all([lstat(directory), lstat(path)]).catch(() => {
    throw new Error(
      "The managed Antigravity service is not installed or running on this Gateway host.",
    );
  });
  if (
    !root.isDirectory() ||
    !endpoint.isSocket() ||
    endpoint.uid === 0 ||
    endpoint.uid === process.getuid() ||
    (root.uid !== 0 && root.uid !== endpoint.uid) ||
    (root.mode & 0o022) !== 0 ||
    (endpoint.mode & 0o777) !== 0o660
  ) {
    throw new Error(
      "The managed Antigravity socket is not owned and protected by its dedicated service.",
    );
  }
  signal.throwIfAborted();
  const socket = createConnection({ path, signal });
  // A later reader reports the sanitized failure; never log a raw socket error.
  socket.on("error", () => {});
  try {
    await once(socket, "connect", { signal });
    return socket;
  } catch {
    socket.destroy();
    signal.throwIfAborted();
    throw new Error("Could not connect to the managed Antigravity service.");
  }
}

/** Read one bounded record without consuming bytes belonging to a subsequent raw stream. */
async function readReply(socket: Socket, signal: AbortSignal) {
  let length = 0;
  const buffers: Buffer[] = [];
  while (true) {
    signal.throwIfAborted();
    const part: Buffer | null = socket.read();
    if (!part) {
      if (socket.destroyed || socket.readableEnded) {
        throw new Error("The managed Antigravity service closed without a reply.");
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          socket.off("readable", wake);
          socket.off("close", wake);
          resolve();
        };
        socket.once("readable", wake);
        socket.once("close", wake);
      });
      continue;
    }
    const end = part.indexOf(10);
    const frame = end < 0 ? part : part.subarray(0, end);
    length += frame.length;
    if (length > MAX_REPLY) {
      throw new Error("The managed Antigravity service reply exceeded its limit.");
    }
    buffers.push(frame);
    if (end < 0) {
      continue;
    }
    if (end + 1 < part.length) {
      socket.unshift(part.subarray(end + 1));
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(buffers, length).toString("utf8"));
    } catch {
      throw new Error("The managed Antigravity service returned an invalid reply.");
    }
    if (!isRecord(value) || value.ok !== true) {
      throw new Error("The managed Antigravity service refused the requested operation.");
    }
    return value;
  }
}

export function readAgyServiceCatalog(reply: Readonly<Record<string, unknown>>) {
  return decodeAgyCatalog(
    JSON.stringify({ command: { name: "models", data: { models: reply.models } } }),
  );
}

export async function openAgyService(operation: AgyOperation, signal: AbortSignal) {
  const request = JSON.stringify({ version: 1, ...operation }) + "\n";
  if (
    !agyGenerationPattern.test(operation.generation) ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(operation.agentId) ||
    Buffer.byteLength(request) > MAX_REQUEST
  ) {
    throw new Error("Invalid managed Antigravity service request.");
  }
  const socket = await connectManagedService(signal);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.write(request, (error) =>
        error
          ? reject(new Error("Could not send the operation to the Antigravity service."))
          : resolve(),
      );
    });
    const first = await readReply(socket, signal);
    return { socket, first, read: () => readReply(socket, signal), close: () => socket.destroy() };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
