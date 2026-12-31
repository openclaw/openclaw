import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import {
  readProviderJsonResponse,
  readProviderTextResponse,
  redactProviderResponseErrorText,
} from "openclaw/plugin-sdk/provider-http";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { classifyTransientNetworkErrorCode } from "openclaw/plugin-sdk/retry-runtime";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { z } from "zod";
import { resolveA2aChannelAccount } from "./accounts.js";
import {
  a2aPeerScope,
  currentReceiptGeneration,
  finishTaskSend,
  isStorablePeerId,
  issueTaskReadId,
  revokePeerReceipts,
  revokeTaskReceipts,
  startTaskSend,
  trackPeerReport,
} from "./task-receipts.js";

export const A2A_OUTBOUND_TIMEOUT_MS = 30_000;
const A2A_TASK_READ_MAX_BYTES = 1024 * 1024;
const A2A_SEND_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

const A2aOutboundResponseSchema = z.object({
  id: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
  result: z.unknown().optional(),
});

const A2aTaskReferenceSchema = z.object({
  id: z.string().optional(),
  contextId: z.unknown().optional(),
});

const A2aSendResultSchema = z.union([
  A2aTaskReferenceSchema.extend({ kind: z.literal("task") }).transform((task) => ({ task })),
  z.object({ task: A2aTaskReferenceSchema.optional() }),
]);

export class A2aPeerReadError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export function resolveA2aOutboundPeer(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
}) {
  const account = resolveA2aChannelAccount({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  const name = params.to.replace(/^a2a:/i, "").trim();
  const peer = account.config.peers?.[name];
  if (!peer?.url) {
    throw new PlatformMessageNotDispatchedError(
      `peer ${name} has no url configured for outbound A2A`,
      { cause: undefined, retryable: false },
    );
  }
  if (account.unresolvedOutboundPeers.includes(name)) {
    throw new PlatformMessageNotDispatchedError(
      `peer ${name} outboundToken reference did not resolve; set the variable and reload before sending`,
      { cause: undefined, retryable: false },
    );
  }
  const { url, outboundToken } = peer;
  return {
    name,
    url,
    outboundToken,
    scope: a2aPeerScope({ accountId: account.accountId, peerName: name, url, outboundToken }),
  };
}

function taskReadRejection({ code, message }: { code: number; message: string }) {
  const rateLimited = code === -32000 && message === "Peer is rate limited";
  const reason = rateLimited
    ? "A2A task read rate limited; wait for the peer's limit to clear"
    : code === -32001
      ? "A2A task is unavailable from the peer"
      : "A2A task read rejected";
  return new A2aPeerReadError(`${reason} (JSON-RPC error ${code})`, rateLimited);
}

function reportedResult(body: unknown): unknown {
  return z.object({ result: z.unknown() }).safeParse(body).data?.result;
}

type RejectedSendReport = {
  onRejectedResult: (result: unknown) => void;
  onUnreadResult: () => void;
  onPendingErrorBody: (reconciled: Promise<void>) => void;
};

async function reconcileHttpError(params: {
  response: Response;
  release: () => Promise<void>;
  timeoutMs: number;
  report: RejectedSendReport;
}): Promise<void> {
  const { report } = params;
  try {
    const text = await readProviderTextResponse(params.response, "A2A error response", {
      chunkTimeoutMs: params.timeoutMs,
      maxBytes: A2A_TASK_READ_MAX_BYTES,
    });
    report.onRejectedResult(reportedResult(safeParseJson(text)));
  } catch {
    report.onUnreadResult();
  } finally {
    await params.release().catch(() => undefined);
  }
}

function neverConnected(error: unknown): boolean {
  const kinds = new Set(
    collectErrorGraphCandidates(error, ({ cause, errors }) => [
      cause,
      ...(Array.isArray(errors) ? errors : []),
    ]).map((candidate) => classifyTransientNetworkErrorCode(extractErrorCode(candidate))),
  );
  return kinds.has("pre-connect") && !kinds.has("ambiguous");
}

export async function requestA2aPeer(params: {
  peer: ReturnType<typeof resolveA2aOutboundPeer>;
  method: "SendMessage" | "GetTask";
  rpcParams: unknown;
  beforeRequest?: () => void;
  report?: RejectedSendReport;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ result: unknown; correlated: boolean }> {
  const { peer } = params;
  const reading = params.method === "GetTask";
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (peer.outboundToken) {
    headers.authorization = `Bearer ${peer.outboundToken}`;
  }

  const request: { jsonrpc: string; id: string; method: string; params: unknown } = {
    jsonrpc: "2.0",
    id: randomUUID(),
    method: params.method,
    params: params.rpcParams,
  };
  const timeoutMs = params.timeoutMs ?? A2A_OUTBOUND_TIMEOUT_MS;
  const signal = params.signal ?? AbortSignal.timeout(timeoutMs);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let dispatched = false;
    const { response, release } = await fetchWithSsrFGuard({
      url: peer.url,
      timeoutMs,
      signal,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(peer.url),
      auditContext: reading ? "a2a.outbound_read" : "a2a.outbound_send",
      maxRedirects: 0,
      beforeRequest: () => {
        params.beforeRequest?.();
        dispatched = true;
      },
      init: {
        method: "POST",
        headers: request.method === "GetTask" ? { ...headers, "A2A-Version": "1.0" } : headers,
        body: JSON.stringify(request),
      },
    }).catch((error: unknown) => {
      if (dispatched && !neverConnected(error)) {
        params.report?.onUnreadResult();
      }
      throw error;
    });
    let releaseInBackground = false;
    try {
      if (!response.ok) {
        if (params.report) {
          releaseInBackground = true;
          params.report.onPendingErrorBody(
            reconcileHttpError({ response, release, timeoutMs, report: params.report }),
          );
        }
        const message = `outbound A2A request to peer ${peer.name} failed (HTTP ${response.status})`;
        throw reading
          ? new A2aPeerReadError(message, [408, 429, 500, 502, 503, 504].includes(response.status))
          : new Error(message);
      }

      const label = `peer ${peer.name} A2A response`;
      const bytes = await readResponseWithLimit(
        response,
        reading ? A2A_TASK_READ_MAX_BYTES : A2A_SEND_RESPONSE_MAX_BYTES,
        {
          chunkTimeoutMs: timeoutMs,
          onIdleTimeout: () => new Error(`${label}: response body stalled for ${timeoutMs}ms`),
          onOverflow: ({ maxBytes }) =>
            new Error(`${label}: JSON response exceeds ${maxBytes} bytes`),
        },
      ).catch((error: unknown) => {
        params.report?.onUnreadResult();
        throw error;
      });
      const body = await readProviderJsonResponse(new Response(new Uint8Array(bytes)), label, {
        requestHeaders: headers,
      });
      const parsed = A2aOutboundResponseSchema.safeParse(body);
      if (!parsed.success) {
        params.report?.onRejectedResult(reportedResult(body));
        throw new Error(`peer ${peer.name} returned an invalid A2A JSON-RPC response`);
      }

      const { id, error, result } = parsed.data;
      const correlated = id === request.id;
      const unsupported =
        (error?.code === -32601 || (reading && error?.code === -32009)) &&
        result === undefined &&
        (correlated || id === undefined || id === null);
      if (attempt === 0 && unsupported) {
        request.method = reading ? "tasks/get" : "message/send";
        continue;
      }
      if (reading && !correlated) {
        throw new Error(`peer ${peer.name} returned an uncorrelated A2A JSON-RPC response`);
      }

      if (error) {
        if (reading) {
          throw taskReadRejection(error);
        }
        params.report?.onRejectedResult(result);
        const detail = redactProviderResponseErrorText(error.message, headers);
        throw new Error(`outbound A2A request to peer ${peer.name} failed: ${detail}`);
      }

      if (!result) {
        throw new Error(`peer ${peer.name} returned an A2A response without a result`);
      }

      return { result, correlated };
    } finally {
      if (!releaseInBackground) {
        await release();
      }
    }
  }

  throw new Error(`outbound A2A request to peer ${peer.name} exhausted its compatibility retry`);
}

type A2aTextSend = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
  text: string;
  assertDirectAdapterHandoff?: () => void;
  sendId?: unknown;
};

type A2aSentText = {
  to: string;
  messageId: string;
  taskId?: string;
  contextId?: string;
  readId?: string;
};

export async function sendA2aChannelText(params: A2aTextSend): Promise<A2aSentText> {
  const peer = resolveA2aOutboundPeer(params);
  let errorBody: Promise<void> | undefined;
  const sent = sendTextToPeer(params, peer, (reconciled) => {
    errorBody = reconciled;
  });
  trackPeerReport(
    peer.scope,
    sent.then(
      () => undefined,
      () => errorBody,
    ),
  );
  return await sent;
}

async function sendTextToPeer(
  params: A2aTextSend,
  peer: ReturnType<typeof resolveA2aOutboundPeer>,
  onPendingErrorBody: RejectedSendReport["onPendingErrorBody"],
): Promise<A2aSentText> {
  const messageId = randomUUID();
  const sentContextId = `ctx-oc-${peer.name}`;
  const generation = currentReceiptGeneration();
  const send = startTaskSend(params.sendId);
  const { result, correlated } = await requestA2aPeer({
    peer,
    method: "SendMessage",
    rpcParams: {
      message: {
        messageId,
        role: "ROLE_USER",
        contextId: sentContextId,
        parts: [{ text: params.text }],
      },
      configuration: { returnImmediately: true },
    },
    beforeRequest: params.assertDirectAdapterHandoff,
    report: {
      onRejectedResult: (rejected) => {
        const taskId = A2aSendResultSchema.safeParse(rejected).data?.task?.id;
        if (taskId) {
          revokeTaskReceipts(peer.scope, taskId);
        }
      },
      onUnreadResult: () => revokePeerReceipts(peer.scope),
      onPendingErrorBody,
    },
  }).catch((error: unknown) => {
    finishTaskSend(send);
    throw error;
  });
  const owner = finishTaskSend(send);
  const accepted = A2aSendResultSchema.safeParse(result);
  if (!accepted.success) {
    throw new Error(`peer ${peer.name} returned an invalid A2A JSON-RPC response`);
  }

  const task = accepted.data.task;
  const contextId = task?.contextId === undefined ? sentContextId : task.contextId;
  const storableContextId = isStorablePeerId(contextId) ? contextId : undefined;
  let readId: string | undefined;
  const taskId = task?.id;
  if (isStorablePeerId(taskId) && correlated && storableContextId) {
    readId = issueTaskReadId({
      peerScope: peer.scope,
      taskId,
      contextId: storableContextId,
      owner,
      generation,
    });
  } else if (taskId) {
    revokeTaskReceipts(peer.scope, taskId);
  }
  return {
    to: params.to,
    messageId: taskId || messageId,
    ...(correlated && taskId ? { taskId } : {}),
    ...(storableContextId ? { contextId: storableContextId } : {}),
    ...(readId ? { readId } : {}),
  };
}
