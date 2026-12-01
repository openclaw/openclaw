import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  attachCallerErrorDiagnostic,
  extractErrorCode,
  toErrorObject as toLintErrorObject,
} from "openclaw/plugin-sdk/error-runtime";
import { isPathInside } from "openclaw/plugin-sdk/file-access-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import {
  DECISION_REJECTION_MARKER,
  type DecisionRejection,
  type DecisionRejectionSink,
  type LobsterRegistry,
} from "./decision-bridge.js";
import type { LobsterSchemaCompiler } from "./lobster-schema-compiler.js";

type LobsterInputRequest = {
  type?: "input_request";
  prompt: string;
  responseSchema: unknown;
  defaults?: unknown;
  subject?: unknown;
  resumeToken?: string;
};

type LobsterEnvelope = {
  ok: true;
  status: "ok" | "needs_approval" | "needs_input" | "cancelled";
  output: unknown[];
  requiresApproval: null | {
    type: "approval_request";
    prompt: string;
    items: unknown[];
    resumeToken?: string;
    approvalId?: string;
  };
  requiresInput?: LobsterInputRequest;
};

export type LobsterRunnerParams = {
  action: "run" | "resume";
  pipeline?: string;
  argsJson?: string;
  token?: string;
  approvalId?: string;
  approve?: boolean;
  responseJson?: string;
  cancel?: boolean;
  cwd: string;
  timeoutMs: number;
  maxStdoutBytes: number;
};

type EmbeddedToolContext = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  mode?: "tool" | "human" | "sdk";
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  signal?: AbortSignal;
  /** Wrapped command registry; absent means the core default registry is used. */
  registry?: LobsterRegistry;
};

type EmbeddedToolEnvelope = {
  ok: boolean;
  status?: "ok" | "needs_approval" | "needs_input" | "cancelled";
  output?: unknown[];
  requiresApproval?: {
    prompt: string;
    items: unknown[];
    resumeToken?: string;
    approvalId?: string;
  } | null;
  requiresInput?: LobsterInputRequest | null;
  error?: {
    message: string;
  };
};

type EmbeddedToolRuntime = {
  runToolRequest: (params: {
    pipeline?: string;
    filePath?: string;
    args?: Record<string, unknown>;
    ctx?: EmbeddedToolContext;
  }) => Promise<EmbeddedToolEnvelope>;
  resumeToolRequest: (params: {
    token?: string;
    approvalId?: string;
    approved?: boolean;
    response?: unknown;
    cancel?: boolean;
    ctx?: EmbeddedToolContext;
  }) => Promise<EmbeddedToolEnvelope>;
  /** Present on the real `@clawdbot/lobster/core`; used to build the wrapped registry. */
  createDefaultRegistry?: () => LobsterRegistry;
};

type EmbeddedToolPackage = EmbeddedToolRuntime & {
  withSchemaCompiler: <T>(compiler: LobsterSchemaCompiler, callback: () => T) => T;
};

/**
 * The `@clawdbot/lobster/core` namespace the runner loaded for this process. A
 * `createRegistry` provider runs only after the runner awaited this module, so it can
 * synchronously build a wrapped registry over `createDefaultRegistry()`.
 */
let loadedCoreModule: EmbeddedToolRuntime | undefined;

/** Core module after `createEmbeddedLobsterRunner` has loaded it. @internal */
export function loadedLobsterCore(): EmbeddedToolRuntime {
  if (!loadedCoreModule) {
    throw new Error("lobster core runtime is not loaded");
  }
  return loadedCoreModule;
}

const workflowExts = new Set([".lobster", ".yaml", ".yml", ".json"]);

export function resolveLobsterCwd(cwdRaw: unknown): string {
  if (typeof cwdRaw !== "string" || !cwdRaw.trim()) {
    return process.cwd();
  }
  // Keep the caller's literal directory name: its whitespace is part of the
  // filesystem identity, not decoration to strip before resolution.
  const cwd = cwdRaw;
  if (path.isAbsolute(cwd)) {
    throw new Error("cwd must be a relative path");
  }
  const base = process.cwd();
  const resolved = path.resolve(base, cwd);

  if (!isPathInside(base, resolved)) {
    throw new Error("cwd must stay within the gateway working directory");
  }
  return resolved;
}

/**
 * A byte-capped sink. `Writable` emits `error` when a write callback errors, and an unhandled
 * `error` event ends the process, so the failure is captured and surfaced by the caller after
 * the run instead of escaping as an unhandled event.
 */
function createLimitedSink(maxBytes: number, label: "stdout" | "stderr") {
  let bytes = 0;
  let failure: Error | undefined;
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      bytes += Buffer.byteLength(String(chunk), "utf8");
      if (bytes > maxBytes) {
        failure ??= new Error(`lobster ${label} exceeded maxStdoutBytes`);
        callback(failure);
        return;
      }
      callback();
    },
  });
  // Keep the recorded failure from reaching the process as an unhandled event.
  stream.on("error", () => {
    failure ??= new Error(`lobster ${label} exceeded maxStdoutBytes`);
  });
  return { stream, failure: () => failure };
}

function rejectionDiagnostic(rejection: DecisionRejection): string {
  return `${rejection.stage} rejected the decision: ${rejection.reason.trim() || "no reason provided"}`;
}

function normalizeEnvelope(
  envelope: EmbeddedToolEnvelope,
  maxStdoutBytes: number,
  decisionRejection: DecisionRejection | undefined,
): LobsterEnvelope {
  if (!envelope.ok) {
    const baseMessage = envelope.error?.message ?? "lobster runtime failed";
    if (!decisionRejection) {
      throw new Error(baseMessage);
    }
    // Inside a workflow file the engine reports a halted stage as a failed envelope and drops the
    // halted item, so the bridge's per-run record is the only source of the reason here. The
    // engine's own message names the halted stage but not the reason, so append the record: the
    // agent-visible `err.message` then names both, exactly as the inline path already does. The
    // same text is the caller-visible diagnostic, which the gateway appends to its generic
    // message; that channel masks and truncates it.
    const diagnostic = rejectionDiagnostic(decisionRejection);
    throw attachCallerErrorDiagnostic(new Error(`${baseMessage}\n${diagnostic}`), diagnostic);
  }
  // A bridge rejection is terminal: inside a workflow file a halted stage makes the engine
  // throw, but on the inline-pipeline path the engine reports a non-approval halt as `ok` with
  // the halted item as its output. Reporting that as a successful run would let a caller treat
  // an unresolved decision as a completed step, so it is a failure here. The marker is a symbol,
  // so ordinary workflow JSON can never produce it.
  const rejection = envelope.output?.find(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      (item as Record<string | symbol, unknown>)[DECISION_REJECTION_MARKER] === true,
  ) as { reason?: unknown } | undefined;
  if (rejection) {
    const reason = typeof rejection.reason === "string" ? rejection.reason : "";
    // The gateway replaces a thrown tool error with a generic message, so an unreported reason
    // makes a rejected decision indistinguishable from a crash. The diagnostic carries the stage
    // and the reason the bridge already bounded; `attachCallerErrorDiagnostic` redacts and
    // truncates it.
    throw attachCallerErrorDiagnostic(
      new Error(`decision.evaluate rejected the decision: ${reason}`),
      rejectionDiagnostic({ stage: "decision.evaluate", reason }),
    );
  }
  if (envelope.status === "needs_input" && !envelope.requiresInput?.resumeToken) {
    throw new Error("Lobster input request is missing its resume token");
  }
  const normalized: LobsterEnvelope = {
    ok: true,
    status: envelope.status ?? "ok",
    output: Array.isArray(envelope.output) ? envelope.output : [],
    requiresApproval: envelope.requiresApproval
      ? {
          type: "approval_request",
          prompt: envelope.requiresApproval.prompt,
          items: envelope.requiresApproval.items,
          ...(envelope.requiresApproval.resumeToken
            ? { resumeToken: envelope.requiresApproval.resumeToken }
            : {}),
          ...(envelope.requiresApproval.approvalId
            ? { approvalId: envelope.requiresApproval.approvalId }
            : {}),
        }
      : null,
    ...(envelope.requiresInput
      ? { requiresInput: { ...envelope.requiresInput, type: "input_request" as const } }
      : {}),
  };
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > maxStdoutBytes) {
    throw new Error("lobster runtime result exceeded maxStdoutBytes");
  }
  return normalized;
}

async function detectWorkflowFile(candidate: string, cwd: string) {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes("|") || !workflowExts.has(path.extname(trimmed).toLowerCase())) {
    return null;
  }
  // Keep the caller's literal name: its whitespace belongs to the file identity.
  const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
  try {
    if (!(await stat(resolved)).isFile()) {
      throw new Error("Workflow path is not a file");
    }
    return resolved;
  } catch (error) {
    if (/\s/.test(trimmed) && extractErrorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function loadEmbeddedToolRuntimeFromPackage(): Promise<EmbeddedToolRuntime> {
  const { getRuntimeExecutionProfile } = await import("openclaw/plugin-sdk/runtime-profile");
  const profile = getRuntimeExecutionProfile();
  // Joined specifier keeps bundlers from statically resolving
  // @clawdbot/lobster/core; the plugin's declared @clawdbot/lobster dependency
  // provides it at runtime, so it is a used direct dependency.
  const coreSpecifier = ["@clawdbot", "lobster", "core"].join("/");
  const runtime = (await import(coreSpecifier)) as EmbeddedToolPackage;
  loadedCoreModule = runtime;
  if (profile !== "embedded-aot") {
    return runtime;
  }
  const { compileLobsterSchema } = await import("./lobster-schema-compiler.js");
  return {
    runToolRequest: (params) =>
      runtime.withSchemaCompiler(compileLobsterSchema, () => runtime.runToolRequest(params)),
    resumeToolRequest: (params) =>
      runtime.withSchemaCompiler(compileLobsterSchema, () => runtime.resumeToolRequest(params)),
  };
}

export function createEmbeddedLobsterRunner(options?: {
  loadRuntime?: () => Promise<EmbeddedToolRuntime>;
  /**
   * Builds the command registry for one run. Called per `run()` invocation, inside the
   * call, so a provider never retains another invocation's authority. Returning undefined
   * keeps the core default registry. The runner passes a per-run sink the bridge reports a
   * terminal decision rejection to; a workflow file drops the halted item, so the sink is how
   * the rejection still reaches this runner.
   */
  createRegistry?: (onRejection: DecisionRejectionSink) => LobsterRegistry | undefined;
}) {
  const loadRuntime = options?.loadRuntime ?? loadEmbeddedToolRuntimeFromPackage;
  const createRegistry = options?.createRegistry;
  let runtimePromise: Promise<EmbeddedToolRuntime> | undefined;
  return {
    async run(params: LobsterRunnerParams) {
      runtimePromise ??= loadRuntime();
      const runtime = await runtimePromise;
      // Evaluate the provider here, after the core module is loaded but before any work. The
      // rejection record lasts only for this invocation, like the registry that fills it.
      let decisionRejection: DecisionRejection | undefined;
      const registry = createRegistry?.((rejection) => {
        decisionRejection = rejection;
      });
      const controller = new AbortController();
      return await raceWithTimeout(
        async () => {
          const maxStdoutBytes = Math.max(1024, params.maxStdoutBytes);
          const stdoutSink = createLimitedSink(maxStdoutBytes, "stdout");
          const stderrSink = createLimitedSink(maxStdoutBytes, "stderr");
          const ctx: EmbeddedToolContext = {
            cwd: params.cwd,
            env: { ...process.env },
            mode: "tool",
            stdin: Readable.from([]),
            stdout: stdoutSink.stream,
            stderr: stderrSink.stream,
            signal: controller.signal,
            ...(registry ? { registry } : {}),
          };
          const assertSinksWithinBounds = () => {
            const failure = stdoutSink.failure() ?? stderrSink.failure();
            if (failure) {
              throw failure;
            }
          };
          let envelope: EmbeddedToolEnvelope;

          if (params.action === "run") {
            // Keep the caller's literal pipeline name; only blank counts as omitted.
            const pipeline = params.pipeline ?? "";
            if (!pipeline.trim()) {
              throw new Error("pipeline required");
            }

            const filePath = await detectWorkflowFile(pipeline, params.cwd);
            if (filePath) {
              const parsedArgsJson = params.argsJson?.trim() ?? "";
              let args: Record<string, unknown> | undefined;
              if (parsedArgsJson) {
                try {
                  args = JSON.parse(parsedArgsJson) as Record<string, unknown>;
                } catch {
                  throw new Error("run --args-json must be valid JSON");
                }
              }
              envelope = await runtime.runToolRequest({ filePath, args, ctx });
            } else {
              envelope = await runtime.runToolRequest({ pipeline, ctx });
            }
          } else {
            const token = params.token?.trim() ?? "";
            const approvalId = params.approvalId?.trim() ?? "";
            if (!token && !approvalId) {
              throw new Error("token or approvalId required");
            }
            const hasApproval = typeof params.approve === "boolean";
            const hasResponse = params.responseJson !== undefined;
            const hasCancel = params.cancel !== undefined;
            if (Number(hasApproval) + Number(hasResponse) + Number(hasCancel) !== 1) {
              throw new Error(
                "resume requires exactly one of approve, responseJson, or cancel: true",
              );
            }
            if (hasCancel && params.cancel !== true) {
              throw new Error("cancel must be true");
            }
            let response: unknown;
            if (params.responseJson !== undefined) {
              try {
                response = JSON.parse(params.responseJson);
              } catch {
                throw new Error("responseJson must be valid JSON");
              }
            }
            envelope = await runtime.resumeToolRequest({
              ...(token ? { token } : {}),
              ...(approvalId ? { approvalId } : {}),
              ...(hasApproval ? { approved: params.approve } : {}),
              ...(hasResponse ? { response } : {}),
              ...(hasCancel ? { cancel: true } : {}),
              ctx,
            });
          }
          assertSinksWithinBounds();
          return normalizeEnvelope(envelope, maxStdoutBytes, decisionRejection);
        },
        Math.max(200, params.timeoutMs),
        () => {
          const error = new Error("lobster runtime timed out");
          controller.abort(error);
          throw error;
        },
      ).catch((error: unknown) => {
        throw toLintErrorObject(error, "Non-Error rejection");
      });
    },
  };
}
