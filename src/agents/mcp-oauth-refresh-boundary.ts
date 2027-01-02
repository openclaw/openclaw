import { randomUUID } from "node:crypto";
import type { FetchLike, OAuthTokens } from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isProvenDeliveryNotSentError } from "../infra/delivery-recovery.shared.js";
import { readResponseWithLimit } from "../infra/http-response-body.js";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
  readOAuthRefreshErrorReason,
} from "../shared/oauth-refresh-outcome.js";
import { trackMcpHttpRequest } from "./mcp-http-request-progress.js";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import {
  mcpOAuthRefreshScopeRejectedError,
  resolveMcpOAuthRefreshScope,
} from "./mcp-oauth-scope-limit.js";
import { retireUnresolvedMcpOAuthRefresh } from "./mcp-oauth-store.authorization.js";
import { mutateMcpOAuthStore, readMcpOAuthStore } from "./mcp-oauth-store.js";
import type { McpOAuthScopeLimit } from "./mcp-oauth-store.types.js";

export function createMcpOAuthRefreshBoundary(
  options: Parameters<typeof mutateMcpOAuthStore>[0],
  identity: McpOAuthIdentity,
  scopeLimit: McpOAuthScopeLimit | undefined,
  assertCurrent?: () => void,
) {
  const id = randomUUID();
  let claimed = false;
  let dispatched = false;
  let requestedScope: string | undefined;
  let reportedScope: string | undefined;
  let pendingAuthorizationId: string | undefined;
  let failure: Error | undefined;
  const unknown = (cause?: unknown) =>
    createOAuthRefreshError(
      "MCP OAuth refresh outcome is uncertain; sign in again.",
      { version: 1, phase: "after-token-response", outcome: "unknown" },
      { cause },
    );
  const check = async () => {
    assertCurrent?.();
    await options.lease.assertOwned();
    assertCurrent?.();
  };
  return {
    get claim() {
      return claimed ? id : undefined;
    },
    get requestedScope() {
      return requestedScope;
    },
    get reportedScope() {
      return reportedScope;
    },
    tokensSaved() {
      pendingAuthorizationId = undefined;
    },
    assertTokens(tokens: OAuthTokens) {
      if (!dispatched) {
        return;
      }
      if (
        !tokens.access_token.trim() ||
        (tokens.refresh_token !== undefined && !tokens.refresh_token.trim()) ||
        (tokens.expires_in !== undefined &&
          (!Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0))
      ) {
        throw unknown();
      }
    },
    assertCanInvalidate() {
      if (claimed) {
        throw failure ?? unknown();
      }
    },
    wrap(fetchFn: FetchLike): FetchLike {
      return async (url, init) => {
        const form =
          init?.body instanceof URLSearchParams
            ? init.body
            : typeof init?.body === "string"
              ? new URLSearchParams(init.body)
              : undefined;
        if (init?.method?.toUpperCase() !== "POST" || form?.get("grant_type") !== "refresh_token") {
          return await fetchFn(url, init);
        }
        let responseFailure: Error | undefined;
        try {
          if (claimed) {
            throw unknown();
          }
          await check();
          try {
            const result = await mutateMcpOAuthStore(
              options,
              { kind: "beginRefresh", claim: id, refreshToken: form.get("refresh_token") ?? "" },
              assertCurrent ? { assertCurrent } : undefined,
            );
            claimed = result.applied && result.store.refreshClaim === id;
            if (!claimed) {
              throw unknown();
            }
            pendingAuthorizationId = result.store.authorizationId;
            if (scopeLimit) {
              const expected = resolveMcpOAuthRefreshScope(scopeLimit, result.store.tokens?.scope);
              if (!expected || form.get("scope") !== expected) {
                throw new Error("MCP OAuth refresh scope does not match the saved sign-in.");
              }
              requestedScope = expected;
            }
          } catch (error) {
            await check();
            const current = await readMcpOAuthStore(options.storeKey, options.context);
            await check();
            claimed = current.refreshClaim === id;
            throw error;
          }
          await check();
          const signal = AbortSignal.any([
            options.lease.signal,
            AbortSignal.timeout(30_000),
            ...(init?.signal ? [init.signal] : []),
          ]);
          signal.throwIfAborted();
          const request = trackMcpHttpRequest({ ...init, signal });
          let response: Response;
          try {
            response = await fetchFn(url, request.init);
          } catch (error) {
            dispatched =
              request.progress.receivedResponse === true ||
              (request.progress.started !== false && !isProvenDeliveryNotSentError(error));
            throw error;
          }
          dispatched = true;
          const bytes = await readResponseWithLimit(response, 262_144, { signal });
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          const payload: unknown = JSON.parse(text);
          const reason = readOAuthRefreshErrorReason(payload);
          if (!response.ok || reason) {
            const rejected = createOAuthRefreshResponseError(
              "MCP OAuth refresh",
              response.status,
              payload,
            );
            responseFailure =
              scopeLimit && reason === "invalid_scope"
                ? mcpOAuthRefreshScopeRejectedError(identity, requestedScope, rejected)
                : rejected;
            throw responseFailure;
          }
          reportedScope =
            isRecord(payload) && typeof payload.scope === "string" ? payload.scope : undefined;
          return new Response(text, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        } catch (error) {
          failure = dispatched
            ? (responseFailure ?? unknown(error))
            : createOAuthRefreshError(
                "MCP OAuth refresh did not start.",
                {
                  version: 1,
                  phase: "before-dispatch",
                  outcome: "not-attempted",
                  recovery: { kind: "later", evidence: "dispatch-not-started" },
                },
                { cause: error },
              );
          throw failure;
        }
      };
    },
    async finish({ redirected = false }: { redirected?: boolean } = {}) {
      if (dispatched && pendingAuthorizationId) {
        retireUnresolvedMcpOAuthRefresh(
          options.context.admission,
          options.storeKey,
          pendingAuthorizationId,
        );
      }
      if (claimed && !dispatched) {
        await mutateMcpOAuthStore(
          options,
          { kind: "restoreRefresh", claim: id },
          assertCurrent ? { assertCurrent } : undefined,
        );
      }
      if (failure && !redirected) {
        throw failure;
      }
    },
  };
}

export type McpOAuthRefreshBoundary = ReturnType<typeof createMcpOAuthRefreshBoundary>;
