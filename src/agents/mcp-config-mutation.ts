/** Canonical configured-MCP mutations with OAuth credential lifecycle cleanup. */
import { isDeepStrictEqual } from "node:util";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { mcpConfigInternal } from "../config/mcp-config.js";
import { withMcpLifecycleLease } from "./mcp-lifecycle-lease.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

function hasOAuthAuth(server: unknown): boolean {
  return asNullableRecord(server)?.auth === "oauth";
}

function hasRequesterIdentity(server: unknown): boolean {
  return (
    hasOAuthAuth(server) &&
    asNullableRecord(asNullableRecord(server)?.oauth)?.identity === "per-requester"
  );
}

async function clearReplacedMcpOAuth(mutation: {
  name: string;
  previous?: Record<string, unknown>;
  next?: Record<string, unknown>;
}): Promise<void> {
  if (!hasOAuthAuth(mutation.previous)) {
    return;
  }
  const previous = resolveMcpTransportConfig(mutation.name, mutation.previous);
  if (previous?.kind !== "http") {
    return;
  }
  const next = hasOAuthAuth(mutation.next)
    ? resolveMcpTransportConfig(mutation.name, mutation.next)
    : undefined;
  const sameServerUrl = next?.kind === "http" && next.url === previous.url;
  const sameClient =
    sameServerUrl &&
    previous.oauth?.clientId === next.oauth?.clientId &&
    previous.oauth?.issuer === next.oauth?.issuer &&
    previous.oauth?.clientMetadataUrl === next.oauth?.clientMetadataUrl;
  const wasRequester = hasRequesterIdentity(mutation.previous);
  if (sameClient && wasRequester === hasRequesterIdentity(mutation.next)) {
    return;
  }
  const [{ operatorMcpOAuthIdentity }, { clearMcpOAuthRequesters, clearMcpOAuthServer }] =
    await Promise.all([import("./mcp-oauth-identity.js"), import("./mcp-oauth.js")]);
  const identity = operatorMcpOAuthIdentity(mutation.name, previous.url);
  if (sameClient && wasRequester) {
    // The operator row becomes the shared destination; only requester rows are stale.
    await clearMcpOAuthRequesters(identity);
    return;
  }
  await clearMcpOAuthServer(identity);
}

/**
 * Clear OAuth credentials that a committed config change retired. Every writer reaches the
 * Gateway's committed reload, including direct system-agent writes and hand edits.
 */
export async function clearRetiredMcpOAuth(
  previousServers: Record<string, Record<string, unknown>> | undefined,
  nextServers: Record<string, Record<string, unknown>> | undefined,
): Promise<void> {
  for (const [name, previous] of Object.entries(previousServers ?? {})) {
    const next = nextServers?.[name];
    if (previous.auth !== "oauth" || isDeepStrictEqual(previous, next)) {
      continue;
    }
    await withMcpLifecycleLease(name, {}, async (lease) => {
      await lease.assertOwned();
      await clearReplacedMcpOAuth({ name, previous, next });
    });
  }
}

async function withMcpLifecycleCoordination<
  T,
  Params extends {
    name: string;
    skipLifecycleLease?: boolean;
    assertCurrent?: () => void;
    assertCurrentAsync?: () => Promise<void>;
  },
>(params: Params, run: (current: Params) => Promise<T>): Promise<T> {
  // Template Add already holds this non-reentrant lease.
  const name = params.name.trim();
  if (!name || params.skipLifecycleLease) {
    return run(params);
  }
  return withMcpLifecycleLease(name, {}, (lease) => {
    const assertCurrent = () => {
      params.assertCurrent?.();
      lease.assertCurrent();
    };
    return run({
      ...params,
      assertCurrent,
      assertCurrentAsync: async () => {
        await params.assertCurrentAsync?.();
        await lease.assertOwned();
        assertCurrent();
      },
    });
  });
}

export function setConfiguredMcpServer(
  params: Parameters<typeof mcpConfigInternal.set>[0],
): ReturnType<typeof mcpConfigInternal.set> {
  return withMcpLifecycleCoordination(params, (current) =>
    mcpConfigInternal.set(current, clearReplacedMcpOAuth),
  );
}

export function unsetConfiguredMcpServer(
  params: Parameters<typeof mcpConfigInternal.unset>[0] & { skipLifecycleLease?: boolean },
): ReturnType<typeof mcpConfigInternal.unset> {
  return withMcpLifecycleCoordination(params, (current) =>
    mcpConfigInternal.unset(current, clearReplacedMcpOAuth),
  );
}

export function updateConfiguredMcpServer(
  params: Parameters<typeof mcpConfigInternal.update>[0],
): ReturnType<typeof mcpConfigInternal.update> {
  return withMcpLifecycleCoordination(params, (current) =>
    mcpConfigInternal.update(current, clearReplacedMcpOAuth),
  );
}

export function updateConfiguredMcpServerTools(
  params: Parameters<typeof mcpConfigInternal.updateTools>[0],
): ReturnType<typeof mcpConfigInternal.updateTools> {
  return withMcpLifecycleCoordination(params, (current) =>
    mcpConfigInternal.updateTools(current, clearReplacedMcpOAuth),
  );
}
