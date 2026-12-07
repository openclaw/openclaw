import type { ChildProcess } from "node:child_process";
import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import {
  collectNestedErrorCandidates,
  extractErrorCodeOrErrno,
} from "@openclaw/normalization-core/error-coercion";
import type { ModelProviderLocalServiceConfig } from "../config/types.models.js";
import { collectRequestHeaderSecretValues } from "../infra/request-header-secrets.js";
import { isSensitiveFieldKey, redactSensitiveText } from "../logging/redact.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { setProcessTimeout } from "../process/process-deadline.js";
import { truncateUtf8Suffix } from "../utils/utf8-truncate.js";
import type { ProviderLocalServiceLease } from "./provider-local-service-target.js";
import { redactProviderResponseErrorText } from "./provider-request-header-redaction.js";

const LOCAL_SERVICE_OUTPUT_TAIL_MAX_BYTES = 8 * 1024;
const LOCAL_SERVICE_OUTPUT_TAIL_MAX_LINES = 64;
const LOCAL_SERVICE_EXIT_OBSERVATION_MS = 250;

export type LocalServiceDiagnostics = {
  serverName: string;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  waitForExit?: (signal: AbortSignal) => Promise<unknown>;
  healthUrl: string;
  pid?: number;
  spawnedAt?: number;
  readyAt?: number;
  stderrTail: string;
};

const redactors = new WeakMap<LocalServiceDiagnostics, (text: string) => string>();
const leaseDiagnostics = new WeakMap<
  ProviderLocalServiceLease,
  { diagnostics: LocalServiceDiagnostics; headers: HeadersInit | undefined }
>();

/** The raw byte ring belongs to this child; redaction happens only when a failure leaves it. */
export function captureLocalServiceOutput(
  child: Pick<ChildProcess, "stderr">,
  diagnostics: LocalServiceDiagnostics,
  service: ModelProviderLocalServiceConfig,
  healthHeaders: HeadersInit | undefined,
): void {
  let truncated = false;
  const healthPort = URL.parse(diagnostics.healthUrl)?.port ?? "";
  const args = service.args ?? [];
  const values = [
    ...Object.values(service.env ?? {}),
    ...Object.entries(process.env).flatMap(([key, value]) =>
      value && isSensitiveFieldKey(key) ? [value] : [],
    ),
    ...args.filter(
      (arg, index) => !(healthPort && args[index - 1] === "--port" && arg === healthPort),
    ),
    ...collectRequestHeaderSecretValues(healthHeaders ?? {}),
  ];
  const secretValues = [
    ...new Set(values.flatMap((value) => [value].concat(value.split(/\r?\n/u)))),
  ].filter(Boolean);
  redactors.set(diagnostics, (rawText) => {
    let text = rawText;
    if (truncated) {
      // A cut line can contain an unrecognizable credential suffix. Keep complete lines only.
      const newline = text.indexOf("\n");
      text =
        newline < 0
          ? "[redacted] oversized stderr line"
          : `[truncated]\n${text.slice(newline + 1)}`;
    }
    for (const value of secretValues) {
      if (value) {
        text = text.replaceAll(value, "[redacted]");
      }
    }
    return redactSensitiveText(text, { mode: "tools" });
  });
  const ring = Buffer.alloc(LOCAL_SERVICE_OUTPUT_TAIL_MAX_BYTES);
  let offset = 0;
  let size = 0;
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    const input = Buffer.from(chunk);
    truncated ||= size + input.length > ring.length;
    const bytes = input.subarray(-ring.length);
    const first = Math.min(bytes.length, ring.length - offset);
    ring.set(bytes.subarray(0, first), offset);
    ring.set(bytes.subarray(first), 0);
    offset = (offset + bytes.length) % ring.length;
    size = Math.min(size + bytes.length, ring.length);
    const tail =
      size < ring.length
        ? ring.subarray(0, size)
        : Buffer.concat([ring.subarray(offset), ring.subarray(0, offset)]);
    let start = 0;
    for (const byte of tail) {
      if ((byte & 0xc0) !== 0x80) {
        break;
      }
      start += 1;
    }
    diagnostics.stderrTail = tail
      .subarray(start)
      .toString("utf8")
      .split("\n")
      .slice(-LOCAL_SERVICE_OUTPUT_TAIL_MAX_LINES)
      .join("\n");
  });
}

export function createLocalServiceLease(
  release: () => void,
  diagnostics?: LocalServiceDiagnostics,
  headers?: HeadersInit,
  diagnosticHeaders: HeadersInit | undefined = headers,
): ProviderLocalServiceLease {
  const lease = { release };
  if (diagnostics) {
    // Peer requests share this child's stderr; use the existing bounded egress registry.
    for (const value of collectRequestHeaderSecretValues(headers ?? {})) {
      registerSecretValueForRedaction(value);
    }
    leaseDiagnostics.set(lease, { diagnostics, headers: diagnosticHeaders });
  }
  return lease;
}

export function getLocalServiceDiagnosticTail(
  lease: ProviderLocalServiceLease | undefined,
): string {
  const owned = lease && leaseDiagnostics.get(lease);
  const stderr = owned && readLocalServiceStderr(owned.diagnostics, owned.headers);
  return stderr ? `; stderr: ${stderr}` : "";
}

export async function attachLocalServiceDiagnostics(
  error: unknown,
  lease: ProviderLocalServiceLease | undefined,
  signal?: AbortSignal | null,
): Promise<unknown> {
  if (!signal?.aborted && error instanceof Error && error.name !== "AbortError") {
    const owned = lease && leaseDiagnostics.get(lease);
    const diagnostics = owned?.diagnostics;
    if (
      diagnostics &&
      collectNestedErrorCandidates(error).some((candidate) =>
        ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET"].includes(
          extractErrorCodeOrErrno(candidate) ?? "",
        ),
      )
    ) {
      // A dying child's socket can close before Node delivers its exit event. Never
      // wait indefinitely for a live server that only dropped the connection.
      if (!diagnostics.exit && diagnostics.waitForExit) {
        const controller = new AbortController();
        const deadline = setProcessTimeout(
          () => controller.abort(),
          LOCAL_SERVICE_EXIT_OBSERVATION_MS,
        );
        const waitSignal = signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal;
        try {
          await diagnostics.waitForExit(waitSignal).catch(() => undefined);
        } finally {
          deadline.clear();
        }
        if (signal?.aborted) {
          return error;
        }
      }
      if (diagnostics.exit) {
        return createLocalServiceError(diagnostics, "stopped", error, owned?.headers);
      }
    }
    const tail = getLocalServiceDiagnosticTail(lease);
    if (tail) {
      // DOMException has a getter-only message. Preserve the error and its metadata.
      Object.defineProperty(error, "message", {
        value: `${error.message}${tail}`,
        configurable: true,
        writable: true,
      });
    }
  }
  return error;
}

export function createLocalServiceError(
  diagnostics: LocalServiceDiagnostics,
  detail: string,
  cause?: unknown,
  headers?: HeadersInit,
): Error {
  const stderr = readLocalServiceStderr(diagnostics, headers).trimEnd();
  const name = diagnostics.serverName.replace(/\s+/gu, " ").trim().replace(/^the /iu, "");
  const server = /\bserver$/iu.test(name) ? name : `${name} server`;
  const exit = diagnostics.exit;
  const reason = exit?.signal ?? (exit?.code != null ? `exit code ${exit.code}` : undefined);
  const summary = `The ${server} ${!stderr && reason ? "stopped" : detail}${reason ? ` (${reason})` : ""}.`;
  const nextLine = stderr
    ? `Server output: ${stderr}`
    : "Try starting it manually to see the error.";
  return Object.assign(new Error(`${summary}\n${nextLine}`, { cause }), {
    name: "LocalServiceError",
    code: Symbol.for(LOCAL_SERVICE_ERROR_CODE),
  });
}

function readLocalServiceStderr(
  diagnostics: LocalServiceDiagnostics,
  headers?: HeadersInit,
): string {
  const rawTail = redactors.get(diagnostics)?.(diagnostics.stderrTail) ?? "";
  const tail = headers
    ? redactProviderResponseErrorText(rawTail, headers, { sourceTruncated: true })
    : rawTail;
  return truncateUtf8Suffix(tail, LOCAL_SERVICE_OUTPUT_TAIL_MAX_BYTES);
}
