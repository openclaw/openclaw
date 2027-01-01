import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { AuthProfileAuthorizationError } from "../agents/auth-profiles/authorization-contract.js";
import { inlineAuthProfileCredentialSchema } from "../agents/auth-profiles/credential-schema.js";
import { withAuthProfileCredentialWriteCustody } from "../agents/auth-profiles/credential-write-custody.js";
import { coercePersistedAuthProfileStore } from "../agents/auth-profiles/persisted-store.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { sqlPublicationAnchor, type EngineConnection } from "../infra/sql-connection.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
  type SqliteWorkerAdmissionFactory,
} from "../infra/sqlite-worker-operation-admission.js";
import { observeSqliteWorkerAdmissionFinish } from "../infra/sqlite-worker-operation-settlement.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { trackSharedOAuthRefresh } from "./auth-profile-overlap.js";
import { findOpenClawAgentDatabaseIdentity } from "./openclaw-agent-db-identity.js";
import { registerOpenClawAgentDatabaseReadCandidateResource } from "./openclaw-agent-db-resources.js";
import {
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "./openclaw-state-db-cache.js";
import { readTrackedStateDatabaseIdentity } from "./openclaw-state-db-handle.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import { createStateDomainPublication } from "./state-domain-publication.js";
import { parseUserModelAuthProfileId } from "./user-model-account-id.js";
import { readProfileAuthority, type ProfileAuthorityStatus } from "./user-profile-authority.js";
import { captureUserProfileAuthorityRead } from "./user-profile-events.js";

type CredentialFact = {
  id: string;
  credential: AuthProfileCredential;
  replacement: boolean;
  authorizationId?: string;
};

export const personalCredentialPublication = createStateDomainPublication<CredentialFact>({
  domain: "personal-model-credentials",
  keyOf: (fact) => fact.id,
  isValue: (value): value is CredentialFact =>
    isRecord(value) &&
    typeof value.id === "string" &&
    parseUserModelAuthProfileId(value.id) !== undefined &&
    typeof value.replacement === "boolean" &&
    (value.authorizationId === undefined || typeof value.authorizationId === "string") &&
    inlineAuthProfileCredentialSchema.safeParse(value.credential).success,
});

type CredentialCell = {
  credential?: AuthProfileCredential;
  identityCurrent: () => boolean;
  identityStatus?: () => ProfileAuthorityStatus;
  observed?: boolean;
  authorizationId?: string;
  authorizationObserved?: boolean;
};
type CredentialOwner = {
  cells: Map<string, CredentialCell>;
  pending: Set<string>;
  uncertain: boolean;
  sources?: Set<string>;
  canonicalPath?: string;
  dispose?: () => void;
  waiters?: Set<() => void>;
};
function wakeCredentialWaiters(owner: CredentialOwner | undefined) {
  owner?.waiters?.forEach((wake) => wake());
}
const owners = resolveGlobalMap<string, CredentialOwner>(
  Symbol.for("openclaw.personalCredentialAuthority"),
  (value) => {
    const retired = [...value.values()];
    value.clear();
    retired.forEach(wakeCredentialWaiters);
  },
);
function ownerFor(identity: string) {
  let owner = owners.get(identity);
  if (!owner) {
    owner = { cells: new Map(), pending: new Set(), uncertain: false };
    owners.set(identity, owner);
  }
  return owner;
}

personalCredentialPublication.subscribeFacts((change) => {
  const identity = change.kind === "committed" ? change.receipt.source.identity : change.identity;
  if (typeof identity !== "string") {
    return;
  }
  const owner = ownerFor(identity);
  if (change.kind === "pending") {
    owner.pending.add(change.operationId);
  } else if (change.kind === "settled") {
    owner.pending.delete(change.operationId);
  } else if (change.kind === "unknown") {
    owner.uncertain = true;
    owner.cells.clear();
  } else if (change.kind === "committed") {
    for (const [id, fact] of change.receipt.facts) {
      const cell = owner.cells.get(id);
      if (fact.kind !== "postimage") {
        owner.cells.delete(id);
      } else if (cell) {
        const next = fact.value.replacement ? { ...cell } : cell;
        next.credential = fact.value.credential;
        next.authorizationId = fact.value.authorizationId;
        next.authorizationObserved = true;
        owner.cells.set(id, next);
      }
    }
  }
});
registerOpenClawStateDatabaseLifecycleListener((event) => {
  if (event.kind !== "opened") {
    if (event.identity) {
      const rootKey = `${event.identity.key}:${event.identity.birthtime ?? ""}`;
      for (const identity of [
        event.identity.key,
        rootKey,
        ...(owners.get(rootKey)?.sources ?? []),
      ]) {
        const owner = owners.get(identity);
        owner?.dispose?.();
        owners.delete(identity);
        wakeCredentialWaiters(owner);
      }
    } else {
      for (const owner of owners.values()) {
        owner.dispose?.();
      }
      const retired = [...owners.values()];
      owners.clear();
      retired.forEach(wakeCredentialWaiters);
    }
  }
});

export async function capturePersonalCredentialAuthority(
  context: OpenClawStateWorkerContext,
  profileId: string,
) {
  const locator = parseUserModelAuthProfileId(profileId);
  if (!locator) {
    throw new Error("Personal credential authority requires an exact account ID");
  }
  const identity = context.admission.identity.key;
  const owner = ownerFor(identity);
  const captured = await captureUserProfileAuthorityRead(context.admission, undefined, "identity");
  const identityCurrent = captured.bind(locator.ownerProfileId);
  if (!identityCurrent) {
    throw new Error("Personal model account ownership changed during preparation; retry");
  }
  let cell = owner.cells.get(profileId);
  if (!cell?.identityCurrent()) {
    cell = {
      identityCurrent,
      identityStatus: () => readProfileAuthority(identityCurrent.transferable),
    };
    owner.cells.set(profileId, cell);
  }
  let retained = cell;
  const assertCurrent = () => {
    if (
      owners.get(identity) !== owner ||
      owner.cells.get(profileId) !== retained ||
      owner.pending.size ||
      owner.uncertain ||
      !retained.identityCurrent()
    ) {
      throw new Error(
        "Personal model account authority is unavailable; retry after owner recovery",
      );
    }
  };
  assertCurrent();
  return {
    observeAuthorizationId(authorizationId: string | undefined) {
      const current = owner.cells.get(profileId);
      if (current?.authorizationObserved && current.authorizationId === authorizationId) {
        retained = current;
      }
      assertCurrent();
      if (retained.authorizationObserved && retained.authorizationId !== authorizationId) {
        retained = { identityCurrent, identityStatus: retained.identityStatus };
        owner.cells.set(profileId, retained);
      }
      retained.authorizationId = authorizationId;
      retained.authorizationObserved = true;
    },
    assertAuthorizationCurrent(authorizationId: string) {
      const identityStatus = retained.identityStatus?.();
      if (
        owners.get(identity) !== owner ||
        owner.cells.get(profileId) !== retained ||
        identityStatus === "revoked" ||
        (retained.authorizationObserved && retained.authorizationId !== authorizationId)
      ) {
        throw new AuthProfileAuthorizationError("retired");
      }
      if (
        identityStatus !== "current" ||
        owner.pending.size ||
        owner.uncertain ||
        !retained.authorizationObserved
      ) {
        throw new AuthProfileAuthorizationError("unavailable");
      }
    },
    observe(credential: AuthProfileCredential | undefined) {
      assertCurrent();
      retained.credential ??= credential && structuredClone(credential);
    },
    readCurrentCredential(this: void) {
      assertCurrent();
      return retained.credential && structuredClone(retained.credential);
    },
  };
}

export function withPersonalCredentialPublication(
  createAdmission: SqliteWorkerAdmissionFactory,
  context: OpenClawStateWorkerContext,
): SqliteWorkerAdmissionFactory {
  return (operation) => {
    const retained = createAdmission(operation);
    const { admission } = retained;
    const publication = personalCredentialPublication.begin({
      identity: context.admission.identity.key,
      assertCurrent: context.assertPublicationCurrent ?? context.admission.assertCurrent,
    });
    observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
      publication.committed(isRecord(facts) ? facts.personalCredentials : undefined);
    });
    observeSqliteWorkerAdmissionFinish(admission, () => {
      if (admission.settlement) {
        const confirmed = admission.settlement.kind === "completed";
        publication.finish(confirmed, confirmed && !admission.committed);
      }
    });
    void operation.settled.then((outcome) => {
      const known = outcome.kind !== "unknown";
      publication.finish(known, known && !admission.committed);
    });
    return retained;
  };
}

const nativeAuthProfileCredentialPublication = createStateDomainPublication<unknown>({
  domain: "auth-profile-credentials",
  sourceIdentity(db) {
    const shared = readTrackedStateDatabaseIdentity(db);
    if (shared) {
      return `${shared.key}:${shared.birthtime ?? ""}`;
    }
    const agent = findOpenClawAgentDatabaseIdentity({ db: sqlPublicationAnchor(db) });
    if (!agent || typeof agent.identity !== "string") {
      return Symbol("auth-profile-credentials");
    }
    const identity = `file:${agent.identity}:${agent.birthtime ?? ""}`;
    ownerFor(identity).canonicalPath = agent.canonicalPath;
    return identity;
  },
  keyOf: () => "store",
  isValue: (_value): _value is unknown => true,
});
export const authProfileCredentialPublication = {
  ...nativeAuthProfileCredentialPublication,
  bound(receipt: Parameters<typeof nativeAuthProfileCredentialPublication.bound>[0]) {
    return {
      ...nativeAuthProfileCredentialPublication.bound(receipt),
      canonicalPath:
        typeof receipt.source.identity === "string"
          ? ownerFor(receipt.source.identity).canonicalPath
          : undefined,
    };
  },
  begin(owner: { identity: string | symbol; canonicalPath?: string; assertCurrent(): void }) {
    if (typeof owner.identity === "string" && owner.canonicalPath) {
      ownerFor(owner.identity).canonicalPath = owner.canonicalPath;
    }
    return nativeAuthProfileCredentialPublication.begin(owner);
  },
};
export type AuthProfileCredentialReceipts = Array<
  ReturnType<typeof authProfileCredentialPublication.bound>
>;
const authCapture = resolveGlobalSingleton(
  Symbol.for("openclaw.authProfileCredentialCapture"),
  () => new AsyncLocalStorage<AuthProfileCredentialReceipts>(),
);

authProfileCredentialPublication.subscribeFacts((change) => {
  const identity = change.kind === "committed" ? change.receipt.source.identity : change.identity;
  if (typeof identity !== "string") {
    return;
  }
  const owner = ownerFor(identity);
  if (change.kind === "committed" || change.kind === "unknown") {
    authCapture
      .getStore()
      ?.push(
        change.kind === "committed"
          ? authProfileCredentialPublication.bound(change.receipt)
          : { ...change, canonicalPath: owner.canonicalPath },
      );
  }
  const affected = [owner];
  const absentIdentity = `path:${owner.canonicalPath}:`;
  const absent = owner.canonicalPath && owners.get(absentIdentity);
  if (absent) {
    affected.push(absent);
    for (const root of owners.values()) {
      if (root.sources?.has(absentIdentity)) {
        root.sources.add(identity);
      }
    }
  }
  if (change.kind === "pending") {
    for (const target of affected) {
      target.pending.add(change.operationId);
    }
  } else if (change.kind === "settled") {
    for (const target of affected) {
      target.pending.delete(change.operationId);
    }
  } else if (change.kind === "unknown") {
    for (const target of affected) {
      target.uncertain = true;
    }
  } else if (change.kind === "committed") {
    const fact = change.receipt.facts.get("store");
    if (!fact || fact.kind === "unchanged") {
      return;
    }
    if (fact.kind === "unknown") {
      for (const target of affected) {
        target.uncertain = true;
        wakeCredentialWaiters(target);
      }
      return;
    }
    const profiles =
      fact.kind === "postimage" ? coercePersistedAuthProfileStore(fact.value)?.profiles : {};
    if (!profiles) {
      for (const target of affected) {
        target.uncertain = true;
        wakeCredentialWaiters(target);
      }
      return;
    }
    for (const target of affected) {
      for (const [id, cell] of target.cells) {
        cell.credential = profiles[id];
        cell.observed = true;
      }
    }
  }
  affected.forEach(wakeCredentialWaiters);
});

export function withAuthProfileCredentialWrite<T>(
  db: EngineConnection,
  payload: unknown,
  write: () => T,
  didWrite: (result: T) => boolean = () => true,
): T {
  return withAuthProfileCredentialWriteCustody(db, () => {
    const identity = authProfileCredentialPublication.receipt(sqlPublicationAnchor(db), new Map())
      .source.identity;
    const publication = authProfileCredentialPublication.begin({ identity, assertCurrent() {} });
    let failed = false;
    const managed = stageSqliteTransactionState(sqlPublicationAnchor(db), {
      commit() {
        if (failed) {
          publication.finish(false);
        }
      },
      prepareObservers: () => publication.finish(true, true),
      invalidate: () => publication.finish(false),
      rollback: () => publication.finish(true, true),
    });
    try {
      const result = write();
      if (didWrite(result)) {
        if (payload === undefined) {
          authProfileCredentialPublication.stageDeletions(sqlPublicationAnchor(db), ["store"]);
        } else {
          authProfileCredentialPublication.stagePostimages(sqlPublicationAnchor(db), [payload]);
        }
      }
      if (!managed) {
        publication.finish(true, true);
      }
      return result;
    } catch (error) {
      failed = true;
      if (!managed) {
        publication.finish(false);
      }
      throw error;
    }
  });
}

export function createAuthProfileCredentialWriteAdmission(
  context: OpenClawStateWorkerContext,
): SqliteWorkerAdmissionFactory {
  return (operation) => {
    const publication = authProfileCredentialPublication.begin({
      identity: `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`,
      assertCurrent: context.admission.assertCurrent,
    });
    const admission = createSqliteWorkerOperationAdmission(() => {
      throw new Error("Machine-state writes do not request separate domain admission");
    });
    observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
      publication.committed(isRecord(facts) ? facts.authCredentials : undefined);
    });
    observeSqliteWorkerAdmissionFinish(admission, () => {
      if (admission.settlement) {
        const confirmed = admission.settlement.kind === "completed";
        publication.finish(confirmed, confirmed && !admission.committed);
      }
    });
    void operation.settled.then((outcome) => {
      const known = outcome.kind !== "unknown";
      publication.finish(known, known && !admission.committed);
    });
    return { admission, nativeLocations: [context.admission.databasePath] };
  };
}

export class AuthProfileCredentialPublicationPendingError extends Error {
  constructor(readonly waitUntilCurrent: () => Promise<void>) {
    super("Auth profile credential authority is unavailable; retry after owner recovery");
  }
}

export function captureAuthProfileCredentialAuthority(
  context: OpenClawStateWorkerContext,
  source: { identity: string; databasePath: string },
  profileId: string | undefined,
) {
  const rootIdentity = `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`;
  const root = ownerFor(rootIdentity);
  (root.sources ??= new Set()).add(source.identity);
  const owner = ownerFor(source.identity);
  if (source.identity !== rootIdentity && !owner.dispose) {
    owner.dispose = registerOpenClawAgentDatabaseReadCandidateResource({
      path: source.databasePath,
      revoke: () => {
        owner.uncertain = true;
        wakeCredentialWaiters(owner);
      },
      close: async () => {
        owner.dispose?.();
        owners.delete(source.identity);
        wakeCredentialWaiters(owner);
      },
    });
  }
  let cell = profileId ? owner.cells.get(profileId) : undefined;
  if (profileId && !cell) {
    cell = { identityCurrent: () => true };
    owner.cells.set(profileId, cell);
  }
  const retained = cell;
  const unavailable = () =>
    new Error("Auth profile credential authority is unavailable; retry after owner recovery");
  const assertOwnerCurrent = () => {
    context.admission.assertCurrent();
    if (
      owners.get(rootIdentity) !== root ||
      owners.get(source.identity) !== owner ||
      root.uncertain ||
      owner.uncertain
    ) {
      throw unavailable();
    }
  };
  const waitUntilCurrent = async () => {
    assertOwnerCurrent();
    while (root.pending.size || owner.pending.size) {
      const changed = createDeferredCore();
      (root.waiters ??= new Set()).add(changed.resolve);
      (owner.waiters ??= new Set()).add(changed.resolve);
      const unregister = registerOpenClawStateDatabaseAsyncResource({
        async close(identity) {
          if (!identity || identity.key === context.admission.identity.key) {
            changed.resolve();
          }
        },
      });
      try {
        await changed.promise;
      } finally {
        unregister();
        root.waiters.delete(changed.resolve);
        owner.waiters.delete(changed.resolve);
      }
      assertOwnerCurrent();
    }
  };
  const assertCurrent = () => {
    assertOwnerCurrent();
    if (root.pending.size || owner.pending.size) {
      throw new AuthProfileCredentialPublicationPendingError(waitUntilCurrent);
    }
  };
  return {
    waitUntilCurrent,
    assertCurrent,
    observe(credential: AuthProfileCredential | undefined) {
      if (retained && !retained.observed) {
        retained.credential = credential && structuredClone(credential);
        retained.observed = true;
      }
    },
    readCurrentCredential(this: void) {
      assertCurrent();
      return retained?.credential && structuredClone(retained.credential);
    },
  };
}

export function beginAuthProfileCredentialBatch(context: OpenClawStateWorkerContext) {
  const identity = `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`;
  const root = ownerFor(identity);
  const publications = new Map(
    [...new Set([identity, ...(root.sources ?? [])])].map((source) => [
      source,
      authProfileCredentialPublication.begin({
        identity: source,
        assertCurrent: context.admission.assertCurrent,
      }),
    ]),
  );
  const changedSources = new Set<string>();
  let overlap: ReturnType<typeof trackSharedOAuthRefresh> | undefined =
    trackSharedOAuthRefresh(identity);
  const unsubscribe = authProfileCredentialPublication.subscribeFacts((change) => {
    if (change.kind !== "committed" && change.kind !== "unknown") {
      return;
    }
    const source = change.kind === "committed" ? change.receipt.source.identity : change.identity;
    if (source === identity && (change.kind !== "committed" || !overlap?.observe(change.receipt))) {
      overlap = undefined;
    }
    if (typeof source === "string" && !publications.has(source)) {
      changedSources.add(source);
    }
  });
  return {
    committed(receipts: AuthProfileCredentialReceipts) {
      let sharedResolved = false;
      const concurrent = overlap;
      overlap = undefined;
      if (
        concurrent &&
        owners.get(identity) === root &&
        !root.uncertain &&
        !root.canonicalPath &&
        !authCapture.getStore()
      ) {
        const shared = receipts.filter(
          (receipt) =>
            ("source" in receipt ? receipt.source.identity : receipt.identity) === identity,
        );
        const match = concurrent.resolve(context, shared);
        sharedResolved = match !== undefined;
        if (match === "incoming") {
          const verified = nativeAuthProfileCredentialPublication.begin({
            identity,
            assertCurrent: context.admission.assertCurrent,
            publishPending: false,
          });
          try {
            verified.committed(shared.at(-1));
          } finally {
            verified.finish(true);
          }
        }
      }
      for (const receipt of receipts) {
        const source = "source" in receipt ? receipt.source.identity : receipt.identity;
        if (sharedResolved && source === identity) {
          continue;
        }
        if (typeof source === "string") {
          if (receipt.canonicalPath) {
            ownerFor(source).canonicalPath = receipt.canonicalPath;
          }
          let publication = publications.get(source);
          if (!publication) {
            (root.sources ??= new Set()).add(source);
            publication = authProfileCredentialPublication.begin({
              identity: source,
              assertCurrent: context.admission.assertCurrent,
            });
            publications.set(source, publication);
          }
          publication.committed(
            changedSources.has(source) ? { kind: "unknown", identity: source } : receipt,
          );
        }
      }
    },
    finish(known: boolean) {
      overlap = undefined;
      unsubscribe();
      for (const publication of publications.values()) {
        publication.finish(known, known);
      }
    },
  };
}

export async function captureAuthProfileCredentialCommits<T>(operation: () => Promise<T>) {
  const receipts: AuthProfileCredentialReceipts = [];
  const result = await authCapture.run(receipts, operation);
  return { result, receipts };
}
