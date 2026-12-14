import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createProviderOperationDeadline,
  resolveProviderOperationTimeoutMs,
  type ProviderOperationDeadline,
} from "openclaw/plugin-sdk/provider-http";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";

export const MSTEAMS_REQUEST_TIMEOUT_MS = 30_000;
const MSTEAMS_SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS = 5 * 60_000;
const MSTEAMS_SHAREPOINT_UPLOAD_MIN_BYTES_PER_SECOND = 256 * 1024;

const MSTEAMS_INBOUND_ENRICHMENT_TIMEOUT_MS = 10_000;
const MSTEAMS_INBOUND_MEDIA_TIMEOUT_MS = 120_000;

export type MSTeamsRequestDeadline = ProviderOperationDeadline;

export function createMSTeamsInboundEnrichmentDeadline(): MSTeamsRequestDeadline {
  return createProviderOperationDeadline({
    label: "MS Teams inbound preprocessing",
    timeoutMs: MSTEAMS_INBOUND_ENRICHMENT_TIMEOUT_MS,
  });
}

export function createMSTeamsInboundMediaDeadline(): MSTeamsRequestDeadline {
  return createProviderOperationDeadline({
    label: "MS Teams inbound media",
    timeoutMs: MSTEAMS_INBOUND_MEDIA_TIMEOUT_MS,
  });
}

export function resolveMSTeamsRequestTimeoutMs(deadline?: MSTeamsRequestDeadline): number {
  return deadline
    ? resolveProviderOperationTimeoutMs({
        deadline,
        defaultTimeoutMs: deadline.timeoutMs ?? MSTEAMS_REQUEST_TIMEOUT_MS,
      })
    : MSTEAMS_REQUEST_TIMEOUT_MS;
}

export async function withMSTeamsRequestDeadline<T>(params: {
  deadline?: MSTeamsRequestDeadline;
  label: string;
  work: () => Promise<T>;
}): Promise<T> {
  const timeoutMs = resolveMSTeamsRequestTimeoutMs(params.deadline);
  return await withTimeout(params.work(), timeoutMs, params.label);
}

export function resolveMSTeamsSharePointUploadTimeoutMs(sizeInBytes: number): number {
  const transferBudgetMs = Math.ceil(
    (sizeInBytes / MSTEAMS_SHAREPOINT_UPLOAD_MIN_BYTES_PER_SECOND) * 1000,
  );
  return resolveTimerTimeoutMs(
    MSTEAMS_SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS + transferBudgetMs,
    MSTEAMS_SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS,
    1,
  );
}
function createMSTeamsRequestTimeoutError(label: string, timeoutMs: number): Error {
  const error = new Error(`${label} timed out after ${timeoutMs}ms`);
  error.name = "TimeoutError";
  return error;
}

export async function withMSTeamsAbortableRequestTimeout<T>(params: {
  label: string;
  timeoutMs?: number;
  work: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, MSTEAMS_REQUEST_TIMEOUT_MS, 1);
  const work = Promise.resolve().then(() => params.work(controller.signal));
  try {
    return await withTimeout(work, timeoutMs, {
      createError: () => createMSTeamsRequestTimeoutError(params.label, timeoutMs),
    });
  } catch (error) {
    controller.abort(error);
    throw error;
  }
}
