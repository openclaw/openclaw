import { createHash, randomBytes } from "node:crypto";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import {
  fetchWithSsrFGuard,
  GuardedFetchRedirectError,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { z } from "zod";

const publicKeySchema = z.string().regex(/^[0-9a-f]{64}$/u);
const grantSchema = z.object({
  adapterBaseUrl: z.string().max(2048),
  issuer: z.string().min(1).max(2048),
  ownerPublicKey: publicKeySchema,
  agentPublicKey: publicKeySchema,
  accessToken: z
    .string()
    .max(8192)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/u),
  expiresAt: z.number().finite().positive().optional(),
});
const assertionHeaderSchema = z.object({
  typ: z.literal("nip-fi-agent+jwt"),
  alg: z.string().min(1),
});
const assertionClaimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  sub: z.string().min(1),
  nostr_pubkey: publicKeySchema,
  nostr_owner_pubkey: publicKeySchema,
  exp: z.number().finite(),
  iat: z.number().finite().nonnegative(),
  nbf: z.number().finite().nonnegative().optional(),
});
const maxResponseBytes = 32 * 1024;
const compactAssertionPattern = /^[\w-]+\.[\w-]+\.[\w-]+$/u;

export class BuzzFederatedIdentityDeniedError extends Error {}

function readAssertion(
  payload: Record<string, unknown>,
  grant: z.infer<typeof grantSchema>,
  relay: URL,
): string {
  const token = payload.assertion;
  if (typeof token !== "string" || !compactAssertionPattern.test(token)) {
    throw new BuzzFederatedIdentityDeniedError(
      "Buzz identity adapter returned an invalid assertion.",
    );
  }
  const [header, claims] = token.split(".");
  const parsedHeader = assertionHeaderSchema.safeParse(
    safeParseJson(Buffer.from(header!, "base64url").toString("utf8")),
  );
  const parsedClaims = assertionClaimsSchema.safeParse(
    safeParseJson(Buffer.from(claims!, "base64url").toString("utf8")),
  );
  const value = parsedClaims.data;
  const now = Date.now() / 1000;
  if (
    !parsedHeader.success ||
    parsedHeader.data.alg === "none" ||
    parsedHeader.data.alg.startsWith("HS") ||
    !value ||
    value.iss !== grant.issuer ||
    value.nostr_pubkey !== grant.agentPublicKey ||
    value.nostr_owner_pubkey !== grant.ownerPublicKey ||
    ![value.aud].flat().includes(`https://${relay.host}`) ||
    value.exp <= now ||
    value.iat >= value.exp ||
    (value.nbf !== undefined && value.nbf >= value.exp) ||
    payload.expires_at !== value.exp ||
    payload.nostr_pubkey !== grant.agentPublicKey
  ) {
    throw new BuzzFederatedIdentityDeniedError(
      "Buzz identity adapter assertion does not match the configured issuer, bot, relay, or lifetime.",
    );
  }
  return token;
}

export async function requestBuzzFederatedAssertion(params: {
  agentGrant: string;
  relayUrl: string;
  secretKey: Uint8Array;
  signal?: AbortSignal;
}): Promise<{ relayUrl: string; token: string }> {
  params.signal?.throwIfAborted();
  const grant = grantSchema.safeParse(
    params.agentGrant.length <= maxResponseBytes ? safeParseJson(params.agentGrant) : undefined,
  ).data;
  if (
    !grant ||
    grant.agentPublicKey !== getPublicKey(params.secretKey) ||
    grant.ownerPublicKey === grant.agentPublicKey
  ) {
    throw new BuzzFederatedIdentityDeniedError(
      "Buzz agentGrant must contain a grant for this bot.",
    );
  }
  if (grant.expiresAt !== undefined && grant.expiresAt * 1000 <= Date.now()) {
    throw new BuzzFederatedIdentityDeniedError("Buzz agent grant expired. Renew the bot's grant.");
  }
  const adapter = URL.parse(grant.adapterBaseUrl);
  if (
    adapter?.protocol !== "https:" ||
    adapter.username ||
    adapter.password ||
    adapter.search ||
    adapter.hash
  ) {
    throw new BuzzFederatedIdentityDeniedError(
      "Buzz agentGrant requires an HTTPS adapter URL without credentials, a query, or a fragment.",
    );
  }
  const relay = URL.parse(params.relayUrl);
  if (
    relay?.protocol !== "wss:" ||
    relay.href !== `${relay.origin}/` ||
    relay.hostname.endsWith(".") ||
    relay.port === "80"
  ) {
    throw new BuzzFederatedIdentityDeniedError(
      "Buzz federated authentication requires a wss:// relay origin.",
    );
  }
  const url = `${adapter.origin}${adapter.pathname.replace(/\/+$/u, "")}/v1/nip-fi/agent-assertion`;
  const body = JSON.stringify({ relay_url: relay.origin, nostr_pubkey: grant.agentPublicKey });
  const proof = finalizeEvent(
    {
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [
        ["u", url],
        ["method", "POST"],
        ["payload", createHash("sha256").update(body).digest("hex")],
        ["nonce", randomBytes(16).toString("base64url")],
      ],
    },
    params.secretKey,
  );
  let result: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
  try {
    result = await fetchWithSsrFGuard({
      url,
      init: {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grant.accessToken}`,
          "Nostr-Authorization": `Nostr ${Buffer.from(JSON.stringify(proof)).toString("base64")}`,
          "Content-Type": "application/json",
        },
        body,
      },
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(url),
      maxRedirects: 0,
      requireHttps: true,
      timeoutMs: 15_000,
      signal: params.signal,
      capture: false,
      auditContext: "buzz.agent_assertion",
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    if (error instanceof GuardedFetchRedirectError) {
      throw new BuzzFederatedIdentityDeniedError("Buzz identity adapter redirected the request.");
    }
    // eslint-disable-next-line preserve-caught-error -- Transport causes can include the grant or proof headers.
    throw new Error("Buzz identity adapter is unavailable.");
  }
  const { response, release } = result;
  try {
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) {
        throw new BuzzFederatedIdentityDeniedError(
          "Buzz identity adapter rejected the agent grant. Renew the bot's grant.",
        );
      }
      const message = `Buzz identity adapter refused the assertion request (HTTP ${response.status}).`;
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new Error(message);
      }
      throw new BuzzFederatedIdentityDeniedError(
        `${message} Check that the adapter supports NIP-FA agent assertions and authorizes this bot, then reconnect the Buzz account.`,
      );
    }
    let payload: Record<string, unknown>;
    try {
      payload = await readProviderJsonObjectResponse(response, "Buzz agent assertion", {
        maxBytes: maxResponseBytes,
      });
    } catch {
      params.signal?.throwIfAborted();
      throw new BuzzFederatedIdentityDeniedError(
        "Buzz identity adapter returned an invalid assertion.",
      );
    }
    return { relayUrl: relay.origin, token: readAssertion(payload, grant, relay) };
  } finally {
    await release();
  }
}
