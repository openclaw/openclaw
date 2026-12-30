import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import {
  readProviderJsonResponse,
  redactProviderResponseErrorText,
} from "openclaw/plugin-sdk/provider-http";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { z } from "zod";
import { DEFAULT_ACCOUNT_ID, resolveA2aChannelAccount } from "./accounts.js";
import {
  type TaskReceipt,
  a2aPeerScope,
  currentReceiptGeneration,
  isStorableContextId,
  recordAcceptedSend,
} from "./task-receipts.js";

export class A2aPeerReadError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

const A2A_OUTBOUND_TIMEOUT_MS = 30_000;
const A2A_CARD_TIMEOUT_MS = 1_000;
const A2A_CARD_MAX_BYTES = 64 * 1024;

const A2aAgentCardSchema = z.object({
  supportedInterfaces: z.array(
    z.object({ url: z.string(), protocolBinding: z.string(), protocolVersion: z.string() }),
  ),
});

const A2aLegacyAgentCardSchema = z.object({
  protocolVersion: z.enum(["0.3", "0.3.0"]),
  url: z.string(),
  preferredTransport: z.string().default("JSONRPC"),
  additionalInterfaces: z.array(z.object({ url: z.string(), transport: z.string() })).optional(),
  supportedInterfaces: z.never().optional(),
});

async function discoverPeerProtocol(
  url: string,
  signal: AbortSignal,
  assertCurrent?: () => void,
): Promise<"legacy" | "modern" | "unknown"> {
  const endpoint = URL.parse(url);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol)) {
    return "unknown";
  }
  const discoverySignal = AbortSignal.any([signal, AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)]);
  let checkingAuthority = false;
  try {
    const { response, release } = await fetchWithSsrFGuard({
      url: new URL("/.well-known/agent-card.json", endpoint.origin).href,
      timeoutMs: A2A_CARD_TIMEOUT_MS,
      signal: discoverySignal,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(url),
      auditContext: "a2a.outbound_agent_card",
      capture: false,
      maxRedirects: 0,
      beforeRequest: () => {
        checkingAuthority = true;
        assertCurrent?.();
        checkingAuthority = false;
      },
      init: { method: "GET", credentials: "omit" },
    });
    try {
      if (!response.ok) {
        return "unknown";
      }
      const raw = await readProviderJsonResponse(response, "A2A Agent Card", {
        maxBytes: A2A_CARD_MAX_BYTES,
        signal: discoverySignal,
      });
      const modern = A2aAgentCardSchema.safeParse(raw);
      if (modern.success) {
        const bindings = modern.data.supportedInterfaces.filter(
          (entry) =>
            entry.protocolBinding === "JSONRPC" && URL.parse(entry.url)?.href === endpoint.href,
        );
        if (bindings.some((entry) => entry.protocolVersion === "1.0")) {
          return "modern";
        }
        return bindings.some((entry) => entry.protocolVersion === "0.3") ? "legacy" : "unknown";
      }
      const card = A2aLegacyAgentCardSchema.safeParse(raw);
      if (!card.success) {
        return "unknown";
      }
      const matches =
        (card.data.preferredTransport === "JSONRPC" &&
          URL.parse(card.data.url)?.href === endpoint.href) ||
        (card.data.additionalInterfaces?.some(
          (entry) => entry.transport === "JSONRPC" && URL.parse(entry.url)?.href === endpoint.href,
        ) ??
          false);
      return matches ? "legacy" : "unknown";
    } finally {
      await release();
    }
  } catch (error) {
    if (checkingAuthority || signal.aborted) {
      throw error;
    }
    return "unknown";
  }
}

const A2aOutboundResponseSchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
  result: z.unknown().optional(),
});

const A2aTaskReferenceSchema = z.object({
  id: z.string().optional(),
  // Optional receipt metadata cannot undo a confirmed send.
  contextId: z.unknown().optional(),
});
const A2aSendResultSchema = z.union([
  A2aTaskReferenceSchema.extend({ kind: z.literal("task"), id: z.string() }).transform((task) => ({
    task,
  })),
  z
    .object({ kind: z.string().optional(), task: A2aTaskReferenceSchema.optional() })
    .refine((result) => result.kind !== "task"),
]);
// Rejection must still revoke a reported ID even when unrelated task fields are malformed.
const A2aReportedTaskIdSchema = z.union([
  z.object({ kind: z.literal("task"), id: z.string().optional() }).transform((task) => task.id),
  z
    .object({ task: z.object({ id: z.string().optional() }).optional() })
    .transform((r) => r.task?.id),
]);

function revokeReportedTask(peerScope: string, result: unknown, generation: number): void {
  const reported = A2aReportedTaskIdSchema.safeParse(result);
  if (reported.success) {
    recordAcceptedSend({
      peerScope,
      taskId: reported.data,
      source: undefined,
      contextId: undefined,
      protocolVersion: undefined,
      generation,
    });
  }
}

type A2aOutboundSendParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
  text: string;
  assertDirectAdapterHandoff?: () => void;
  /** Host-resolved agent/session incarnation; absent for the plain outbound adapter. */
  receiptSource?: string;
};

export function resolveA2aOutboundPeer(
  params: Pick<A2aOutboundSendParams, "cfg" | "accountId" | "to">,
) {
  const account = resolveA2aChannelAccount({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  if (!account.enabled || account.accountId !== DEFAULT_ACCOUNT_ID) {
    throw new Error("A2A outbound tasks require the enabled default account");
  }
  const peerName = params.to.replace(/^a2a:/i, "").trim();
  const peer = account.config.peers?.[peerName];
  if (!peer?.url) {
    throw new PlatformMessageNotDispatchedError(
      `peer ${peerName} has no url configured for outbound A2A`,
      { cause: undefined, retryable: false },
    );
  }
  if (account.unresolvedOutboundPeers.includes(peerName)) {
    throw new PlatformMessageNotDispatchedError(
      `peer ${peerName} outboundToken reference did not resolve; set the variable and reload before sending`,
      { cause: undefined, retryable: false },
    );
  }

  return { accountId: account.accountId, peerName, peer: { ...peer, url: peer.url } };
}

export async function requestA2aPeer(
  params: Pick<A2aOutboundSendParams, "cfg" | "accountId" | "to"> & {
    method: "SendMessage" | "GetTask";
    rpcParams: unknown;
    legacyRpcParams?: (options: { discoveryUnavailable: boolean }) => unknown;
    assertCurrent?: () => void;
    resolvedPeer?: ReturnType<typeof resolveA2aOutboundPeer>;
    receiptGeneration?: number;
    receiptProtocolVersion?: TaskReceipt["protocolVersion"];
  },
): Promise<{
  result: unknown;
  correlated: boolean;
  protocolVersion: TaskReceipt["protocolVersion"];
}> {
  const { accountId, peerName, peer } = params.resolvedPeer ?? resolveA2aOutboundPeer(params);
  const scope = a2aPeerScope({
    accountId,
    peerName,
    url: peer.url,
    outboundToken: peer.outboundToken,
  });
  const generation = params.receiptGeneration ?? currentReceiptGeneration();
  const signal = AbortSignal.timeout(A2A_OUTBOUND_TIMEOUT_MS);
  // Only an admitted read can inherit a successful send's dialect. A pin wins
  // even when the operator changed it after the task was accepted.
  const pin = peer.outboundProtocolVersion;
  const selected = pin ?? (params.method === "GetTask" ? params.receiptProtocolVersion : undefined);
  const discovery =
    selected === undefined
      ? await discoverPeerProtocol(peer.url, signal, params.assertCurrent)
      : undefined;
  // Preserve the released 1.0 first-send policy when discovery is inconclusive.
  let protocolVersion: TaskReceipt["protocolVersion"] =
    selected ?? (discovery === "legacy" ? "0.3" : "1.0");
  const legacyMethod = params.method === "SendMessage" ? "message/send" : "tasks/get";
  let requestId = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const useLegacy = protocolVersion === "0.3";
    const canRetryProtocol = pin === undefined && attempt === 0 && !useLegacy;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "A2A-Version": protocolVersion,
    };
    if (peer.outboundToken) {
      headers.authorization = `Bearer ${peer.outboundToken}`;
    }
    const request = {
      jsonrpc: "2.0",
      id: requestId,
      method: useLegacy ? legacyMethod : params.method,
      params: useLegacy
        ? (params.legacyRpcParams?.({ discoveryUnavailable: discovery === "unknown" }) ??
          params.rpcParams)
        : params.rpcParams,
    };
    const { response, release } = await fetchWithSsrFGuard({
      url: peer.url,
      timeoutMs: A2A_OUTBOUND_TIMEOUT_MS,
      signal,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(peer.url),
      auditContext: params.method === "SendMessage" ? "a2a.outbound_send" : "a2a.outbound_read",
      maxRedirects: 0,
      beforeRequest: params.assertCurrent,
      init: {
        method: "POST",
        headers: { ...headers },
        body: JSON.stringify(request),
      },
    });
    try {
      if (!response.ok && response.status !== 400) {
        const message = `outbound A2A request to peer ${peerName} failed (HTTP ${response.status})`;
        if (params.method === "GetTask") {
          throw new A2aPeerReadError(
            message,
            [408, 429, 500, 502, 503, 504].includes(response.status),
          );
        }
        throw new Error(message);
      }

      const raw = await readProviderJsonResponse(response, `peer ${peerName} A2A response`, {
        requestHeaders: headers,
        ...(params.method === "GetTask" ? { maxBytes: 1024 * 1024 } : {}),
      });
      const parsed = A2aOutboundResponseSchema.safeParse(raw);
      // A version rejection may use HTTP 400. Only a correlated JSON-RPC rejection
      // proves the first send was not accepted, so never retry an ambiguous failure.
      if (
        !response.ok &&
        !(
          canRetryProtocol &&
          parsed.success &&
          parsed.data.jsonrpc === "2.0" &&
          parsed.data.id === request.id &&
          parsed.data.error?.code === -32009 &&
          !Object.hasOwn(parsed.data, "result")
        )
      ) {
        if (params.method === "SendMessage") {
          const envelope = z.object({ result: z.unknown().optional() }).safeParse(raw);
          if (envelope.success) {
            revokeReportedTask(scope, envelope.data.result, generation);
          }
        }
        throw new Error(
          `outbound A2A request to peer ${peerName} failed (HTTP ${response.status})`,
        );
      }
      if (!parsed.success || (parsed.data.error && Object.hasOwn(parsed.data, "result"))) {
        const envelope = z.object({ result: z.unknown().optional() }).safeParse(raw);
        if (params.method === "SendMessage" && envelope.success) {
          revokeReportedTask(scope, envelope.data.result, generation);
        }
        throw new Error(`peer ${peerName} returned an invalid A2A JSON-RPC response`);
      }

      const responseId = parsed.data.id ?? undefined;
      const correlated = parsed.data.jsonrpc === "2.0" && responseId === request.id;
      if (
        params.method === "SendMessage" &&
        responseId !== undefined &&
        responseId !== request.id
      ) {
        revokeReportedTask(scope, parsed.data.result, generation);
        throw new Error(`peer ${peerName} returned an A2A response with a mismatched request ID`);
      }
      if (params.method === "GetTask" && !correlated) {
        throw new Error(`peer ${peerName} returned an uncorrelated A2A JSON-RPC response`);
      }

      if (parsed.data.error) {
        const methodMissing = parsed.data.error.code === -32601;
        if (
          canRetryProtocol &&
          (methodMissing || (parsed.data.error.code === -32009 && correlated))
        ) {
          protocolVersion = "0.3";
          if (params.method === "SendMessage") {
            requestId = randomUUID();
          }
          continue;
        }
        if (params.method === "GetTask") {
          const { code, message, data } = parsed.data.error;
          const throttleData = z.object({ reason: z.literal("rate_limited") }).safeParse(data);
          const rateLimited =
            code === -32000 &&
            (throttleData.success || (data === undefined && message === "Peer is rate limited"));
          const reason = rateLimited
            ? "A2A task read rate limited; wait for the peer's limit to clear"
            : code === -32001
              ? "A2A task is unavailable from the peer"
              : "A2A task read rejected";
          throw new A2aPeerReadError(`${reason} (JSON-RPC error ${code})`, rateLimited);
        }
        const detail = redactProviderResponseErrorText(parsed.data.error.message, headers);
        const hint =
          !pin && [-32601, -32009].includes(parsed.data.error.code)
            ? " Check the task status before sending again. For future sends, set channels.a2a.peers.<name>.outboundProtocolVersion to the peer's supported version."
            : "";
        throw new Error(`outbound A2A request to peer ${peerName} failed: ${detail}${hint}`);
      }

      if (!Object.hasOwn(parsed.data, "result")) {
        throw new Error(`peer ${peerName} returned an A2A response without a result`);
      }

      return { result: parsed.data.result, correlated, protocolVersion };
    } finally {
      await release();
    }
  }

  throw new Error(`outbound A2A request to peer ${peerName} exhausted its compatibility retry`);
}

export async function sendA2aChannelText(params: A2aOutboundSendParams): Promise<{
  to: string;
  messageId: string;
  taskId?: string;
  reportedTaskId?: string;
  contextId?: string;
  readAvailable: boolean;
}> {
  const messageId = randomUUID();
  const resolvedPeer = resolveA2aOutboundPeer(params);
  const { accountId, peerName, peer } = resolvedPeer;
  const contextId = `ctx-oc-${peerName}`;
  const generation = currentReceiptGeneration();
  const response = await requestA2aPeer({
    ...params,
    method: "SendMessage",
    rpcParams: {
      message: { messageId, role: "ROLE_USER", contextId, parts: [{ text: params.text }] },
      configuration: { returnImmediately: true },
    },
    legacyRpcParams: ({ discoveryUnavailable }) => ({
      message: {
        messageId,
        kind: "message",
        role: "user",
        contextId,
        parts: [{ kind: "text", text: params.text }],
      },
      // Older OpenClaw accepts message/send but waits unless returnImmediately
      // is true. Only the unknown-peer envelope needs both nonblocking hints.
      configuration: {
        blocking: false,
        ...(discoveryUnavailable ? { returnImmediately: true } : {}),
      },
    }),
    resolvedPeer,
    receiptGeneration: generation,
    assertCurrent: params.assertDirectAdapterHandoff,
  });
  const result = A2aSendResultSchema.safeParse(response.result);
  if (!result.success) {
    revokeReportedTask(
      a2aPeerScope({ accountId, peerName, url: peer.url, outboundToken: peer.outboundToken }),
      response.result,
      generation,
    );
    throw new Error("peer returned an invalid A2A SendMessage result");
  }
  // Preserve legacy send receipts, but only a correlated response can grant task reads.
  const taskId = response.correlated ? result.data.task?.id : undefined;
  // Only an absent context can use the sent value. Never replace an invalid peer
  // value with a local context that could incorrectly grant a read.
  const peerContext = result.data.task?.contextId;
  const candidateContext = peerContext === undefined ? contextId : peerContext;
  const acceptedContext = isStorableContextId(candidateContext) ? candidateContext : undefined;
  // Settle every accepted send exactly once in the operation that owns peer resolution.
  // Uncorrelated or receiptless sends can revoke an old receipt, but cannot grant one.
  const readAvailable = recordAcceptedSend({
    peerScope: a2aPeerScope({
      accountId,
      peerName,
      url: peer.url,
      outboundToken: peer.outboundToken,
    }),
    taskId: result.data.task?.id,
    protocolVersion: response.protocolVersion,
    source: response.correlated ? params.receiptSource : undefined,
    contextId: acceptedContext,
    generation,
  });
  const reportedTaskId = result.data.task?.id;
  const normalizedTaskId = reportedTaskId?.trim().toLowerCase();
  const deliveryId =
    reportedTaskId &&
    normalizedTaskId &&
    !["unknown", "skipped", "suppressed"].includes(normalizedTaskId)
      ? reportedTaskId
      : messageId;
  return {
    to: params.to,
    messageId: deliveryId,
    taskId,
    reportedTaskId,
    ...(acceptedContext !== undefined ? { contextId: acceptedContext } : {}),
    readAvailable,
  };
}
