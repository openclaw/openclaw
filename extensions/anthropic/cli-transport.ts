import { randomUUID } from "node:crypto";
import { CliBackendWorktreeRefusalError } from "openclaw/plugin-sdk/cli-backend";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { OwnedStdioCleanupError } from "openclaw/plugin-sdk/process-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  createClaudeCliProcessOwner,
  type ClaudeCliProcessContext,
  type ClaudeCliSecretInput,
} from "./cli-process.js";

const MAX_LINE_CHARS = 72 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;
const DISCOVERY_EXIT_GRACE_MS = 8_000;
const KILL_GRACE_MS = 1_000;
const REPLY_USAGE_GRACE_MS = 2_000;

export type ClaudeCliTransport = {
  close(): void;
  finishDiscovery(): Promise<void> | undefined;
  drainReplyUsage(emit: (frame: Record<string, unknown>) => Promise<void>): Promise<unknown>;
  waitForExit(): Promise<void>;
  send(message: Record<string, unknown>): Promise<void>;
  initialize(): Promise<Record<string, unknown>>;
  mcpStatus(): Promise<Record<string, unknown>>;
};

export async function createClaudeCliTransport({
  context: launchContext,
  args,
  secretInput,
  currentContext,
  initialize,
  onMessage,
  onRequest,
  onError,
}: {
  context: ClaudeCliProcessContext;
  args: string[];
  initialize: Record<string, unknown>;
  currentContext: () => ClaudeCliProcessContext | undefined;
  secretInput?: ClaudeCliSecretInput;
  onMessage: (message: Record<string, unknown>) => Promise<void>;
  onRequest: (request: Record<string, unknown>, signal: AbortSignal) => Promise<() => unknown>;
  onError: (error: unknown) => void;
}): Promise<ClaudeCliTransport> {
  const owner = createClaudeCliProcessOwner(currentContext, secretInput);
  let child: Awaited<ReturnType<typeof owner.spawn>>;
  try {
    const env = { ...launchContext.env };
    delete env.NODE_OPTIONS;
    delete env.DEBUG;
    child = await owner.spawn({
      ...launchContext,
      args,
      env,
      signal: launchContext.abortSignal,
    });
  } catch (error) {
    owner[Symbol.dispose]();
    throw error;
  }
  const requests = new Map<string, AbortController>();
  let startupRequest:
    | {
        id: string;
        subtype: string;
        reply: ReturnType<typeof createDeferred<Record<string, unknown>>>;
      }
    | undefined;
  let closed = false;
  let afterReply: ((message: Record<string, unknown>) => Promise<void>) | undefined;
  let shutdownStarted = false;
  let forcedExit = false;
  let hasExited = false;
  let exitError: Error | undefined;
  let cleanupFailure: OwnedStdioCleanupError | undefined;
  let extinction: Promise<unknown> | undefined;
  const waitForExtinction = () => (extinction ??= child.waitForExtinction?.());
  let inputFailure: Promise<unknown> | undefined;
  let terminateTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const { promise: exited, resolve: resolveExit } = createDeferred<void>();

  const terminate = () => {
    forcedExit = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(
      () => {
        child.kill("SIGKILL");
      },
      resolveTimeoutMs("plugin.anthropic.cli-process-terminate", KILL_GRACE_MS),
    );
    killTimer.unref();
  };

  const abortRequests = () => {
    for (const controller of requests.values()) {
      controller.abort();
    }
    requests.clear();
  };
  const beginShutdown = () => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    abortRequests();
    if (process.platform === "win32" && !hasExited) {
      forcedExit = true;
      child.kill("SIGKILL");
      void waitForExtinction()?.then(
        () => child.stdin?.end(),
        () => {},
      );
    } else {
      child.stdin?.end();
    }
    if (process.platform !== "win32" && !hasExited) {
      terminateTimer = setTimeout(
        terminate,
        resolveTimeoutMs("plugin.anthropic.cli-process-close", CLOSE_GRACE_MS),
      );
      terminateTimer.unref();
    }
  };
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    startupRequest?.reply.reject(new Error("Claude CLI closed before initialization completed."));
    abortRequests();
    owner[Symbol.dispose]();
    beginShutdown();
  };
  const processExitError = () =>
    exitError ??
    new Error("Claude CLI live session exited unexpectedly without a terminal result.");
  const settleInputError = (error: unknown): Promise<unknown> | undefined => {
    if (process.platform === "win32" || !isRecord(error) || error.code !== "EPIPE") {
      return undefined;
    }
    const context = currentContext();
    inputFailure ??= Promise.resolve()
      .then(async () => {
        beginShutdown();
        await Promise.race([exited, waitForExtinction() ?? child.wait()]);
        const failure = context?.abortSignal?.aborted
          ? context.abortSignal.reason
          : forcedExit
            ? error
            : processExitError();
        return owner.withDiagnostics(failure);
      })
      .catch((failure: unknown) => failure)
      .then((failure) => (context?.abortSignal?.aborted ? context.abortSignal.reason : failure));
    return inputFailure;
  };
  const fail = async (error: unknown) => {
    if (closed) {
      return;
    }
    const diagnostic = await (inputFailure ?? owner.withDiagnostics(error));
    if (!closed) {
      startupRequest?.reply.reject(diagnostic);
      onError(diagnostic);
      close();
    }
  };
  const didExit = () => {
    if (hasExited) {
      return;
    }
    hasExited = true;
    clearTimeout(terminateTimer);
    clearTimeout(killTimer);
    if (process.platform !== "win32" || !closed) {
      child.kill("SIGKILL");
    }
    resolveExit();
  };
  child.onExit((code, signal) => {
    if (code !== 0) {
      exitError = new Error(
        signal
          ? `Claude Code process exited with signal ${signal}`
          : `Claude Code process exited with code ${code}`,
      );
    }
    didExit();
  });

  const send = (message: Record<string, unknown>): Promise<void> => {
    if (inputFailure) {
      return inputFailure.then((error) => {
        throw error;
      });
    }
    if (closed || shutdownStarted || afterReply) {
      return Promise.reject(new Error("Claude CLI control channel is closed."));
    }
    return new Promise((resolve, reject) => {
      child.stdin!.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          const settling = settleInputError(error);
          if (settling) {
            void settling.then(reject, reject);
          } else {
            reject(error);
          }
        } else {
          resolve();
        }
      });
    });
  };
  const requestStartup = async (subtype: "initialize" | "mcp_status") => {
    const id = randomUUID();
    const reply = createDeferred<Record<string, unknown>>();
    void reply.promise.catch(() => {});
    startupRequest = { id, subtype, reply };
    try {
      await send({
        type: "control_request",
        request_id: id,
        request: subtype === "initialize" ? { subtype, ...initialize } : { subtype },
      });
      return await reply.promise;
    } finally {
      startupRequest = undefined;
    }
  };
  const dispatch = async (id: string, request: Record<string, unknown>) => {
    if (requests.has(id)) {
      return;
    }
    const controller = new AbortController();
    requests.set(id, controller);
    try {
      let response: Record<string, unknown>;
      try {
        const reply = await onRequest(request, controller.signal);
        response = {
          subtype: "success",
          request_id: id,
          response: reply(),
        };
      } catch (error) {
        response = {
          subtype: "error",
          request_id: id,
          error:
            request.subtype === "hook_callback" &&
            (request.callback_id === "WorktreeCreate" || request.callback_id === "WorktreeRemove")
              ? controller.signal.aborted
                ? new CliBackendWorktreeRefusalError("inactive-run").message
                : error instanceof CliBackendWorktreeRefusalError
                  ? error.message
                  : "OpenClaw could not complete this native worktree request. Use OpenClaw’s managed worktree action to inspect the retained worktree."
              : "OpenClaw could not handle this Claude control request.",
        };
      }
      if (!closed && !afterReply) {
        await send({ type: "control_response", response });
      }
    } finally {
      if (requests.get(id) === controller) {
        requests.delete(id);
      }
    }
  };
  const acceptLine = async (line: string) => {
    if (closed || inputFailure || !line.trim()) {
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) {
      return;
    }
    if (afterReply) {
      await afterReply(message);
      return;
    }
    if (message.type === "control_response") {
      const response = message.response;
      if (startupRequest && isRecord(response) && response.request_id === startupRequest.id) {
        if (response.subtype === "success") {
          startupRequest.reply.resolve(isRecord(response.response) ? response.response : {});
        } else if (startupRequest.subtype === "mcp_status") {
          startupRequest.reply.resolve({});
        } else {
          throw new Error("Claude CLI initialization failed.");
        }
      }
    } else if (message.type === "control_request") {
      if (typeof message.request_id !== "string" || !isRecord(message.request)) {
        throw new Error("Claude CLI sent a malformed control request.");
      }
      void dispatch(message.request_id, message.request).catch(fail);
    } else if (message.type === "control_cancel_request") {
      if (typeof message.request_id === "string") {
        requests.get(message.request_id)?.abort();
      }
    } else if (message.type !== "keep_alive") {
      await onMessage(message);
    }
  };
  const read = async () => {
    let pending = "";
    await child.consumeStdout(async (text) => {
      for (let offset = 0; offset < text.length;) {
        const newline = text.indexOf("\n", offset);
        const end = newline < 0 ? text.length : newline;
        if (pending.length + end - offset > MAX_LINE_CHARS) {
          throw new Error(`Claude CLI JSONL line exceeded ${MAX_LINE_CHARS} characters.`);
        }
        pending += text.slice(offset, end);
        offset = end + 1;
        if (newline >= 0) {
          const line = pending;
          pending = "";
          await acceptLine(line);
        }
      }
    });
    if (pending) {
      await acceptLine(pending);
    }
    await exited;
    if (!closed && !afterReply) {
      throw inputFailure ? await inputFailure : processExitError();
    }
  };
  const reading = read();
  child.onError((error, source) => {
    if (source === "process") {
      exitError = error;
    }
    const settling = source === "stdin" ? settleInputError(error) : undefined;
    void (settling ? settling.then(fail) : fail(error));
  });
  void reading.catch(fail);
  return {
    close,
    finishDiscovery() {
      if (child.jobKillOnClose && !closed && !hasExited) {
        child.stdin?.end();
        return raceWithTimeout(exited, DISCOVERY_EXIT_GRACE_MS, () => undefined);
      }
      return undefined;
    },
    async drainReplyUsage(emit) {
      const result = createDeferred<unknown>();
      afterReply = async (frame) => {
        if (frame.parent_tool_use_id != null) {
          return;
        }
        if (frame.type === "result") {
          if (!isRecord(frame.origin) || frame.origin.kind !== "task-notification") {
            result.resolve(frame.usage);
          }
          return;
        }
        const event =
          frame.type === "stream_event" && isRecord(frame.event) ? frame.event : undefined;
        const message =
          frame.type === "assistant"
            ? frame.message
            : event?.type === "message_start"
              ? event.message
              : undefined;
        if (isRecord(message)) {
          const header = {
            id: message.id,
            model: message.model,
            usage: message.usage,
            ...(message.stop_reason === null ? { stop_reason: null } : {}),
          };
          await emit(
            event
              ? { type: "stream_event", event: { type: "message_start", message: header } }
              : { type: "assistant", message: header },
          );
        } else if (event?.type === "message_delta" && isRecord(event.usage)) {
          await emit({
            type: "stream_event",
            event: { type: "message_delta", usage: event.usage },
          });
        }
      };
      abortRequests();
      if (process.platform !== "win32") {
        child.stdin?.end();
      }
      try {
        return await raceWithTimeout(
          Promise.race([result.promise, reading]),
          resolveTimeoutMs("plugin.anthropic.cli-reply-usage", REPLY_USAGE_GRACE_MS),
          () => undefined,
          { signal: currentContext()?.abortSignal },
        );
      } finally {
        close();
      }
    },
    waitForExit: async () => {
      if (cleanupFailure) {
        if (
          "confirmExtinction" in child &&
          typeof child.confirmExtinction === "function" &&
          child.confirmExtinction() === true
        ) {
          child.dispose();
          return;
        }
        throw cleanupFailure;
      }
      const extinct = Promise.all([child.wait().catch(() => undefined), waitForExtinction()]).then(
        () => undefined,
        (cause: unknown) => {
          cleanupFailure = new OwnedStdioCleanupError(
            "Claude CLI process cleanup could not be confirmed; retry the message. If it fails again, restart the Gateway.",
            { cause },
          );
          throw cleanupFailure;
        },
      );
      await Promise.race([exited, extinct]);
      await extinct;
      child.dispose();
    },
    send,
    initialize: () => requestStartup("initialize"),
    mcpStatus: () => requestStartup("mcp_status"),
  };
}
