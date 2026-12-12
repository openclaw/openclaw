import { randomUUID } from "node:crypto";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import {
  createClaudeCliProcessOwner,
  type ClaudeCliProcessContext,
  type ClaudeCliSecretInput,
} from "./cli-process.js";

// Match the host's per-record JSONL budget, including large image/tool records.
const MAX_LINE_CHARS = 8 * 1024 * 1024;
// Leave room for process exit and Windows taskkill completion inside the host's 5s close budget.
const CLOSE_GRACE_MS = 500;
const KILL_GRACE_MS = 1_000;
const REPLY_USAGE_GRACE_MS = 2_000;

export type ClaudeCliTransport = {
  close(): void;
  drainReplyUsage(emit: (frame: Record<string, unknown>) => Promise<void>): Promise<unknown>;
  waitForExit(): Promise<void>;
  send(message: Record<string, unknown>): Promise<void>;
  initialize(): Promise<Record<string, unknown>>;
  request(subtype: string): Promise<Record<string, unknown>>;
};

/** One Claude Code subprocess and its bidirectional stream-json control channel. */
export async function createClaudeCliTransport(params: {
  context: ClaudeCliProcessContext;
  args: string[];
  initialize: Record<string, unknown>;
  currentContext: () => ClaudeCliProcessContext | undefined;
  secretInput?: ClaudeCliSecretInput;
  onMessage: (message: Record<string, unknown>) => Promise<void>;
  onRequest: (request: Record<string, unknown>, signal: AbortSignal) => Promise<() => unknown>;
  onError: (error: unknown) => void;
}): Promise<ClaudeCliTransport> {
  const owner = createClaudeCliProcessOwner(params.currentContext, params.secretInput);
  let child: Awaited<ReturnType<typeof owner.spawn>>;
  try {
    const env = { ...params.context.env };
    delete env.NODE_OPTIONS;
    delete env.DEBUG;
    child = await owner.spawn({
      ...params.context,
      args: params.args,
      env,
      signal: params.context.abortSignal,
    });
  } catch (error) {
    owner[Symbol.dispose]();
    throw error;
  }
  const requests = new Map<string, AbortController>();
  const pendingResponses = new Map<
    string,
    ReturnType<typeof createDeferred<Record<string, unknown>>>
  >();
  let closedError: unknown;
  let initializeId: string | undefined;
  const rejectPendingResponses = (error: unknown) => {
    closedError ??= error;
    for (const pending of pendingResponses.values()) {
      pending.reject(error);
    }
    pendingResponses.clear();
  };
  let closed = false;
  let afterReply: ((message: Record<string, unknown>) => Promise<void>) | undefined;
  let shutdownStarted = false;
  let forcedExit = false;
  let hasExited = false;
  let exitError: Error | undefined;
  let inputFailure: Promise<unknown> | undefined;
  let terminateTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const { promise: exited, resolve: resolveExit } = createDeferred<void>();

  const terminate = () => {
    forcedExit = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, KILL_GRACE_MS);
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
      // /T without /F can fail, and EOF would then erase the root before escalation.
      // Force the owned tree while its root exists and await taskkill's completion.
      forcedExit = true;
      child.kill("SIGKILL");
      void child.waitForExtinction?.().then(
        () => child.stdin?.end(),
        () => {},
      );
    } else {
      // On POSIX the private process group survives root exit. Let native flush on EOF first.
      child.stdin?.end();
    }
    if (process.platform !== "win32" && !hasExited) {
      terminateTimer = setTimeout(terminate, CLOSE_GRACE_MS);
      terminateTimer.unref();
    }
  };
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    rejectPendingResponses(new Error("Claude CLI closed before answering a control request."));
    abortRequests();
    owner[Symbol.dispose]();
    beginShutdown();
  };
  const processExitError = () =>
    exitError ??
    new Error("Claude CLI live session exited unexpectedly without a terminal result.");
  const settleInputError = (error: unknown): Promise<unknown> | undefined => {
    // Windows must terminate the tree immediately while its root is still present.
    if (process.platform === "win32" || !isRecord(error) || error.code !== "EPIPE") {
      return undefined;
    }
    const context = params.currentContext();
    // Pipe failure can precede the exit event. Share settlement across both stdin
    // notifications, retaining diagnostics until the existing shutdown owner joins.
    inputFailure ??= Promise.resolve()
      .then(async () => {
        beginShutdown();
        // Owner loss rejects cleanup without emitting an exit event.
        await Promise.race([exited, child.waitForExtinction?.() ?? child.wait()]);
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
      rejectPendingResponses(diagnostic);
      params.onError(diagnostic);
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
    // Descendants can hold pipes and process-owned resources after the root exits.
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
  const sendControlRequest = async (
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (closed) {
      throw closedError;
    }
    const id = randomUUID();
    if (request.subtype === "initialize") {
      initializeId = id;
    }
    const pending = createDeferred<Record<string, unknown>>();
    void pending.promise.catch(() => {});
    pendingResponses.set(id, pending);
    try {
      await send({ type: "control_request", request_id: id, request });
    } catch (error) {
      pendingResponses.delete(id);
      throw error;
    }
    return await pending.promise;
  };
  const dispatch = async (id: string, request: Record<string, unknown>) => {
    // Redelivered in-flight requests must not open a second operator approval.
    if (requests.has(id)) {
      return;
    }
    const controller = new AbortController();
    requests.set(id, controller);
    try {
      let response: () => Record<string, unknown>;
      try {
        const reply = await params.onRequest(request, controller.signal);
        response = () => ({
          subtype: "success",
          request_id: id,
          response: reply(),
        });
      } catch {
        response = () => ({
          subtype: "error",
          request_id: id,
          error: "OpenClaw could not handle this Claude control request.",
        });
      }
      if (!closed && !afterReply) {
        await send({ type: "control_response", response: response() });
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
      // CLI launchers can emit plain diagnostics. Never echo native stdout in errors.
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
      const requestId =
        isRecord(response) && typeof response.request_id === "string"
          ? response.request_id
          : undefined;
      const pending = requestId ? pendingResponses.get(requestId) : undefined;
      if (requestId && pending && isRecord(response)) {
        if (response.subtype !== "success" && requestId === initializeId) {
          throw new Error("Claude CLI initialization failed.");
        }
        pendingResponses.delete(requestId);
        if (response.subtype === "success") {
          pending.resolve(isRecord(response.response) ? response.response : {});
        } else {
          pending.reject(new Error("Claude CLI refused a control request."));
        }
      }
    } else if (message.type === "control_request") {
      if (typeof message.request_id !== "string" || !isRecord(message.request)) {
        throw new Error("Claude CLI sent a malformed control request.");
      }
      // Permission callbacks can await the operator; keep reading cancellation and output.
      void dispatch(message.request_id, message.request).catch(fail);
    } else if (message.type === "control_cancel_request") {
      if (typeof message.request_id === "string") {
        requests.get(message.request_id)?.abort();
      }
    } else if (message.type !== "keep_alive") {
      await params.onMessage(message);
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
          const header = { id: message.id, model: message.model, usage: message.usage };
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
      // EOF flushes the active query without submitting more input. On Windows retain
      // the root for tree termination in close(), even when native has no result.
      if (process.platform !== "win32") {
        child.stdin?.end();
      }
      try {
        return await raceWithTimeout(
          Promise.race([result.promise, reading]),
          REPLY_USAGE_GRACE_MS,
          () => undefined,
          { signal: params.currentContext()?.abortSignal },
        );
      } finally {
        close();
      }
    },
    waitForExit: async () => {
      const extinct = Promise.all([
        child.wait().catch(() => undefined),
        child.waitForExtinction?.(),
      ]).then(
        () => undefined,
        (cause: unknown) => {
          throw new Error(
            "Claude CLI process cleanup could not be confirmed; retry the message. If it fails again, restart the Gateway.",
            { cause },
          );
        },
      );
      // A lost process owner reports an error and never an exit event, so `exited` alone would
      // wait forever. Its extinction outcome still settles; a rejection means closure is unconfirmed.
      await Promise.race([exited, extinct]);
      await extinct;
      child.dispose();
    },
    send,
    initialize: () => sendControlRequest({ subtype: "initialize", ...params.initialize }),
    request: (subtype) => sendControlRequest({ subtype }),
  };
}
