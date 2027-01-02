import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type { OpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-async-lifecycle.js";
import { registerOpenClawStateDatabaseLifecycleListener } from "../state/openclaw-state-db-cache.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import type { McpOAuthAuthorizationFact } from "./mcp-oauth-authorization-facts.js";
import { McpOAuthDiagnosticError, type McpOAuthIdentity } from "./mcp-oauth-identity.js";
import { mcpOAuthSavedScopeReason } from "./mcp-oauth-scope-limit.js";
import { recordMcpStartupAuthorization } from "./mcp-startup-backoff.js";

type AuthorizationState = {
  retirement?: AbortController;
  revision: object;
  fact: McpOAuthAuthorizationFact;
  pending: number;
  settlement?: Deferred<McpOAuthAuthorizationFact>;
  uncertain: boolean;
  references: number;
};

const databases = new Map<string, Map<string, AuthorizationState>>();
let observingLifecycle = false;

function retireAuthorization(state: AuthorizationState) {
  const controller = state.retirement;
  delete state.retirement;
  controller?.abort();
}

export function retireUnresolvedMcpOAuthRefresh(
  admission: OpenClawStateDatabaseReadAdmission,
  storeKey: string,
  authorizationId: string,
) {
  const owner = databases.get(admission.identity.key)?.get(storeKey);
  if (owner?.fact.authorizationId === authorizationId) {
    owner.revision = {};
    retireAuthorization(owner);
  }
}

export function retainMcpOAuthAuthorizationState(
  admission: OpenClawStateDatabaseReadAdmission,
  storeKey: string,
) {
  if (!observingLifecycle) {
    observingLifecycle = true;
    registerOpenClawStateDatabaseLifecycleListener((event) => {
      if (event.kind !== "opened" && event.identity) {
        const retiring = databases.get(event.identity.key);
        databases.delete(event.identity.key);
        for (const state of retiring?.values() ?? []) {
          retireAuthorization(state);
        }
      }
    });
  }
  admission.assertCurrent();
  const databaseKey = admission.identity.key;
  let stores = databases.get(databaseKey);
  if (!stores) {
    stores = new Map();
    databases.set(databaseKey, stores);
  }
  let state = stores.get(storeKey);
  if (!state) {
    state = {
      revision: {},
      fact: { authorizationId: null },
      pending: 0,
      uncertain: false,
      references: 0,
    };
    stores.set(storeKey, state);
  }
  const owner = state;
  const publishFact = (fact: McpOAuthAuthorizationFact) => {
    const changed = owner.fact.authorizationId !== fact.authorizationId;
    owner.fact = fact;
    if (changed) {
      retireAuthorization(owner);
    }
  };
  const publishObservation = (fact: McpOAuthAuthorizationFact) => {
    if (
      owner.fact.authorizationId !== fact.authorizationId ||
      owner.fact.expiresAt !== fact.expiresAt
    ) {
      owner.revision = {};
      publishFact(fact);
    }
  };
  owner.references++;
  let released = false;
  const assertCurrent = () => {
    try {
      admission.assertCurrent();
    } catch {
      throw new McpConnectionAuthorityError("retired");
    }
    if (released || databases.get(databaseKey)?.get(storeKey) !== owner) {
      throw new McpConnectionAuthorityError("retired");
    }
  };
  const assertSettled = () => {
    assertCurrent();
    if (owner.uncertain || owner.pending) {
      throw new McpConnectionAuthorityError("unavailable");
    }
  };
  const assertFact = (fact: McpOAuthAuthorizationFact, authorizationId: string) => {
    if (
      fact.authorizationId !== authorizationId ||
      (fact.expiresAt !== undefined && fact.expiresAt <= Date.now())
    ) {
      throw new McpConnectionAuthorityError("retired");
    }
  };
  return {
    assertSettled,
    async waitForSettledRead(signal: AbortSignal) {
      assertCurrent();
      if (owner.settlement) {
        await racePromiseWithAbortSignal(owner.settlement.promise, signal, () => signal.reason);
      }
      signal.throwIfAborted();
      assertSettled();
    },
    prepareStreamRead(authorizationId: string, signal: AbortSignal) {
      const assertActive = () => {
        assertCurrent();
        if (owner.uncertain || signal.aborted) {
          throw new McpConnectionAuthorityError(owner.uncertain ? "unavailable" : "retired");
        }
      };
      assertActive();
      const revision = owner.revision;
      return async (fact: McpOAuthAuthorizationFact) => {
        assertActive();
        try {
          assertFact(fact, authorizationId);
        } catch (error) {
          retireAuthorization(owner);
          throw error;
        }
        if (!owner.pending && owner.revision === revision) {
          publishObservation(fact);
        }
        const settled = owner.settlement
          ? await racePromiseWithAbortSignal(
              owner.settlement.promise,
              signal,
              () => new McpConnectionAuthorityError(owner.uncertain ? "unavailable" : "retired"),
            )
          : owner.fact;
        assertActive();
        assertFact(settled, authorizationId);
      };
    },
    retirementSignal() {
      assertSettled();
      return (owner.retirement ??= new AbortController()).signal;
    },
    captureRevision({ untilSignedIn = false, authorizationId = owner.fact.authorizationId } = {}) {
      const revision = owner.revision;
      let signedIn = false;
      return () => {
        if (signedIn) {
          return false;
        }
        try {
          assertSettled();
          if (!untilSignedIn) {
            return owner.revision === revision;
          }
          signedIn = Boolean(
            owner.fact.authorizationId && owner.fact.authorizationId !== authorizationId,
          );
          return !signedIn;
        } catch {
          return untilSignedIn;
        }
      };
    },
    assertAuthorization(authorizationId: string) {
      assertSettled();
      assertFact(owner.fact, authorizationId);
    },
    prepareRead() {
      assertSettled();
      const revision = owner.revision;
      return (fact: McpOAuthAuthorizationFact) => {
        assertSettled();
        if (owner.revision !== revision) {
          throw new McpConnectionAuthorityError("unavailable");
        }
        publishObservation(fact);
      };
    },
    fence() {
      assertCurrent();
      owner.revision = {};
      owner.pending++;
      owner.settlement ??= createDeferredCore<McpOAuthAuthorizationFact>();
      let settled = false;
      return (known: boolean, fact?: McpOAuthAuthorizationFact) => {
        if (settled) {
          return;
        }
        settled = true;
        if (!known) {
          owner.uncertain = true;
          retireAuthorization(owner);
        } else if (fact) {
          publishFact(fact);
        }
        owner.revision = {};
        owner.pending--;
        if (!owner.pending) {
          owner.settlement?.resolve(owner.fact);
          delete owner.settlement;
        }
      };
    },
    release(this: void) {
      if (released) {
        return;
      }
      released = true;
      owner.references--;
      if (
        !owner.references &&
        !owner.pending &&
        !owner.uncertain &&
        databases.get(databaseKey)?.get(storeKey) === owner
      ) {
        stores.delete(storeKey);
        if (!stores.size) {
          databases.delete(databaseKey);
        }
      }
    },
  };
}

const signInReasons = {
  required: "requires OAuth authorization.",
  additional: "requires additional OAuth authorization.",
  uncertainRefresh: "requires sign-in because its previous OAuth refresh outcome is uncertain.",
} as const;

export function observeMcpOAuthStartupAuthorization(
  identity: McpOAuthIdentity,
  admission: OpenClawStateDatabaseReadAdmission,
  error: Error,
  kind: "required" | "scopeRefused",
  authorizationId?: string,
): void {
  recordMcpStartupAuthorization(error, kind, () => {
    const owner = retainMcpOAuthAuthorizationState(admission, identity.storeKey);
    const isCurrent = owner.captureRevision({
      untilSignedIn: kind === "scopeRefused",
      authorizationId,
    });
    return { isCurrent, dispose: owner.release };
  });
}

export function mcpOAuthAuthorizationRequiredError(
  identity: McpOAuthIdentity,
  admission: OpenClawStateDatabaseReadAdmission,
  reason: keyof typeof signInReasons | "scopeLimit" = "required",
): Error {
  const error = new McpOAuthDiagnosticError(
    identity,
    reason === "scopeLimit" ? mcpOAuthSavedScopeReason(identity) : signInReasons[reason],
  );
  observeMcpOAuthStartupAuthorization(identity, admission, error, "required");
  return error;
}
