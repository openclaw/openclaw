import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { withOpenClawStateLeaseAsync } from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import type { McpConnectionAuthority } from "./mcp-connection-authority.types.js";
import {
  hasMcpOAuthAuthorization,
  projectMcpOAuthAuthorization,
} from "./mcp-oauth-authorization-facts.js";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import type { McpOAuthConfig } from "./mcp-oauth-provider.js";
import { isWithinMcpOAuthScopeLimit, resolveMcpOAuthScopeLimit } from "./mcp-oauth-scope-limit.js";
import {
  mcpOAuthAuthorizationRequiredError,
  retainMcpOAuthAuthorizationState,
} from "./mcp-oauth-store.authorization.js";
import {
  mutateMcpOAuthStore,
  readMcpOAuthStoreReadOnly,
  type McpOAuthStore,
} from "./mcp-oauth-store.js";

export async function captureMcpOAuthAuthorization(params: {
  identity: McpOAuthIdentity;
  config?: McpOAuthConfig;
  assertCurrent: () => void;
  preparationSignal?: AbortSignal;
  explainScopeLimit?: boolean;
  onMigrationIdentity?: (identity: { authorizationId: string; headerDigest: string }) => void;
}): Promise<
  McpConnectionAuthority & { retirementSignal: AbortSignal; revalidateStream: () => Promise<void> }
> {
  const storeKey = params.identity.storeKey;
  const scopeLimit = resolveMcpOAuthScopeLimit(params.config);
  const assertCaller = params.assertCurrent;
  const context = captureOpenClawStateWorkerContext();
  const assertSource = () => {
    assertCaller();
    try {
      context.maintenanceScope?.assertAdmission();
      context.admission.assertCurrent();
    } catch {
      throw new McpConnectionAuthorityError("retired");
    }
  };
  assertSource();
  const owner = retainMcpOAuthAuthorizationState(context.admission, storeKey);
  let withinScopeLimit = false;
  const readStore = () =>
    readMcpOAuthStoreReadOnly(storeKey, context).catch(() => {
      assertSource();
      throw new McpConnectionAuthorityError("unavailable");
    });
  const readCanonical = async (): Promise<McpOAuthStore> => {
    assertSource();
    const publish = owner.prepareRead();
    const store = await readStore();
    assertSource();
    publish(projectMcpOAuthAuthorization(store));
    withinScopeLimit = isWithinMcpOAuthScopeLimit(scopeLimit, store.tokens?.scope);
    return store;
  };
  const assertAuthorization = (authorizationId: string) => {
    owner.assertAuthorization(authorizationId);
    if (!withinScopeLimit) {
      throw new McpConnectionAuthorityError("retired");
    }
  };
  try {
    if (params.preparationSignal) {
      await owner.waitForSettledRead(params.preparationSignal);
    }
    let store = await readCanonical();
    if (
      !hasMcpOAuthAuthorization(store) ||
      (!store.tokens?.refresh_token &&
        store.tokenExpiresAt !== undefined &&
        store.tokenExpiresAt <= Date.now())
    ) {
      throw new McpConnectionAuthorityError("retired");
    }
    if (!withinScopeLimit) {
      throw params.explainScopeLimit
        ? mcpOAuthAuthorizationRequiredError(params.identity, context.admission, "scopeLimit")
        : new McpConnectionAuthorityError("retired");
    }
    if (!store.authorizationId) {
      await withOpenClawStateLeaseAsync(
        { scope: "core:mcp-oauth", key: storeKey, leaseMs: 60_000, waitMs: 30_000 },
        context,
        (lease) =>
          mutateMcpOAuthStore(
            { storeKey, lease, context },
            { kind: "ensureAuthorization" },
            { assertCurrent: assertSource },
          ),
      );
      store = await readCanonical();
    }
    const authorizationId = store.authorizationId;
    if (!authorizationId) {
      throw new McpConnectionAuthorityError("retired");
    }
    let observation: "ready" | "pending" | "unavailable" = "ready";
    const disposed = new AbortController();
    const retirementSignal = AbortSignal.any([disposed.signal, owner.retirementSignal()]);
    const assertGrant = () => {
      assertSource();
      assertAuthorization(authorizationId);
      if (retirementSignal.aborted) {
        throw new McpConnectionAuthorityError("retired");
      }
    };
    const assertObservation = () => {
      assertSource();
      if (observation !== "ready") {
        throw new McpConnectionAuthorityError("unavailable");
      }
    };
    const assertCurrent = () => {
      assertGrant();
      assertObservation();
    };
    assertCurrent();
    if (params.onMigrationIdentity && store.tokens?.access_token) {
      params.onMigrationIdentity({
        authorizationId,
        headerDigest: sha256Hex("Bearer " + store.tokens.access_token),
      });
    }
    return {
      authorizationId,
      retirementSignal,
      assertCurrent,
      async revalidateStream() {
        assertObservation();
        const observe = owner.prepareStreamRead(authorizationId, retirementSignal);
        let snapshot = await readStore();
        assertSource();
        if (snapshot.refreshClaim && snapshot.authorizationId === authorizationId) {
          snapshot = await withOpenClawStateLeaseAsync(
            {
              scope: "core:mcp-oauth",
              key: storeKey,
              leaseMs: 60_000,
              waitMs: 30_000,
              signal: retirementSignal,
            },
            context,
            async (lease) => {
              const settled = await readStore();
              await lease.assertOwned();
              return settled;
            },
          );
          assertSource();
          if (snapshot.refreshClaim) {
            throw new McpConnectionAuthorityError("unavailable");
          }
        }
        await observe(projectMcpOAuthAuthorization(snapshot));
        if (!isWithinMcpOAuthScopeLimit(scopeLimit, snapshot.tokens?.scope)) {
          disposed.abort();
          throw new McpConnectionAuthorityError("retired");
        }
        assertObservation();
      },
      async revalidate() {
        assertGrant();
        if (observation === "pending") {
          throw new McpConnectionAuthorityError("unavailable");
        }
        observation = "pending";
        try {
          await readCanonical();
          assertGrant();
          observation = "ready";
        } catch (error) {
          observation = "unavailable";
          throw error;
        }
      },
      dispose() {
        owner.release();
        disposed.abort();
      },
    };
  } catch (error) {
    owner.release();
    throw error;
  }
}
