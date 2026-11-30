import {
  closeOwnedStdioProcess,
  createBoundedLineFramer,
  createOwnedStdioProcess,
  OwnedStdioCleanupError,
  type OwnedStdioProcess,
} from "openclaw/plugin-sdk/process-runtime";
import { z } from "zod";

const STATUS_TIMEOUT_MS = 30_000;
const GENERATE_TIMEOUT_MS = 600_000;
// The helper's own deadline fires first so it can report timeout before OpenClaw kills it.
const HELPER_DEADLINE_MARGIN_MS = 2_000;
const IDLE_CLOSE_MS = 5 * 60_000;
// The helper drains for 5 s after stdin EOF.
const CLOSE_GRACE_MS = 6_000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2_048;
const CONFIG_HINT = "plugins.entries.windows-ai.config";

const helloSchema = z.object({
  v: z.literal(1),
  type: z.literal("hello"),
  protocol: z.literal(1),
  helper: z.literal("openclaw-windows-ai-helper"),
  bootId: z.string(),
  sdk: z.object({ package: z.string(), version: z.string() }),
  generationEnabled: z.boolean(),
  limits: z.object({
    defaultDeadlineMs: z.number().int().positive(),
    maxDeadlineMs: z.number().int().positive(),
    maxRequestChars: z.number().int().positive(),
    maxPromptUtf8Bytes: z.number().int().positive(),
  }),
});
type Hello = z.infer<typeof helloSchema>;

const resultSchema = z.object({
  v: z.literal(1),
  type: z.literal("result"),
  id: z.string().nullable(),
  op: z.string().optional(),
  outcome: z.string(),
  hresult: z.string().optional(),
  detail: z.string().optional(),
  text: z.string().optional(),
});
type HelperResult = z.infer<typeof resultSchema>;

const presenceSchema = z.object({
  state: z.enum(["present", "missing", "unknown"]),
  hresult: z.string().optional(),
  detail: z.string().optional(),
});
const statusSchema = resultSchema.extend({
  architecture: z.object({ process: z.string(), supported: z.boolean() }),
  framework: z.object({ windowsAppRuntime: presenceSchema, aionInstructPreview: presenceSchema }),
  generation: z.object({ enabled: z.boolean(), gate: z.string() }),
  model: z.string(),
  busy: z.boolean(),
  npuReadiness: z.string(),
});
export type WindowsAiStatus = Omit<z.infer<typeof statusSchema>, "v" | "type" | "id" | "op">;

// Outcomes after which native work may be unsettled or the process unusable.
const RETIRE_OUTCOMES = new Set([
  "timeout",
  "busy",
  "model_load_failed",
  "restart_required",
  "shutting_down",
  "unsupported_version",
  "unknown_op",
]);
const OUTCOME_HINTS: Record<string, string> = {
  generation_disabled: `generation is disabled. Set ${CONFIG_HINT}.allowExecutionProviderAcquisition to true to allow the first model load to download an NPU execution provider`,
  unsupported_architecture: "this device architecture is not supported by Aion Instruct",
  framework_missing: "the Aion Instruct framework or Windows App Runtime is not installed",
  blocked_by_policy: "Windows policy blocks Aion Instruct on this device",
  prompt_blocked: "the Windows content filter blocked the prompt",
  response_blocked: "the Windows content filter blocked the response",
  context_exceeded: "the prompt exceeds the model context window",
  timeout:
    "the helper deadline elapsed; the outcome is unknown, so OpenClaw stopped the helper process",
  unsupported_version: "the helper does not accept protocol v1 requests; rebuild it",
  unknown_op: "the helper does not support this operation; rebuild it",
};

export class WindowsAiHelperError extends Error {
  constructor(
    message: string,
    readonly outcome?: string,
  ) {
    super(message);
    this.name = "WindowsAiHelperError";
  }
}

export type WindowsAiGenerateRequest = {
  prompt: string;
  /** Omit for the SDK default system prompt; "" for none. */
  system?: string;
  temperature?: number;
};

export type WindowsAiHelper = {
  status(options?: { signal?: AbortSignal }): Promise<WindowsAiStatus>;
  generate(request: WindowsAiGenerateRequest, options?: { signal?: AbortSignal }): Promise<string>;
  stop(): Promise<void>;
};

type Pending = {
  id: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};

type Live = {
  process: OwnedStdioProcess;
  hello?: Hello;
  helloWaiter?: Pending;
  pending?: Pending;
  failure?: Error;
  stderrTail: string;
  closing?: Promise<void>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function helperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "ProgramData",
    "ProgramFiles",
    "PATH",
    "PROCESSOR_ARCHITECTURE",
    "DOTNET_ROOT",
    "OPENCLAW_WINDOWS_AI_HELPER_DEFAULT_DEADLINE_MS",
    "OPENCLAW_WINDOWS_AI_HELPER_MAX_DEADLINE_MS",
    "OPENCLAW_WINDOWS_AI_HELPER_MAX_REQUEST_CHARS",
    "OPENCLAW_WINDOWS_AI_HELPER_SHUTDOWN_DRAIN_MS",
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function exitMessage(code: number | null, signal: unknown): string {
  switch (code) {
    case 2:
      return "closed its output (exit 2)";
    case 64:
      return "rejected its launch arguments (exit 64); rebuild a helper matching this plugin";
    case 71:
      return "could not isolate its stdio before startup (exit 71)";
    default:
      return code === null ? `was stopped by signal ${String(signal)}` : `exited with code ${code}`;
  }
}

/**
 * One warm helper process, one request at a time. OpenClaw stops unsettled work by
 * terminating the process it owns; a helper timeout or cancellation is not proof of stop.
 */
export function createWindowsAiHelper(params: {
  /** The helper executable followed by its arguments. */
  argv: string[];
  generationAllowed: boolean;
}): WindowsAiHelper {
  const stopController = new AbortController();
  let chain: Promise<unknown> = Promise.resolve();
  let live: Live | undefined;
  let poisoned: Error | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const retire = (helper: Live, force: boolean): Promise<void> => {
    if (live === helper) {
      live = undefined;
      clearIdle();
    }
    helper.closing ??= closeOwnedStdioProcess(helper.process, {
      force,
      graceMs: CLOSE_GRACE_MS,
    }).then(
      () => undefined,
      (error: unknown) => {
        poisoned = new WindowsAiHelperError(
          `OpenClaw could not confirm the Windows AI helper stopped (${errorMessage(error)}); restart the Gateway before using Windows AI again.`,
        );
        throw poisoned;
      },
    );
    return helper.closing;
  };

  const fail = (helper: Live, error: Error) => {
    if (helper.failure) {
      return;
    }
    helper.failure = error;
    const waiter = helper.pending ?? helper.helloWaiter;
    helper.pending = undefined;
    helper.helloWaiter = undefined;
    if (waiter) {
      waiter.reject(error);
    } else {
      // Nothing is waiting; reclaim the process behind any queued work.
      void exclusive(() => retire(helper, true)).catch(() => undefined);
    }
  };

  const handleLine = (helper: Live, line: string) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new WindowsAiHelperError("Windows AI helper wrote a line that is not JSON.");
    }
    if (!helper.hello) {
      const hello = helloSchema.safeParse(value);
      if (!hello.success) {
        throw new WindowsAiHelperError(
          "Windows AI helper did not start with a protocol v1 hello; rebuild it from openclaw-windows-node.",
        );
      }
      if (hello.data.generationEnabled !== params.generationAllowed) {
        throw new WindowsAiHelperError(
          `Windows AI helper reports generationEnabled ${hello.data.generationEnabled}, but OpenClaw launched it ${params.generationAllowed ? "with" : "without"} --allow-execution-provider-acquisition.`,
        );
      }
      helper.hello = hello.data;
      const waiter = helper.helloWaiter;
      helper.helloWaiter = undefined;
      waiter?.resolve(hello.data);
      return;
    }
    const result = resultSchema.safeParse(value);
    const pending = helper.pending;
    if (!result.success || !pending || result.data.id !== pending.id) {
      throw new WindowsAiHelperError("Windows AI helper wrote an unexpected protocol line.");
    }
    helper.pending = undefined;
    pending.resolve(value);
  };

  const spawn = async (): Promise<Live> => {
    let child: OwnedStdioProcess;
    try {
      child = await createOwnedStdioProcess({
        argv: params.argv,
        env: helperEnv(),
        exactEnv: true,
        terminateOnHostLoss: true,
      });
    } catch (error) {
      if (error instanceof OwnedStdioCleanupError) {
        poisoned = error;
        throw error;
      }
      throw new WindowsAiHelperError(
        `Could not start the Windows AI helper at ${params.argv[0]} (${errorMessage(error)}). Check ${CONFIG_HINT}.helperPath.`,
      );
    }
    const helper: Live = { process: child, stderrTail: "" };
    const framer = createBoundedLineFramer(
      MAX_LINE_BYTES,
      "Windows AI helper wrote a protocol line larger than 16 MiB.",
    );
    const receive = (chunk: Buffer) => {
      try {
        for (const line of framer.push(chunk)) {
          if (helper.failure) {
            return;
          }
          handleLine(helper, line.toString("utf8"));
        }
      } catch (error) {
        fail(helper, error instanceof Error ? error : new Error(String(error)));
      }
    };
    child.onStdout((text) => {
      if (!child.supportsRawOutput) {
        receive(Buffer.from(text));
      }
    }, receive);
    child.onStderr((text) => {
      helper.stderrTail = (helper.stderrTail + text).slice(-STDERR_TAIL_CHARS);
    });
    child.onError((error, source) =>
      fail(
        helper,
        new WindowsAiHelperError(`Windows AI helper ${source} failed: ${error.message}`),
      ),
    );
    child.onExit((code, signal) => {
      const stderr = helper.stderrTail.trim();
      fail(
        helper,
        new WindowsAiHelperError(
          `Windows AI helper ${exitMessage(code, signal)}${stderr ? `: ${stderr}` : "."}`,
        ),
      );
    });
    return helper;
  };

  /** Resolves a waiter, or rejects on helper failure or deadline; retires the process on either. */
  const awaitHelper = async <T>(
    helper: Live,
    slot: "helloWaiter" | "pending",
    id: string,
    deadline: AbortSignal,
    send?: () => void,
  ): Promise<T> => {
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        onAbort = () => {
          const reason: unknown = deadline.reason;
          reject(reason instanceof Error ? reason : new Error(String(reason)));
        };
        if (deadline.aborted) {
          // The deadline can pass while the process is still starting.
          onAbort();
          return;
        }
        if (helper.failure) {
          reject(helper.failure);
          return;
        }
        if (slot === "helloWaiter" && helper.hello) {
          resolve(helper.hello as T);
          return;
        }
        helper[slot] = { id, resolve: resolve as (value: unknown) => void, reject };
        deadline.addEventListener("abort", onAbort, { once: true });
        send?.();
      });
    } catch (error) {
      helper[slot] = undefined;
      await retire(helper, true);
      throw error;
    } finally {
      if (onAbort) {
        deadline.removeEventListener("abort", onAbort);
      }
    }
  };

  const ensure = async (deadline: AbortSignal): Promise<Live & { hello: Hello }> => {
    if (poisoned) {
      throw poisoned;
    }
    if (!live || live.failure) {
      live = await spawn();
    }
    const helper = live;
    await awaitHelper<Hello>(helper, "helloWaiter", "hello", deadline);
    return helper as Live & { hello: Hello };
  };

  const scheduleIdle = (helper: Live) => {
    clearIdle();
    idleTimer = setTimeout(() => {
      void exclusive(async () => {
        if (live === helper) {
          await retire(helper, false);
        }
      }).catch(() => undefined);
    }, IDLE_CLOSE_MS);
    idleTimer.unref?.();
  };

  const send = async (
    helper: Live & { hello: Hello },
    op: "status" | "generate",
    fields: Record<string, unknown>,
    remainingMs: number,
    deadline: AbortSignal,
  ): Promise<HelperResult> => {
    const id = String(++nextId);
    const body: Record<string, unknown> = { v: 1, id, op, ...fields };
    if (op === "generate") {
      body.deadlineMs = Math.max(
        1,
        Math.min(helper.hello.limits.maxDeadlineMs, remainingMs - HELPER_DEADLINE_MARGIN_MS),
      );
    }
    const line = JSON.stringify(body);
    if (line.length > helper.hello.limits.maxRequestChars) {
      throw new WindowsAiHelperError(
        `Windows AI ${op} request is ${line.length} characters; the helper accepts at most ${helper.hello.limits.maxRequestChars}.`,
      );
    }
    const result = await awaitHelper<unknown>(helper, "pending", id, deadline, () => {
      helper.process.stdin?.write(`${line}\n`);
    });
    const parsed = (op === "status" ? statusSchema : resultSchema).safeParse(result);
    if (!parsed.success || parsed.data.op !== op) {
      await retire(helper, true);
      throw new WindowsAiHelperError(`Windows AI helper returned an invalid ${op} result.`);
    }
    const { outcome, hresult, detail } = parsed.data;
    if (RETIRE_OUTCOMES.has(outcome)) {
      await retire(helper, true);
    }
    if (outcome !== "ok") {
      const facts = [hresult, detail].filter(Boolean).join(", ");
      throw new WindowsAiHelperError(
        `Windows AI ${op} failed: ${OUTCOME_HINTS[outcome] ?? outcome}${facts ? ` (${facts})` : ""}.`,
        outcome,
      );
    }
    return parsed.data;
  };

  const request = async (
    op: "status" | "generate",
    fields: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<HelperResult> => {
    const startedAt = Date.now();
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = AbortSignal.any([timeout, stopController.signal, ...(signal ? [signal] : [])]);
    const seconds = Math.round(timeoutMs / 1000);
    const deadlineError = (queued: boolean) =>
      timeout.aborted
        ? new WindowsAiHelperError(
            queued
              ? `Windows AI ${op} waited ${seconds}s behind another Windows AI request and was never sent to the helper.`
              : `Windows AI ${op} did not finish within ${seconds}s; the outcome is unknown, so OpenClaw stopped the helper process.`,
            "timeout",
          )
        : stopController.signal.aborted
          ? new WindowsAiHelperError("Windows AI stopped because OpenClaw is shutting down.")
          : (deadline.reason as Error);
    // An already-cancelled call must not wait behind active work.
    if (deadline.aborted) {
      throw deadlineError(true);
    }
    let entered = false;
    const turn = exclusive(async () => {
      entered = true;
      deadline.throwIfAborted();
      clearIdle();
      const helper = await ensure(deadline);
      try {
        return await send(helper, op, fields, timeoutMs - (Date.now() - startedAt), deadline);
      } finally {
        if (live === helper) {
          scheduleIdle(helper);
        }
      }
    });
    try {
      return await new Promise<HelperResult>((resolve, reject) => {
        // Abort while queued ends the call; once entered, the turn retires the process itself.
        const onQueuedAbort = () => {
          if (!entered) {
            reject(deadlineError(true));
          }
        };
        deadline.addEventListener("abort", onQueuedAbort, { once: true });
        turn.then(resolve, reject).finally(() => {
          deadline.removeEventListener("abort", onQueuedAbort);
        });
      });
    } catch (error) {
      throw deadline.aborted && error === deadline.reason ? deadlineError(false) : error;
    }
  };

  return {
    status: async (options) => {
      const {
        v: _v,
        type: _type,
        id: _id,
        op: _op,
        ...status
      } = (await request("status", {}, STATUS_TIMEOUT_MS, options?.signal)) as z.infer<
        typeof statusSchema
      >;
      return status;
    },
    generate: async (input, options) => {
      const result = await request(
        "generate",
        {
          prompt: input.prompt,
          ...(input.system === undefined ? {} : { system: input.system }),
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        },
        GENERATE_TIMEOUT_MS,
        options?.signal,
      );
      return result.text ?? "";
    },
    stop: async () => {
      stopController.abort();
      clearIdle();
      await exclusive(async () => {
        if (live) {
          await retire(live, false);
        }
      });
    },
  };
}
