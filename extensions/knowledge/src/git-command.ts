import { spawnSync } from "node:child_process";
import {
  MessageChannel,
  receiveMessageOnPort,
  type MessagePort,
  type TransferListItem,
} from "node:worker_threads";

export const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const REPLY_GRACE_MS = 30_000;

export type GitCommand = {
  argv: [string, ...string[]];
  cwd: string;
  input?: string;
  env: Record<string, string>;
  timeoutMs: number;
};
export type GitResult = { status: number | null; stdout: string; missing?: true };
export type RunGit = (command: GitCommand) => GitResult;
export type GitChannel = { type: "git"; port: MessagePort; signal: SharedArrayBuffer };
export type GitRequest = { id: number; command: GitCommand };
export type GitReply = { id: number; result?: GitResult };

export const inheritedGitEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
export const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;

export const runGitHere: RunGit = ({ argv: [executable, ...args], cwd, input, env, timeoutMs }) => {
  const result = spawnSync(executable, args, {
    cwd,
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    env: { ...inheritedGitEnv(), ...env },
  });
  if (errorCode(result.error) === "ENOENT") {
    return { status: null, stdout: "", missing: true };
  }
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
};

export function createHostGit(
  announce: (channel: GitChannel, transfer: TransferListItem[]) => void,
): RunGit {
  let connection: { port: MessagePort; signal: Int32Array } | undefined;
  let nextId = 0;
  const connect = () => {
    const { port1, port2 } = new MessageChannel();
    const signal = new SharedArrayBuffer(4);
    announce({ type: "git", port: port2, signal }, [port2]);
    return { port: port1, signal: new Int32Array(signal) };
  };
  return (command) => {
    connection ??= connect();
    const { port, signal } = connection;
    const id = ++nextId;
    const deadline = Date.now() + command.timeoutMs + REPLY_GRACE_MS;
    port.postMessage({ id, command } satisfies GitRequest);
    for (;;) {
      const seen = Atomics.load(signal, 0);
      // SAFETY: serveGit is the only sender on this private channel.
      const reply = receiveMessageOnPort(port)?.message as GitReply | undefined;
      if (reply?.id === id) {
        return reply.result ?? runGitHere(command);
      }
      if (!reply && Atomics.wait(signal, 0, seen, deadline - Date.now()) === "timed-out") {
        return { status: null, stdout: "" };
      }
    }
  };
}
