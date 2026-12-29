import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, expect, it, vi } from "vitest";
import * as cliProcess from "./cli-process.js";
import { createClaudeCliTransport } from "./cli-transport.js";

type ClaudeChild = Awaited<
  ReturnType<ReturnType<typeof cliProcess.createClaudeCliProcessOwner>["spawn"]>
>;

afterEach(() => vi.restoreAllMocks());

it("waits for Windows tree extinction before ending stdin", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const extinction = createDeferred<void>();
  const output = createDeferred<void>();
  const exit = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  let onExit: Parameters<ClaudeChild["onExit"]>[0] | undefined;
  const calls: string[] = [];
  const child: ClaudeChild = {
    supportsRawOutput: true,
    stdin: {
      write: (_data, callback) => callback?.(),
      end: () => {
        calls.push("EOF");
      },
    },
    onStdout: () => {},
    onStderr: () => {},
    onError: () => {},
    onExit: (listener) => {
      onExit = listener;
    },
    consumeStdout: () => output.promise,
    wait: () => exit.promise,
    waitForExtinction: () => extinction.promise,
    kill: (signal) => {
      calls.push(signal ?? "SIGTERM");
    },
    dispose: () => {},
  };
  vi.spyOn(cliProcess, "createClaudeCliProcessOwner").mockReturnValue({
    spawn: async () => child,
    withDiagnostics: async (error: unknown) => error,
    [Symbol.dispose]: () => {},
  });
  const context = { command: "claude", args: [], cwd: ".", env: {} };
  const transport = await createClaudeCliTransport({
    context,
    args: [],
    initialize: {},
    currentContext: () => context,
    onMessage: async () => {},
    onRequest: async () => () => ({}),
    onError: () => {},
  });
  try {
    transport.close();
    const skipped = vi.fn();
    await expect(transport.send({ type: "user" }, skipped)).rejects.toThrow("closed");
    expect(skipped).toHaveBeenCalledOnce();
    expect(calls).toEqual(["SIGKILL"]);
    extinction.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["SIGKILL", "EOF"]);
  } finally {
    extinction.resolve();
    onExit?.(null, "SIGKILL");
    exit.resolve({ code: null, signal: "SIGKILL" });
    output.resolve();
    await transport.waitForExit();
  }
});

it.each([false, true])("settles owner loss without exit (EPIPE: %s)", async (epipe) => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const pipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  let onChildError: Parameters<ClaudeChild["onError"]>[0] | undefined;
  const lost = new Error("service child cleanup identity lost: anchor channel closed");
  const child: ClaudeChild = {
    supportsRawOutput: true,
    stdin: {
      write: (_data, callback) => callback?.(epipe ? pipe : undefined),
      end: () => {},
    },
    onStdout: () => {},
    onStderr: () => {},
    onError: (listener) => {
      onChildError = listener;
    },
    onExit: () => {},
    consumeStdout: () => new Promise<void>(() => {}),
    wait: () => Promise.reject(lost),
    waitForExtinction: () => Promise.reject(lost),
    kill: () => {},
    dispose: () => {},
  };
  vi.spyOn(cliProcess, "createClaudeCliProcessOwner").mockReturnValue({
    spawn: async () => child,
    withDiagnostics: async (error: unknown) => error,
    [Symbol.dispose]: () => {},
  });
  const onError = vi.fn();
  const context = { command: "claude", args: [], cwd: ".", env: {} };
  const transport = await createClaudeCliTransport({
    context,
    args: [],
    initialize: {},
    currentContext: () => context,
    onMessage: async () => {},
    onRequest: async () => () => ({}),
    onError,
  });
  if (epipe) {
    const initialization = transport.initialize();
    const rejected = expect(initialization).rejects.toBe(lost);
    onChildError?.(lost, "process");
    await rejected;
    expect(onError).toHaveBeenCalledExactlyOnceWith(lost);
  }
  transport.close();
  await expect(transport.waitForExit()).rejects.toMatchObject({
    message: expect.stringContaining("retry the message"),
    cause: lost,
  });
});
