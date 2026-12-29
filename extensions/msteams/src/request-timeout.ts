import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createProviderOperationDeadline,
  resolveProviderOperationTimeoutMs,
  type ProviderOperationDeadline,
} from "openclaw/plugin-sdk/provider-http";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export const MSTEAMS_REQUEST_TIMEOUT_MS = 30_000;
const MSTEAMS_SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS = 5 * 60_000;
const MSTEAMS_SHAREPOINT_UPLOAD_MIN_BYTES_PER_SECOND = 256 * 1024;

const MSTEAMS_INBOUND_ENRICHMENT_TIMEOUT_MS = 10_000;
const MSTEAMS_INBOUND_MEDIA_TIMEOUT_MS = 120_000;

export type MSTeamsTimeoutSettings = NonNullable<Parameters<typeof resolveTimeoutMs>[2]>;

export function pickMSTeamsTimeoutSettings(cfg?: MSTeamsTimeoutSettings): MSTeamsTimeoutSettings {
  return cfg?.timeouts ? { timeouts: cfg.timeouts } : {};
}

export type MSTeamsRequestDeadline = ProviderOperationDeadline & { chunkTimeoutMs?: number };

function inboundDeadline(
  label: string,
  timeoutMs: number,
  defaultTimeoutMs: number,
): MSTeamsRequestDeadline {
  return {
    ...createProviderOperationDeadline({ label, timeoutMs }),
    ...(timeoutMs !== defaultTimeoutMs ? { chunkTimeoutMs: timeoutMs } : {}),
  };
}

export function createMSTeamsInboundEnrichmentDeadline(
  cfg?: MSTeamsTimeoutSettings,
): MSTeamsRequestDeadline {
  return inboundDeadline(
    "MS Teams inbound preprocessing",
    resolveTimeoutMs(
      "plugin.msteams.inbound-enrichment",
      MSTEAMS_INBOUND_ENRICHMENT_TIMEOUT_MS,
      cfg,
    ),
    MSTEAMS_INBOUND_ENRICHMENT_TIMEOUT_MS,
  );
}

export function createMSTeamsInboundMediaDeadline(
  cfg?: MSTeamsTimeoutSettings,
): MSTeamsRequestDeadline {
  return inboundDeadline(
    "MS Teams inbound media",
    resolveTimeoutMs("plugin.msteams.inbound-media", MSTEAMS_INBOUND_MEDIA_TIMEOUT_MS, cfg),
    MSTEAMS_INBOUND_MEDIA_TIMEOUT_MS,
  );
}

export function resolveMSTeamsRequestTimeoutMs(
  deadline?: MSTeamsRequestDeadline,
  cfg?: MSTeamsTimeoutSettings,
): number {
  const fallback = () =>
    resolveTimeoutMs("plugin.msteams.request", MSTEAMS_REQUEST_TIMEOUT_MS, cfg);
  return deadline
    ? resolveProviderOperationTimeoutMs({
        deadline,
        defaultTimeoutMs: deadline.timeoutMs ?? fallback(),
      })
    : fallback();
}

export async function withMSTeamsRequestDeadline<T>(params: {
  deadline?: MSTeamsRequestDeadline;
  cfg?: MSTeamsTimeoutSettings;
  label: string;
  work: () => Promise<T>;
}): Promise<T> {
  const timeoutMs = resolveMSTeamsRequestTimeoutMs(params.deadline, params.cfg);
  return await withTimeout(params.work(), timeoutMs, params.label);
}

export function resolveMSTeamsSharePointUploadTimeoutMs(
  sizeInBytes: number,
  cfg?: MSTeamsTimeoutSettings,
): number {
  const transferBudgetMs = Math.ceil(
    (sizeInBytes / MSTEAMS_SHAREPOINT_UPLOAD_MIN_BYTES_PER_SECOND) * 1000,
  );
  return resolveTimeoutMs(
    "plugin.msteams.sharepoint-upload",
    resolveTimerTimeoutMs(
      MSTEAMS_SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS + transferBudgetMs,
      MSTEAMS_SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS,
      1,
    ),
    cfg,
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
  cfg?: MSTeamsTimeoutSettings;
  work: (signal: AbortSignal, timeoutMs: number) => Promise<T>;
}): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = resolveTimerTimeoutMs(
    params.timeoutMs,
    resolveMSTeamsRequestTimeoutMs(undefined, params.cfg),
    1,
  );
  const work = Promise.resolve().then(() => params.work(controller.signal, timeoutMs));
  try {
    return await withTimeout(work, timeoutMs, {
      createError: () => createMSTeamsRequestTimeoutError(params.label, timeoutMs),
    });
  } catch (error) {
    controller.abort(error);
    throw error;
  }
}
