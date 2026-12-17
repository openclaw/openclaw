import { mapErrorCauseChain } from "@openclaw/normalization-core/error-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { redactSensitiveText, stringifyNonErrorCause } from "../error-format.js";
import type { AcpRuntimeTurnResultError } from "./types.js";

export const ACPX_STALE_HANDLE = "ACPX_STALE_HANDLE";

export const ACP_ERROR_CODES = [
  "ACP_BACKEND_MISSING",
  "ACP_BACKEND_UNAVAILABLE",
  "ACP_BACKEND_UNSUPPORTED_CONTROL",
  "ACP_DISPATCH_DISABLED",
  "ACP_INVALID_RUNTIME_OPTION",
  "ACP_SESSION_INIT_FAILED",
  "ACP_TURN_FAILED",
] as const;

export type AcpRuntimeErrorCode = (typeof ACP_ERROR_CODES)[number];
const ACP_ERROR_CODE_SET = new Set<AcpRuntimeErrorCode>(ACP_ERROR_CODES);

export class AcpRuntimeError extends Error {
  static readonly sessionChangedBeforeSend = "ACP_SESSION_CHANGED_BEFORE_SEND";
  readonly code: AcpRuntimeErrorCode;
  readonly detailCode?: string;
  readonly agentResponse?: AcpRuntimeTurnResultError["agentResponse"];
  override readonly cause?: unknown;

  constructor(
    code: AcpRuntimeErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      detailCode?: string;
      agentResponse?: AcpRuntimeTurnResultError["agentResponse"];
    },
  ) {
    super(message);
    this.name = "AcpRuntimeError";
    this.code = code;
    this.detailCode = options?.detailCode;
    const agentResponse = asOptionalRecord(options?.agentResponse);
    this.agentResponse =
      typeof agentResponse?.message === "string" &&
      typeof agentResponse.code === "number" &&
      Number.isInteger(agentResponse.code)
        ? { message: agentResponse.message, code: agentResponse.code }
        : undefined;
    this.cause = options?.cause;
  }
}

function getForeignAcpRuntimeError(value: unknown): {
  code: AcpRuntimeErrorCode;
  message: string;
} | null {
  if (!(value instanceof Error)) {
    return null;
  }
  const code = (value as { code?: unknown }).code;
  if (typeof code !== "string" || !ACP_ERROR_CODE_SET.has(code as AcpRuntimeErrorCode)) {
    return null;
  }
  return {
    code: code as AcpRuntimeErrorCode,
    message: value.message,
  };
}

function readAcpRequestErrorDetails(value: Error): string | undefined {
  const code = (value as { code?: unknown }).code;
  if (typeof code !== "number") {
    return undefined;
  }
  const data = asOptionalObjectRecord((value as { data?: unknown }).data);
  const details = data?.details;
  if (details === undefined || details === null) {
    return undefined;
  }
  const rendered = redactSensitiveText(stringifyNonErrorCause(details)).trim();
  return rendered.length > 0 ? rendered : undefined;
}

export function isAcpRuntimeError(value: unknown): value is AcpRuntimeError {
  return value instanceof AcpRuntimeError || getForeignAcpRuntimeError(value) !== null;
}

export function toAcpRuntimeError(params: {
  error: unknown;
  fallbackCode: AcpRuntimeErrorCode;
  fallbackMessage: string;
}): AcpRuntimeError {
  if (params.error instanceof AcpRuntimeError) {
    return params.error;
  }
  const foreignAcpRuntimeError = getForeignAcpRuntimeError(params.error);
  if (foreignAcpRuntimeError) {
    return new AcpRuntimeError(foreignAcpRuntimeError.code, foreignAcpRuntimeError.message, {
      cause: params.error,
    });
  }
  if (params.error instanceof Error) {
    const details = readAcpRequestErrorDetails(params.error);
    return new AcpRuntimeError(
      params.fallbackCode,
      !details || params.error.message.includes(details)
        ? params.error.message
        : `${params.error.message}: ${details}`,
      { cause: params.error },
    );
  }
  return new AcpRuntimeError(params.fallbackCode, params.fallbackMessage, { cause: params.error });
}

export function formatAcpErrorChain(error: unknown): string {
  if (!(error instanceof Error)) {
    return redactSensitiveText(String(error));
  }
  return redactSensitiveText(mapErrorCauseChain(error, renderSingleError).join(" <- "));
}

function renderSingleError(error: Error): string {
  const codeValue = "code" in error ? error.code : undefined;
  const codeSuffix =
    typeof codeValue === "string" || typeof codeValue === "number" ? ` [${codeValue}]` : "";
  return `${error.name}${codeSuffix}: ${error.message}`;
}

export async function withAcpRuntimeErrorBoundary<T>(params: {
  run: () => Promise<T>;
  fallbackCode: AcpRuntimeErrorCode;
  fallbackMessage: string;
}): Promise<T> {
  try {
    return await params.run();
  } catch (error) {
    throw toAcpRuntimeError({
      error,
      fallbackCode: params.fallbackCode,
      fallbackMessage: params.fallbackMessage,
    });
  }
}
