import {
  invokeNativeHookRelayBridge,
  isNativeHookRelayBridgeStaleRegistrationError,
  isNativeHookRelayTransportFailedError,
  NATIVE_HOOK_RELAY_DISPOSITION_MARKER,
  renderNativeHookRelayUnavailableResponse,
} from "../agents/harness/native-hook-relay-client.js";
import {
  NATIVE_HOOK_INEXACT_NUMBER_PATHS_FIELD,
  NATIVE_HOOK_INEXACT_NUMBER_SOURCES_FIELD,
} from "../agents/harness/native-hook-relay-constants.js";
import { invokeRemoteNativeHookRelay } from "../agents/harness/native-hook-relay-remote-client.js";
import type { NativeHookRelayProcessResponse } from "../agents/harness/native-hook-relay-types.js";
import { isJsonObject } from "../agents/harness/native-hook-relay-utils.js";
import type { CallGatewayOptions } from "../gateway/call.js";
import { ADMIN_SCOPE } from "../gateway/operator-scopes.js";
import { setSafeTimeout } from "../utils/timer-delay.js";
import { parseTimeoutMsWithFallback } from "./parse-timeout.js";

const MAX_NATIVE_HOOK_STDIN_BYTES = 1024 * 1024;
const MAX_INEXACT_NUMBER_PATHS_LENGTH = 64 * 1024;

export type NativeHookRelayCliOptions = Partial<
  Record<(typeof NATIVE_HOOK_RELAY_VALUE_FLAGS)[keyof typeof NATIVE_HOOK_RELAY_VALUE_FLAGS], string>
>;

const NATIVE_HOOK_RELAY_VALUE_FLAGS = {
  "--provider": "provider",
  "--relay-id": "relayId",
  "--state-db": "stateDb",
  "--remote-credential": "remoteCredential",
  "--generation": "generation",
  "--event": "event",
  "--pre-tool-use-unavailable": "preToolUseUnavailable",
  "--timeout": "timeout",
} as const;

type NativeHookRelayDeadline = ReturnType<typeof createNativeHookRelayDeadline>;

class NativeHookRelayDeadlineError extends Error {
  constructor(timeoutMs: number) {
    super(`native hook relay timed out after ${timeoutMs}ms`);
    this.name = "NativeHookRelayDeadlineError";
  }
}

export async function runNativeHookRelayCliFromArgv(argv: string[]): Promise<number> {
  const relayIndex = argv.findIndex((arg, index) => arg === "relay" && argv[index - 1] === "hooks");
  if (relayIndex < 0) {
    throw new Error("native hook relay command path is required");
  }
  const opts: NativeHookRelayCliOptions = {};
  for (let index = relayIndex + 1; index < argv.length; index += 1) {
    const rawFlag = argv[index] ?? "";
    const equalsIndex = rawFlag.indexOf("=");
    const flag = equalsIndex > 0 ? rawFlag.slice(0, equalsIndex) : rawFlag;
    const key = NATIVE_HOOK_RELAY_VALUE_FLAGS[flag as keyof typeof NATIVE_HOOK_RELAY_VALUE_FLAGS];
    if (!key) {
      throw new Error(`unknown native hook relay option: ${rawFlag}`);
    }
    const value = equalsIndex > 0 ? rawFlag.slice(equalsIndex + 1) : argv[++index];
    if (!value) {
      throw new Error(`native hook relay option ${flag} requires a value`);
    }
    opts[key] = value;
  }
  return await runNativeHookRelayCli(opts);
}

export async function runNativeHookRelayCli(opts: NativeHookRelayCliOptions): Promise<number> {
  const { stdin, stdout, stderr } = process;
  const provider = readRequiredOption(opts.provider, "provider");
  const relayId = readRequiredOption(opts.relayId, "relay-id");
  const generation = opts.generation?.trim() || undefined;
  const event = readRequiredOption(opts.event, "event");
  let timeoutMs: number;
  try {
    timeoutMs = parseTimeoutMsWithFallback(opts.timeout, 5_000, { invalidType: "error" });
  } catch (error) {
    writeText(stderr, formatRelayCliError("invalid native hook timeout", error));
    return 1;
  }

  const deadline = createNativeHookRelayDeadline(timeoutMs);
  const writeResponse = (response: NativeHookRelayProcessResponse): number => {
    writeText(stdout, response.stdout);
    writeText(stderr, response.stderr);
    return response.exitCode;
  };
  const unavailable = (
    message = "Native hook relay unavailable",
    // "failed" means the relay could not be reached at all; a policy deny
    // carries no disposition, which is what keeps the two distinguishable.
    failureDisposition: NativeHookRelayProcessResponse["failureDisposition"] = "failed",
  ): number => {
    const response = renderNativeHookRelayUnavailableResponse({
      provider,
      event,
      preToolUseUnavailable: opts.preToolUseUnavailable,
      message,
      failureDisposition,
    });
    const exitCode = writeResponse(response);
    if (response.failureDisposition && response.stdout) {
      // `failureDisposition` is an in-process field and cannot leave this child,
      // so the deny it attributes would otherwise be indistinguishable from an
      // OpenClaw policy decision. stderr is the only channel that survives, so
      // the attribution rides it as a fixed-shape marker.
      writeText(stderr, `${NATIVE_HOOK_RELAY_DISPOSITION_MARKER} ${response.failureDisposition}\n`);
    }
    return exitCode;
  };
  const timedOut = (error: NativeHookRelayDeadlineError) => {
    writeText(stderr, formatRelayCliError("native hook relay timed out", error));
    return unavailable("Native hook relay timed out", "timed_out");
  };
  try {
    let rawPayload: unknown;
    try {
      const rawInput = await readStreamText(stdin, MAX_NATIVE_HOOK_STDIN_BYTES, deadline);
      if (!rawInput.trim()) {
        rawPayload = null;
      } else {
        rawPayload =
          event === "pre_tool_use" || event === "permission_request"
            ? parseToolInputStdin(rawInput, event)
            : JSON.parse(rawInput);
      }
    } catch (error) {
      if (isNativeHookRelayDeadlineError(error)) {
        return timedOut(error);
      }
      writeText(stderr, formatRelayCliError("failed to read native hook input", error));
      return unavailable(
        "Native hook input could not be read; shorten or split tool input and retry",
      );
    }

    try {
      const remoteCredential = opts.remoteCredential;
      if (remoteCredential) {
        return writeResponse(
          await withNativeHookRelayDeadline(deadline, () =>
            invokeRemoteNativeHookRelay(
              remoteCredential,
              { provider, relayId, generation, event, rawPayload },
              deadline.signal,
            ),
          ),
        );
      }
      try {
        const remainingMs = remainingNativeHookRelayDeadlineMs(deadline);
        const response = await withNativeHookRelayDeadline(deadline, () =>
          invokeNativeHookRelayBridge({
            signal: deadline.signal,
            provider,
            relayId,
            stateDbPath: opts.stateDb?.trim() || undefined,
            generation,
            event,
            rawPayload,
            registrationTimeoutMs: Math.min(100, remainingMs),
            timeoutMs: remainingMs,
          }),
        );
        return writeResponse(response);
      } catch (error) {
        if (
          isNativeHookRelayDeadlineError(error) ||
          isNativeHookRelayBridgeStaleRegistrationError(error) ||
          isNativeHookRelayTransportFailedError(error)
        ) {
          throw error;
        }
      }
      const response = await withNativeHookRelayDeadline(deadline, () =>
        callGatewayLazy<NativeHookRelayProcessResponse>({
          method: "nativeHook.invoke",
          params: { provider, relayId, generation, event, rawPayload },
          timeoutMs: remainingNativeHookRelayDeadlineMs(deadline),
          signal: deadline.signal,
          scopes: [ADMIN_SCOPE],
        }),
      );
      return writeResponse(response);
    } catch (error) {
      if (isNativeHookRelayDeadlineError(error)) {
        return timedOut(error);
      }
      if (isNativeHookRelayTransportFailedError(error)) {
        return writeNativeHookRelayTransportFailedResponse({ stderr, error });
      }
      writeText(stderr, formatRelayCliError("native hook relay unavailable", error));
      return unavailable();
    }
  } finally {
    deadline.dispose();
  }
}

// JSON.parse rounds integers beyond 2^53. Pre-tool-use rewrites need the rounded paths; permission
// cards need the exact digits so reviewers see the value the tool receives.
function parseToolInputStdin(
  rawInput: string,
  event: "pre_tool_use" | "permission_request",
): unknown {
  const inexactSources = new Map<object, Map<string, string>>();
  const payload: unknown = JSON.parse(
    rawInput,
    function (this: object, key, value: unknown, context?: { source?: string }) {
      if (typeof value === "number" && context?.source !== JSON.stringify(value)) {
        const sources = inexactSources.get(this) ?? new Map<string, string>();
        inexactSources.set(this, sources.set(key, context?.source ?? ""));
      }
      return value;
    },
  );
  if (!isJsonObject(payload)) {
    return payload;
  }
  const found: Array<[string[], string]> = [];
  const collect = (value: unknown, path: string[]) => {
    if (value === null || typeof value !== "object") {
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const source = inexactSources.get(value)?.get(key);
      if (source !== undefined) {
        found.push([[...path, key], source]);
      } else {
        collect(child, [...path, key]);
      }
    }
  };
  collect(payload.tool_input, []);
  const [field, serialized] =
    event === "pre_tool_use"
      ? [NATIVE_HOOK_INEXACT_NUMBER_PATHS_FIELD, JSON.stringify(found.map(([path]) => path))]
      : [NATIVE_HOOK_INEXACT_NUMBER_SOURCES_FIELD, JSON.stringify(found)];
  return {
    ...payload,
    [field]: serialized.length <= MAX_INEXACT_NUMBER_PATHS_LENGTH ? serialized : null,
  };
}

async function callGatewayLazy<T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> {
  const { callGateway } = await import("../gateway/call.js");
  return await callGateway<T>(opts);
}

function readRequiredOption(value: string | undefined, name: string): string {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  throw new Error(`Missing required option --${name}`);
}

async function readStreamText(
  stream: typeof process.stdin,
  maxBytes: number,
  deadline: NativeHookRelayDeadline,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  const abortRead = () => {
    stream.destroy(new NativeHookRelayDeadlineError(deadline.timeoutMs));
  };
  deadline.signal.addEventListener("abort", abortRead, { once: true });
  try {
    remainingNativeHookRelayDeadlineMs(deadline);
    for await (const chunk of stream) {
      remainingNativeHookRelayDeadlineMs(deadline);
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        throw new Error(`native hook input exceeds ${maxBytes} bytes`);
      }
      chunks.push(buffer);
    }
    remainingNativeHookRelayDeadlineMs(deadline);
    return Buffer.concat(chunks, total).toString("utf8");
  } catch (error) {
    if (isNativeHookRelayDeadlineError(error) || deadline.signal.aborted) {
      throw new NativeHookRelayDeadlineError(deadline.timeoutMs);
    }
    throw error;
  } finally {
    deadline.signal.removeEventListener("abort", abortRead);
  }
}

function writeText(stream: NodeJS.WritableStream, value: string | undefined): void {
  if (value) {
    stream.write(value);
  }
}

function formatRelayCliError(prefix: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${prefix}: ${message}\n`;
}

function createNativeHookRelayDeadline(timeoutMs: number) {
  const controller = new AbortController();
  const expiresAtMs = timeoutMs;
  const timer = setSafeTimeout(
    () => controller.abort(new NativeHookRelayDeadlineError(timeoutMs)),
    expiresAtMs - performance.now(),
  );
  timer.unref?.();
  return {
    expiresAtMs,
    signal: controller.signal,
    timeoutMs,
    dispose: () => clearTimeout(timer),
  };
}

function isNativeHookRelayDeadlineError(error: unknown): error is NativeHookRelayDeadlineError {
  return error instanceof Error && error.name === "NativeHookRelayDeadlineError";
}

function remainingNativeHookRelayDeadlineMs(deadline: NativeHookRelayDeadline): number {
  const remainingMs = deadline.expiresAtMs - performance.now();
  if (remainingMs <= 0 || deadline.signal.aborted) {
    throw new NativeHookRelayDeadlineError(deadline.timeoutMs);
  }
  return Math.max(1, remainingMs);
}

async function withNativeHookRelayDeadline<T>(
  deadline: NativeHookRelayDeadline,
  run: () => Promise<T>,
): Promise<T> {
  remainingNativeHookRelayDeadlineMs(deadline);
  try {
    const result = await run();
    remainingNativeHookRelayDeadlineMs(deadline);
    return result;
  } catch (error) {
    remainingNativeHookRelayDeadlineMs(deadline);
    throw error;
  }
}

/** Native hooks require exit 2 plus stderr to block on a dead policy transport. */
function writeNativeHookRelayTransportFailedResponse(params: {
  stderr: NodeJS.WritableStream;
  error: unknown;
}): number {
  writeText(params.stderr, formatRelayCliError("native hook relay transport failed", params.error));
  return 2;
}
