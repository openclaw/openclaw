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
  recordAcceptedSend,
} from "./task-receipts.js";

const A2A_OUTBOUND_TIMEOUT_MS = 30_000;
const A2A_CARD_TIMEOUT_MS = 1_000;
const A2A_CARD_MAX_BYTES = 64 * 1024;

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
): Promise<"legacy" | "cardless" | "default"> {
  const endpoint = URL.parse(url);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol)) {
    return "default";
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
      if (response.status === 404 || response.status === 410) {
        return "cardless";
      }
      if (!response.ok) {
        return "default";
      }
      const card = A2aLegacyAgentCardSchema.safeParse(
        await readProviderJsonResponse(response, "A2A Agent Card", {
          maxBytes: A2A_CARD_MAX_BYTES,
          signal: discoverySignal,
        }),
      );
      if (!card.success) {
        return "default";
      }
      const matches =
        (card.data.preferredTransport === "JSONRPC" &&
          URL.parse(card.data.url)?.href === endpoint.href) ||
        (card.data.additionalInterfaces?.some(
          (entry) => entry.transport === "JSONRPC" && URL.parse(entry.url)?.href === endpoint.href,
        ) ??
          false);
      return matches ? "legacy" : "default";
    } finally {
      await release();
    }
  } catch (error) {
    if (checkingAuthority || signal.aborted) {
      throw error;
    }
    return "default";
  }
}

const A2aOutboundResponseSchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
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
  contextId: z.string().optional(),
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
    legacyRpcParams?: unknown;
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
  // A missing card is not a protocol claim. Start cardless peers on the legacy
  // binding so an ID-less method rejection never requires replaying a write.
  let protocolVersion: TaskReceipt["protocolVersion"] =
    selected ?? (discovery === "cardless" || discovery === "legacy" ? "0.3" : "1.0");
  const legacyMethod = params.method === "SendMessage" ? "message/send" : "tasks/get";
  let requestId = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const useLegacy = protocolVersion === "0.3";
    const canRetryProtocol =
      pin === undefined && attempt === 0 && (!useLegacy || discovery === "cardless");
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
      params: useLegacy ? (params.legacyRpcParams ?? params.rpcParams) : params.rpcParams,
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
        throw new Error(
          `outbound A2A request to peer ${peerName} failed (HTTP ${response.status})`,
        );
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

      const correlated = parsed.data.jsonrpc === "2.0" && parsed.data.id === request.id;
      if (
        params.method === "SendMessage" &&
        parsed.data.id !== undefined &&
        parsed.data.id !== request.id
      ) {
        revokeReportedTask(scope, parsed.data.result, generation);
        throw new Error(`peer ${peerName} returned an A2A response with a mismatched request ID`);
      }
      if (params.method === "GetTask" && !correlated) {
        throw new Error(`peer ${peerName} returned an uncorrelated A2A JSON-RPC response`);
      }

      if (parsed.data.error) {
        if (canRetryProtocol && [-32601, -32009].includes(parsed.data.error.code) && correlated) {
          protocolVersion = useLegacy ? "1.0" : "0.3";
          if (params.method === "SendMessage") {
            requestId = randomUUID();
          }
          continue;
        }
        const detail =
          params.method === "GetTask"
            ? `JSON-RPC error ${parsed.data.error.code}`
            : redactProviderResponseErrorText(parsed.data.error.message, headers);
        const hint =
          params.method === "SendMessage" &&
          !pin &&
          [-32601, -32009].includes(parsed.data.error.code)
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
  contextId: string;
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
    legacyRpcParams: {
      message: {
        messageId,
        kind: "message",
        role: "user",
        contextId,
        parts: [{ kind: "text", text: params.text }],
      },
      configuration: { blocking: false },
    },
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
    contextId: result.data.task?.contextId ?? contextId,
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
    contextId: result.data.task?.contextId ?? contextId,
    readAvailable,
  };
}
