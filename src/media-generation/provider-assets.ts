// Downloads generated media assets under provider-owned transport policies.
import { maxBytesForKind, type MediaKind } from "@openclaw/media-core/constants";
import { extensionForMime } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readProviderBinaryResponse } from "../agents/provider-http-errors.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readResponseWithLimit } from "../infra/http-body.js";
import type { PinnedDispatcherPolicy } from "../infra/net/ssrf.js";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  fetchProviderDownload,
  resolveProviderOperationTimeoutMs,
  type ProviderOperationDeadline,
  type ProviderOperationTimeoutMs,
} from "../media-understanding/shared.js";
import { resolveGeneratedMediaMaxBytes } from "../media/configured-max-bytes.js";
import {
  pollProviderOperationJson,
  postJsonResponse,
  resolveProviderApiKeyHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "../plugin-sdk/provider-http.js";
import type { GeneratedVideoAsset } from "../video-generation/types.js";

export type GeneratedMediaResponseHandle = {
  response: Response;
  release?: () => Promise<void>;
};

export type GeneratedMediaResponseFactory<
  THandle extends GeneratedMediaResponseHandle = GeneratedMediaResponseHandle,
> = (params: { deadline: ProviderOperationDeadline; timeoutMs: () => number }) => Promise<THandle>;

export type GeneratedMediaBufferReadOptions = Omit<
  NonNullable<Parameters<typeof readProviderBinaryResponse>[3]>,
  "maxBytes" | "onOverflow"
>;

/** Read a bounded generated media response body with optional MIME/binary validation. */
export async function readGeneratedMediaBuffer(
  response: Response,
  params: {
    kind: MediaKind;
    label: string;
    maxBytes?: number;
    validateBinaryResponse?: boolean;
    onOverflow?: (info: { maxBytes: number }) => Error;
    readOptions?: GeneratedMediaBufferReadOptions;
  },
): Promise<Buffer> {
  const maxBytes = params.maxBytes ?? maxBytesForKind(params.kind);
  const readOptions = {
    ...params.readOptions,
    maxBytes,
    onOverflow:
      params.onOverflow ??
      (({ maxBytes: limit }: { maxBytes: number }) =>
        new Error(`${params.label} exceeds ${limit} bytes`)),
  };
  return params.validateBinaryResponse
    ? await readProviderBinaryResponse(response, params.label, params.kind, readOptions)
    : await readResponseWithLimit(response, maxBytes, readOptions);
}

/** Run the shared deadline, guarded download fetch, and handle release lifecycle. */
export async function downloadGeneratedMediaAsset<
  THandle extends GeneratedMediaResponseHandle = GeneratedMediaResponseHandle,
  TResult = unknown,
>(params: {
  url: string;
  timeoutMs: ProviderOperationTimeoutMs;
  defaultTimeoutMs: number;
  fetchFn: typeof fetch;
  provider: string;
  label: string;
  requestFailedMessage: string;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  fetchResponse?: GeneratedMediaResponseFactory<THandle>;
  readAsset: (ctx: {
    handle: THandle;
    deadline: ProviderOperationDeadline;
    timeoutMs: () => number;
  }) => Promise<TResult>;
}): Promise<TResult> {
  const deadline = createProviderOperationDeadline({
    timeoutMs: params.timeoutMs,
    label: params.label,
  });
  const timeoutMs = createProviderOperationTimeoutResolver({
    deadline,
    defaultTimeoutMs: deadline.timeoutMs ?? params.defaultTimeoutMs,
  });
  const handle = params.fetchResponse
    ? await params.fetchResponse({ deadline, timeoutMs })
    : ((await fetchProviderDownload({
        url: params.url,
        timeoutMs,
        fetchFn: params.fetchFn,
        provider: params.provider,
        requestFailedMessage: params.requestFailedMessage,
        dispatcherPolicy: params.dispatcherPolicy,
      })) as unknown as THandle); // SAFETY: factory builds provider handle shape matching THandle
  try {
    return await params.readAsset({ handle, deadline, timeoutMs });
  } finally {
    await handle.release?.();
  }
}

export async function readGeneratedVideoAsset(
  response: Response,
  params: {
    label: string;
    maxBytes?: number;
    index?: number;
    validateBinaryResponse?: boolean;
    overflowUrl?: string;
    readOptions?: GeneratedMediaBufferReadOptions;
  },
): Promise<GeneratedVideoAsset> {
  const mimeType = normalizeOptionalString(response.headers.get("content-type")) ?? "video/mp4";
  const ext = extensionForMime(mimeType)?.replace(/^\./u, "") ?? "mp4";
  const asset = { mimeType, fileName: `video-${(params.index ?? 0) + 1}.${ext}` };
  let exceededMaxBytes = false;
  try {
    const buffer = await readGeneratedMediaBuffer(response, {
      kind: "video",
      label: params.label,
      maxBytes: params.maxBytes,
      validateBinaryResponse: params.validateBinaryResponse,
      readOptions: params.readOptions,
      onOverflow: ({ maxBytes: limit }) => {
        exceededMaxBytes = true;
        return new Error(`${params.label} exceeds ${limit} bytes`);
      },
    });
    return { buffer, ...asset };
  } catch (error) {
    if (exceededMaxBytes && params.overflowUrl) {
      return { url: params.overflowUrl, ...asset };
    }
    throw error;
  }
}

export async function downloadGeneratedVideoAsset(params: {
  url: string;
  timeoutMs: ProviderOperationTimeoutMs;
  defaultTimeoutMs: number;
  fetchFn: typeof fetch;
  provider: string;
  label: string;
  requestFailedMessage: string;
  index?: number;
  maxBytes?: number;
  validateBinaryResponse?: boolean;
  overflowUrl?: string;
  /** Zero preserves deadline-only downloads without adding an idle timeout. */
  chunkTimeoutMs?: number;
  metadata?: Record<string, unknown>;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  fetchResponse?: GeneratedMediaResponseFactory;
}): Promise<GeneratedVideoAsset> {
  return await downloadGeneratedMediaAsset({
    url: params.url,
    timeoutMs: params.timeoutMs,
    defaultTimeoutMs: params.defaultTimeoutMs,
    fetchFn: params.fetchFn,
    provider: params.provider,
    label: params.label,
    requestFailedMessage: params.requestFailedMessage,
    dispatcherPolicy: params.dispatcherPolicy,
    fetchResponse: params.fetchResponse,
    readAsset: async ({ handle, deadline, timeoutMs }) => {
      const asset = await readGeneratedVideoAsset(handle.response, {
        label: params.label,
        maxBytes: params.maxBytes,
        index: params.index,
        validateBinaryResponse: params.validateBinaryResponse,
        overflowUrl: params.overflowUrl,
        readOptions: {
          chunkTimeoutMs: params.chunkTimeoutMs,
          timeoutMs,
          onTimeout: ({ timeoutMs: bodyTimeoutMs }) =>
            new Error(`${params.label} timed out after ${deadline.timeoutMs ?? bodyTimeoutMs}ms`),
        },
      });
      return {
        ...asset,
        ...(params.metadata ? { metadata: params.metadata } : {}),
      };
    },
  });
}

type AsyncJsonVideoHttpConfig = Awaited<ReturnType<typeof resolveProviderApiKeyHttpRequestConfig>>;

/** Orchestrate the common Bearer-authenticated async JSON submit, poll, and video download flow. */
export async function runAsyncJsonVideoGeneration<
  TSubmitted = Record<string, unknown>,
  TCompleted = Record<string, unknown>,
>(params: {
  provider: string;
  displayName: string;
  req: {
    cfg?: OpenClawConfig;
    agentDir?: string;
    authStore?: Parameters<typeof resolveProviderApiKeyHttpRequestConfig>[0]["req"]["authStore"];
    timeoutMs?: number;
  };
  baseUrl?: string;
  defaultBaseUrl: string;
  request?: Parameters<typeof sanitizeConfiguredModelProviderRequest>[0];
  allowPrivateNetwork?: boolean;
  resolveHttp?: () => Promise<AsyncJsonVideoHttpConfig>;
  defaultTimeoutMs: number;
  defaultOperationTimeoutMs?: number;
  pollOperationTimeoutMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  submitPath: string;
  body:
    | Record<string, unknown>
    | ((ctx: {
        http: AsyncJsonVideoHttpConfig;
        request: ReturnType<typeof sanitizeConfiguredModelProviderRequest>;
        timeoutMs: () => number;
      }) => Promise<Record<string, unknown>> | Record<string, unknown>);
  submitErrorLabel?: string;
  submitResponseLabel?: string;
  submitAuditContext?: string;
  submitWithBodyTimeout?: boolean;
  submitReadWithTimeout?: boolean;
  submitObjectResponse?: boolean;
  submitReadOptions?: Parameters<typeof postJsonResponse>[0]["readOptions"];
  parseSubmitted?: (raw: unknown) => TSubmitted;
  onSubmitted?: (submitted: TSubmitted) => void;
  extractTaskId: (submitted: TSubmitted) => string | undefined;
  missingTaskIdMessage: string;
  isSubmittedComplete?: (submitted: TSubmitted) => boolean;
  buildPollUrl: (baseUrl: string, taskId: string, submitted: TSubmitted) => string;
  pollDeadlineLabel?: (taskId: string) => string;
  pollTimeoutMessage?: (taskId: string) => string;
  pollAuditContext?: string;
  isComplete: (payload: TCompleted) => boolean;
  getFailureMessage?: (payload: TCompleted) => string | undefined;
  pollCustom?: (ctx: {
    http: AsyncJsonVideoHttpConfig;
    deadline: ProviderOperationDeadline;
    pollDeadline: ProviderOperationDeadline;
    submitted: TSubmitted;
    taskId: string;
  }) => Promise<TCompleted>;
  extractVideoUrls: (completed: TCompleted, ctx: { baseUrl: string; taskId: string }) => string[];
  resolveAssets?: (
    urls: string[],
    ctx: {
      maxBytes: number;
      http: AsyncJsonVideoHttpConfig;
      deadline: ProviderOperationDeadline;
      timeoutMs: () => number;
      completed: TCompleted;
      taskId: string;
    },
  ) => Promise<GeneratedVideoAsset[]>;
  downloadWithDispatcherPolicy?: boolean;
  downloadIncludeSourceUrlMetadata?: boolean;
  downloadChunkTimeoutMs?: number;
}): Promise<{
  videos: GeneratedVideoAsset[];
  taskId: string;
  completed: TCompleted;
  videoUrls: string[];
}> {
  const label = `${params.displayName} video generation`;
  const sanitizedRequest = sanitizeConfiguredModelProviderRequest(params.request);
  const http = params.resolveHttp
    ? await params.resolveHttp()
    : await resolveProviderApiKeyHttpRequestConfig({
        req: params.req,
        missingApiKeyMessage: `${params.displayName} API key missing`,
        baseUrl: params.baseUrl,
        defaultBaseUrl: params.defaultBaseUrl,
        provider: params.provider,
        capability: "video",
        request: sanitizedRequest,
        ...(params.allowPrivateNetwork !== undefined
          ? { allowPrivateNetwork: params.allowPrivateNetwork }
          : {}),
      });
  const deadline = createProviderOperationDeadline({
    timeoutMs: params.req.timeoutMs ?? params.defaultOperationTimeoutMs,
    label,
  });
  const timeoutMs = createProviderOperationTimeoutResolver({
    deadline,
    defaultTimeoutMs: params.defaultTimeoutMs,
  });
  const body =
    typeof params.body === "function"
      ? await params.body({ http, request: sanitizedRequest, timeoutMs })
      : params.body;
  const readOptions =
    params.submitWithBodyTimeout || params.submitReadWithTimeout || params.submitReadOptions
      ? {
          ...params.submitReadOptions,
          ...(params.submitWithBodyTimeout || params.submitReadWithTimeout ? { timeoutMs } : {}),
        }
      : undefined;
  const postParams = {
    url: `${http.baseUrl}${params.submitPath}`,
    headers: http.headers,
    body,
    timeoutMs: timeoutMs(),
    fetchFn: fetch,
    allowPrivateNetwork: http.allowPrivateNetwork,
    dispatcherPolicy: http.dispatcherPolicy,
    errorLabel: params.submitErrorLabel ?? `${label} failed`,
    ...(params.submitResponseLabel ? { responseLabel: params.submitResponseLabel } : {}),
    ...(params.submitAuditContext ? { auditContext: params.submitAuditContext } : {}),
    ...(params.submitWithBodyTimeout
      ? { errorOptions: { bodyTimeoutMs: timeoutMs, requestHeaders: http.headers } }
      : {}),
    ...(readOptions ? { readOptions } : {}),
  };
  const rawSubmitted = params.submitObjectResponse
    ? await postJsonResponse({ ...postParams, objectResponse: true })
    : await postJsonResponse<TSubmitted>(postParams);
  // SAFETY: Callers supply the provider response shape and validate extracted task fields below.
  const submitted = params.parseSubmitted
    ? params.parseSubmitted(rawSubmitted)
    : (rawSubmitted as TSubmitted); // SAFETY: omitted parseSubmitted implies raw payload is TSubmitted
  params.onSubmitted?.(submitted);
  const taskId = params.extractTaskId(submitted);
  if (!taskId) {
    throw new Error(params.missingTaskIdMessage);
  }
  let completed: TCompleted;
  if (params.isSubmittedComplete?.(submitted)) {
    // SAFETY: isSubmittedComplete narrows synchronous completion responses to TCompleted.
    completed = submitted as unknown as TCompleted;
  } else {
    const pollLabel = params.pollDeadlineLabel?.(taskId) ?? label;
    const pollDeadline =
      params.pollOperationTimeoutMs !== undefined
        ? deadline.deadlineAtMs === undefined
          ? createProviderOperationDeadline({
              timeoutMs: params.pollOperationTimeoutMs,
              label: pollLabel,
            })
          : { ...deadline, label: pollLabel }
        : params.pollDeadlineLabel
          ? createProviderOperationDeadline({
              timeoutMs: resolveProviderOperationTimeoutMs({
                deadline,
                defaultTimeoutMs: params.defaultTimeoutMs,
              }),
              label: pollLabel,
            })
          : deadline;
    completed = params.pollCustom
      ? await params.pollCustom({ http, deadline, pollDeadline, submitted, taskId })
      : await pollProviderOperationJson<TCompleted>({
          url: params.buildPollUrl(http.baseUrl, taskId, submitted),
          headers: http.headers,
          deadline: pollDeadline,
          defaultTimeoutMs: params.defaultTimeoutMs,
          fetchFn: fetch,
          maxAttempts: params.maxPollAttempts ?? 120,
          pollIntervalMs: params.pollIntervalMs ?? 5_000,
          ssrfPolicy: { allowPrivateNetwork: http.allowPrivateNetwork },
          dispatcherPolicy: http.dispatcherPolicy,
          ...(params.pollAuditContext ? { auditContext: params.pollAuditContext } : {}),
          requestFailedMessage: `${params.displayName} video status request failed`,
          timeoutMessage:
            params.pollTimeoutMessage?.(taskId) ?? `${label} task ${taskId} did not finish in time`,
          isComplete: params.isComplete,
          ...(params.getFailureMessage ? { getFailureMessage: params.getFailureMessage } : {}),
        });
  }
  const videoUrls = params.extractVideoUrls(completed, { baseUrl: http.baseUrl, taskId });
  const maxBytes = resolveGeneratedMediaMaxBytes(params.req.cfg, "video");
  if (params.resolveAssets) {
    return {
      videos: await params.resolveAssets(videoUrls, {
        maxBytes,
        http,
        deadline,
        timeoutMs,
        completed,
        taskId,
      }),
      taskId,
      completed,
      videoUrls,
    };
  }
  const downloadLabel = `${params.displayName} generated video download`;
  const videos: GeneratedVideoAsset[] = [];
  for (const [index, url] of videoUrls.entries()) {
    videos.push(
      await downloadGeneratedVideoAsset({
        url,
        timeoutMs,
        defaultTimeoutMs: params.defaultTimeoutMs,
        fetchFn: fetch,
        provider: params.provider,
        label: downloadLabel,
        requestFailedMessage: `${downloadLabel} failed`,
        index,
        maxBytes,
        validateBinaryResponse: true,
        ...(params.downloadChunkTimeoutMs !== undefined
          ? { chunkTimeoutMs: params.downloadChunkTimeoutMs }
          : {}),
        ...(params.downloadWithDispatcherPolicy ? { dispatcherPolicy: http.dispatcherPolicy } : {}),
        ...(params.downloadIncludeSourceUrlMetadata ? { metadata: { sourceUrl: url } } : {}),
      }),
    );
  }
  return { videos, taskId, completed, videoUrls };
}
