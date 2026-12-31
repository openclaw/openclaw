import type { OpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-async-lifecycle.js";
import { registerOpenClawStateDatabaseLifecycleListener } from "../state/openclaw-state-db-cache.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import type { McpOAuthAuthorizationFact } from "./mcp-oauth-authorization-facts.js";
import { McpOAuthDiagnosticError, type McpOAuthIdentity } from "./mcp-oauth-identity.js";
import { recordMcpStartupAuthorizationRequired } from "./mcp-startup-backoff.js";

type AuthorizationState = {
  retirement?: AbortController;
  revision: object;
  fact: McpOAuthAuthorizationFact;
  pending: number;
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
  return {
    assertSettled,
    retirementSignal() {
      assertSettled();
      return (owner.retirement ??= new AbortController()).signal;
    },
    captureRevision() {
      const revision = owner.revision;
      return () => {
        try {
          assertSettled();
          return owner.revision === revision;
        } catch {
          return false;
        }
      };
    },
    assertAuthorization(authorizationId: string) {
      assertSettled();
      if (
        owner.fact.authorizationId !== authorizationId ||
        (owner.fact.expiresAt !== undefined && owner.fact.expiresAt <= Date.now())
      ) {
        throw new McpConnectionAuthorityError("retired");
      }
    },
    prepareRead() {
      assertSettled();
      const revision = owner.revision;
      return (fact: McpOAuthAuthorizationFact) => {
        assertSettled();
        if (owner.revision !== revision) {
          throw new McpConnectionAuthorityError("unavailable");
        }
        if (
          owner.fact.authorizationId !== fact.authorizationId ||
          owner.fact.expiresAt !== fact.expiresAt
        ) {
          owner.revision = {};
          publishFact(fact);
        }
      };
    },
    fence() {
      assertCurrent();
      owner.revision = {};
      owner.pending++;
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

export function mcpOAuthAuthorizationRequiredError(
  identity: McpOAuthIdentity,
  admission: OpenClawStateDatabaseReadAdmission,
  reason: keyof typeof signInReasons = "required",
): Error {
  const error = new McpOAuthDiagnosticError(identity, signInReasons[reason]);
  recordMcpStartupAuthorizationRequired(error, () => {
    const owner = retainMcpOAuthAuthorizationState(admission, identity.storeKey);
    return { isCurrent: owner.captureRevision(), dispose: owner.release };
  });
  return error;
}
