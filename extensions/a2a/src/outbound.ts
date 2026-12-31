import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { z } from "zod";
import { resolveA2aChannelAccount } from "./accounts.js";

const A2A_OUTBOUND_TIMEOUT_MS = 30_000;

const peerId = z
  .string()
  .trim()
  .min(1)
  .refine((id) => id !== "unknown" && id !== "suppressed");
const A2aAcknowledgementSchema = z.union([
  z.object({ task: z.object({ id: peerId }) }),
  z.object({ message: z.object({ messageId: peerId }) }),
  z.object({ kind: z.literal("task"), id: peerId }),
  z.object({ kind: z.literal("message"), messageId: peerId }),
]);

const A2aOutboundResponseSchema = z.object({
  error: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
  result: z
    .looseObject({
      task: z
        .object({
          id: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

export async function sendA2aChannelText(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
  text: string;
  assertDirectAdapterHandoff?: () => void;
}): Promise<{ to: string; messageId: string; meta?: { deliveryUnconfirmed: true } }> {
  const account = resolveA2aChannelAccount({
    cfg: params.cfg,
    accountId: params.accountId,
  });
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

  const messageId = randomUUID();
  const requestId = randomUUID();
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (peer.outboundToken) {
    headers.authorization = `Bearer ${peer.outboundToken}`;
  }

  const request = {
    jsonrpc: "2.0",
    id: requestId,
    method: "SendMessage",
    params: {
      message: {
        messageId,
        role: "ROLE_USER",
        contextId: `ctx-oc-${peerName}`,
        parts: [{ text: params.text }],
      },
      configuration: { returnImmediately: true },
    },
  };
  const signal = AbortSignal.timeout(A2A_OUTBOUND_TIMEOUT_MS);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { response, release } = await fetchWithSsrFGuard({
      url: peer.url,
      timeoutMs: A2A_OUTBOUND_TIMEOUT_MS,
      signal,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(peer.url),
      auditContext: "a2a.outbound_send",
      maxRedirects: 0,
      beforeRequest: params.assertDirectAdapterHandoff,
      init: {
        method: "POST",
        headers,
        body: JSON.stringify(request),
      },
    });
    try {
      if (!response.ok) {
        throw new Error(
          `outbound A2A request to peer ${peerName} failed (HTTP ${response.status})`,
        );
      }

      const parsed = A2aOutboundResponseSchema.safeParse(
        await readProviderJsonResponse(response, `peer ${peerName} A2A response`, {
          requestHeaders: headers,
        }),
      );
      if (!parsed.success) {
        throw new Error(`peer ${peerName} returned an invalid A2A JSON-RPC response`);
      }

      if (parsed.data.error) {
        if (attempt === 0 && parsed.data.error.code === -32601) {
          request.method = "message/send";
          continue;
        }
        throw new Error(
          `outbound A2A request to peer ${peerName} failed: ${parsed.data.error.message}`,
        );
      }

      if (!parsed.data.result) {
        throw new Error(`peer ${peerName} returned an A2A response without a result`);
      }

      const result = parsed.data.result;
      return {
        to: params.to,
        messageId: result.task?.id ?? messageId,
        ...(A2aAcknowledgementSchema.safeParse(result).success
          ? {}
          : { meta: { deliveryUnconfirmed: true } }),
      };
    } finally {
      await release();
    }
  }

  throw new Error(`outbound A2A request to peer ${peerName} exhausted its compatibility retry`);
}
