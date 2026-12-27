import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import {
  joinCode,
  nodeScopeDigest,
  proveJoin,
  type JoinProof,
  type NodeDescription,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { readResponseWithLimit } from "../infra/http-body.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { NodeDiscoveryError, OpenClawIdNodeRemovedError } from "./openclaw-id-discovery.js";
import { parseNodeDiscoveryOrigin } from "./openclaw-id-target.js";
import { loadNodeV2Identity } from "./openclaw-id-v2-identity.js";
import { verifyNodeV2Route } from "./openclaw-id-v2-route.js";
import { isNodeRequestId, type NodeV2Link, type NodeV2Target } from "./openclaw-id-v2-target.js";

async function request(
  origin: string,
  path: string,
  signal: AbortSignal,
  body?: JoinProof,
): Promise<unknown> {
  signal.throwIfAborted();
  const { hostname, protocol } = new URL(origin);
  try {
    const { response, release } = await fetchWithSsrFGuard({
      url: new URL(path, origin).href,
      auditContext: "node-openclaw-id-v2",
      signal,
      timeoutMs: resolveTimeoutMs("node-host.openclaw-id-v2-enrollment", 15_000),
      maxRedirects: 0,
      requireHttps: protocol === "https:",
      policy: { hostnameAllowlist: [hostname], allowPrivateNetwork: protocol === "http:" },
      capture: false,
      init: body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : { method: "GET" },
    });
    try {
      if (!response.ok) {
        if ([403, 404, 410].includes(response.status)) {
          throw new OpenClawIdNodeRemovedError();
        }
        if (response.status === 429 || response.status >= 500) {
          const retry = Number(response.headers.get("retry-after"));
          throw new NodeDiscoveryError(
            response.status === 429 ? "rate_limited" : "unavailable",
            Number.isSafeInteger(retry) && retry > 0 ? Math.min(retry, 86400) * 1000 : 0,
          );
        }
        throw new NodeDiscoveryError("request_refused");
      }
      const buffer = await readResponseWithLimit(response, 1024 * 1024, { signal });
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    } finally {
      await release();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof NodeDiscoveryError || error instanceof OpenClawIdNodeRemovedError) {
      throw error;
    }
    throw new NodeDiscoveryError("unavailable");
  }
}

async function routing(
  hostname: string,
  discovery: string | undefined,
  relay: string | undefined,
  signal: AbortSignal,
) {
  let discoveryUrl = discovery;
  let relayUrl = relay;
  if (!discoveryUrl || !relayUrl) {
    const config = await request(`https://${hostname}`, "/_loader/config.json", signal);
    if (!isRecord(config)) {
      throw new Error("Invalid OpenClaw ID loader configuration");
    }
    discoveryUrl ??= parseNodeDiscoveryOrigin(config.discoveryUrl);
    relayUrl ??= parseNodeDiscoveryOrigin(
      Array.isArray(config.relayOrigins) ? config.relayOrigins[0] : undefined,
    );
  }
  return {
    discoveryUrl: parseNodeDiscoveryOrigin(discoveryUrl),
    relayUrl: new URL(parseNodeDiscoveryOrigin(relayUrl)).href,
  };
}

export async function refreshNodeV2Route(target: NodeV2Target, signal: AbortSignal) {
  registerSecretValueForRedaction(target.requestId);
  const raw = await request(
    target.discoveryUrl,
    `/v2/claws/${encodeURIComponent(target.clawId)}/node-route/${encodeURIComponent(target.requestId)}`,
    signal,
  );
  return verifyNodeV2Route(raw, target);
}

export async function enrollNodeV2(params: {
  link: NodeV2Link;
  discoveryUrl?: string;
  relayUrl?: string;
  description: NodeDescription;
  stateDir?: string;
  signal?: AbortSignal;
  log: (message: string) => void;
}): Promise<NodeV2Target> {
  const { secret, ...pin } = params.link;
  registerSecretValueForRedaction(secret);
  const deadline = AbortSignal.timeout(
    resolveTimeoutMs("node-host.openclaw-id-v2-enrollment.enroll-node-v2", 7 * 24 * 60 * 60 * 1000),
  );
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  try {
    const origins = await routing(pin.hostname, params.discoveryUrl, params.relayUrl, signal);
    const identity = await loadNodeV2Identity(pin, params.stateDir);
    const { clawId, generation, bindingDigest, inviteId } = pin;
    const { peerKey, keys, nodeKeyId } = identity;
    const proof = await proveJoin(
      {
        clawId,
        generation,
        bindingDigest,
        inviteId,
        peerKey,
        keys,
        target: { role: "node", description: params.description },
      },
      secret,
      identity.sign,
    );
    const scopeDigest = await nodeScopeDigest(params.description);
    const path = `/v2/claws/${encodeURIComponent(clawId)}/join-requests`;
    const submitted = await request(origins.discoveryUrl, path, signal, proof);
    if (!isRecord(submitted) || !isNodeRequestId(submitted.requestId)) {
      throw new Error("Invalid OpenClaw ID join response");
    }
    const { requestId } = submitted;
    registerSecretValueForRedaction(requestId);
    params.log(`Waiting for approval from ${pin.hostname}… code ${await joinCode(proof.request)}`);
    let backoff = 1000;
    for (;;) {
      let wait = backoff;
      try {
        const raw = await request(
          origins.discoveryUrl,
          `${path}/${encodeURIComponent(requestId)}`,
          signal,
        );
        if (!isRecord(raw)) {
          throw new Error("Invalid OpenClaw ID join status");
        }
        if (raw.result !== undefined) {
          const { route, grantId } = await verifyNodeV2Route(raw, { ...pin, scopeDigest });
          signal.throwIfAborted();
          return {
            v: 2,
            ...pin,
            ...origins,
            requestId,
            grantId,
            scopeDigest,
            nodeKeyId,
            peerKey,
            route: route.checkpoint,
          };
        }
      } catch (error) {
        if (
          !(error instanceof NodeDiscoveryError) ||
          !["rate_limited", "unavailable"].includes(error.code)
        ) {
          throw error;
        }
        wait = Math.max(wait, error.retryAfterMs);
      }
      await sleepWithAbort(wait, signal);
      backoff = Math.min(backoff * 2, 15_000);
    }
  } catch (error) {
    if (params.signal?.aborted) {
      throw new Error("Node enrollment cancelled.", { cause: error });
    }
    if (deadline.aborted || error instanceof OpenClawIdNodeRemovedError) {
      throw new Error(
        "Node invitation expired, was denied, or was already used; request a new link from the owner.",
        { cause: error },
      );
    }
    throw error;
  }
}
