import { AsyncLocalStorage } from "node:async_hooks";
import { isNativeError } from "node:util/types";
import { materializeErrorStack } from "../../infra/error-graph-internal.js";
import { LruCache } from "../../infra/lru-cache.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  SqliteWorkerError,
} from "../../infra/sqlite-worker-contract.js";
import { captureGatewayRootWorkReleaseObserver } from "../../process/gateway-work-admission.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { GatewayRetainedWorkScope, trackAsyncWork } from "../../shared/async-work-scope.js";
import { registerOpenClawStatePathAsyncResource } from "../../state/openclaw-state-db-cache.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { ForegroundSweep } from "./capacity-contract.js";
import { createPreparedWorktreePathIndex } from "./gc-dependencies.js";
import {
  worktreeTemplateMutationKey,
  type ManagedTemplateRequest,
  type RecentWorktreeTemplate,
} from "./template-registry.js";

type RunEndOperation = {
  context: OpenClawStateWorkerContext;
  active: boolean;
  uncertain?: Error;
};
const current = new AsyncLocalStorage<RunEndOperation>();
const lifetimes = new Map<string, ReturnType<typeof createLifetime>>();
export const MAX_RECENT_TEMPLATES = 32;
export const RECENT_TEMPLATE_MAX_AGE_MS = 24 * 60 * 60_000;

export type WorktreeRegistryField =
  | "identity"
  | "fingerprint"
  | "activity"
  | "removal"
  | "snapshot"
  | "provisioned"
  | "cleanup"
  | "leases";
export type WorktreeRegistryChange = {
  id: string;
  fields: readonly WorktreeRegistryField[];
};
export function worktreeOwnerSelectionKey(ownerKind: string, ownerId: string): string {
  return JSON.stringify(["worktree-owner", ownerKind, ownerId]);
}
export const WORKTREE_UNKNOWN_OWNER_SELECTION = "worktree-owner:*";
type RegistryRevision = { version: number; pending: Set<object>; lastMutation?: object };
type MutationAuthority = { validating: boolean };
const mutationAuthority = new AsyncLocalStorage<MutationAuthority>();

class RecentWorktreeTemplates extends Map<string, RecentWorktreeTemplate> {
  // A failed fetch removes the recipes, but the next create must still honor the deadline.
  readonly #discoveryByRepo = new LruCache<RecentWorktreeTemplate["discovery"]>(
    MAX_RECENT_TEMPLATES,
  );

  discoveryFor(repoRoot: string): RecentWorktreeTemplate["discovery"] {
    // A live recipe can outlast its cache entry if other repositories keep failing.
    const discovery = this.#discoveryByRepo.peek(repoRoot) ??
      [...this.values()].find((recipe) => recipe.request.template.repoRoot === repoRoot)
        ?.discovery ?? { nextFetchAt: 0 };
    this.#discoveryByRepo.set(repoRoot, discovery);
    return discovery;
  }
}

function createLifetime({ admission }: OpenClawStateWorkerContext) {
  const foregroundSweep: ForegroundSweep = { users: 0, repositories: new Map() };
  const recentTemplates = new RecentWorktreeTemplates();
  let templateUseListener: ((repoRoot: string) => void) | undefined;
  let retired = false;
  let uncertain = false;
  const cleanupFailures = new Map<object, unknown>();
  const work = new GatewayRetainedWorkScope(() => {
    if (cleanupFailures.size > 0) {
      throw new AggregateError(
        [...cleanupFailures.values()],
        "Managed worktree cleanup remains unsettled",
      );
    }
  });
  const revisions = new Map<string, Map<WorktreeRegistryField, RegistryRevision>>();
  const selectRevisions = (changes: readonly WorktreeRegistryChange[]) => {
    const selected = new Set<RegistryRevision>();
    for (const { id, fields } of changes) {
      let row = revisions.get(id);
      if (!row) {
        row = new Map();
        revisions.set(id, row);
      }
      for (const field of fields) {
        let revision = row.get(field);
        if (!revision) {
          revision = { version: 0, pending: new Set() };
          row.set(field, revision);
        }
        selected.add(revision);
      }
    }
    return [...selected];
  };
  const owner = {
    foregroundSweep,
    recentTemplates() {
      const expiresBefore = Date.now() - RECENT_TEMPLATE_MAX_AGE_MS;
      for (const [key, recipe] of recentTemplates) {
        if (recipe.usedAt <= expiresBefore) {
          recentTemplates.delete(key);
        }
      }
      return recentTemplates;
    },
    hasTemplateRefreshOwner() {
      return templateUseListener !== undefined;
    },
    onTemplateUsed(listener: (repoRoot: string) => void) {
      templateUseListener = listener;
      return () => {
        if (templateUseListener === listener) {
          templateUseListener = undefined;
        }
      };
    },
    recordTemplateUse(request: ManagedTemplateRequest) {
      owner.assertRegistryAdmission();
      const recipes = owner.recentTemplates();
      const key = worktreeTemplateMutationKey(request.template.cacheKey);
      const previous = recipes.get(key);
      const publish = () => {
        const { repoRoot, sourceCommit } = request.template;
        const discovery = recipes.discoveryFor(repoRoot);
        if (discovery.pin?.commit !== request.pinnedCommit) {
          discovery.pin = request.pinnedCommit
            ? { commit: request.pinnedCommit, retryAt: 0 }
            : undefined;
        }
        recipes.delete(key);
        recipes.set(key, {
          request,
          usedAt: Date.now(),
          discovery,
          targetCommit: request.targetCommit ?? previous?.targetCommit ?? sourceCommit,
          preparedCommit: request.initialBuild ? undefined : sourceCommit,
        });
        if (recipes.size > MAX_RECENT_TEMPLATES) {
          recipes.delete(recipes.keys().next().value!);
        }
        templateUseListener?.(repoRoot);
      };
      const onRelease = request.initialBuild && captureGatewayRootWorkReleaseObserver();
      if (!onRelease) {
        publish();
        return;
      }
      onRelease((reason) => {
        if (reason === "settled" && !retired && recipes.get(key) === previous) {
          publish();
        }
      });
    },
    prepareSourcePaths: createPreparedWorktreePathIndex(),
    assertRegistryAdmission(settlement = false) {
      const operation = current.getStore();
      if (
        work.isClosing &&
        !settlement &&
        (!operation?.active ||
          operation.context.admission.coordinationKey !== admission.coordinationKey)
      ) {
        throw new Error("Managed worktree run-end admission is closed");
      }
      if (uncertain) {
        throw new SqliteWorkerError(
          "Managed worktree registry settlement is unknown",
          "outcome-unknown",
        );
      }
    },
    captureRegistry(changes: readonly WorktreeRegistryChange[]) {
      owner.assertRegistryAdmission();
      const selected = selectRevisions(changes).map((revision) => ({
        revision,
        version: revision.version,
      }));
      return () => {
        owner.assertRegistryAdmission();
        if (retired) {
          throw new Error("Managed worktree registry owner is closed");
        }
        const activeMutation = mutationAuthority.getStore();
        const ownMutation = activeMutation?.validating ? activeMutation : undefined;
        for (const { revision, version } of selected) {
          const ownChange =
            ownMutation !== undefined &&
            revision.lastMutation === ownMutation &&
            revision.version === version + 1;
          if (
            (revision.version !== version && !ownChange) ||
            [...revision.pending].some((pending) => pending !== ownMutation)
          ) {
            throw new Error("Managed worktree registry changed; prepare the operation again");
          }
        }
      };
    },
    setCleanupFailure(key: object, failure?: { error: unknown }) {
      if (failure) {
        cleanupFailures.set(key, failure.error);
      } else {
        cleanupFailures.delete(key);
      }
    },
    registryMutation(changes: readonly WorktreeRegistryChange[], settlement = false) {
      owner.assertRegistryAdmission(settlement);
      const selected = selectRevisions([
        ...changes,
        { id: "*", fields: changes.flatMap((change) => change.fields) },
      ]);
      const token: MutationAuthority = { validating: false };
      let started = false;
      let finished = false;
      return {
        observeTransaction() {
          if (started) {
            return;
          }
          if (retired || finished) {
            throw new Error("Managed worktree registry mutation is closed");
          }
          started = true;
          for (const revision of selected) {
            revision.version += 1;
            revision.lastMutation = token;
            revision.pending.add(token);
          }
        },
        assertAuthority(assertCurrent: () => void) {
          if (finished) {
            throw new Error("Managed worktree registry mutation has settled");
          }
          const validating = token.validating;
          token.validating = true;
          try {
            runWithAsyncStore(mutationAuthority, token, assertCurrent);
          } finally {
            token.validating = validating;
          }
        },
        settle(unknown: boolean) {
          finished = true;
          uncertain ||= unknown;
          if (!unknown) {
            for (const revision of selected) {
              revision.pending.delete(token);
            }
          }
        },
      };
    },
    retainGateway: () => work.retainGateway(),
    run<T>(run: () => Promise<T>, acceptedParent = false): Promise<T> {
      if (work.isClosing && !acceptedParent) {
        return Promise.reject(new Error("Managed worktree run-end admission is closed"));
      }
      return work.scope.track(run);
    },
  };
  const unregister = registerOpenClawStatePathAsyncResource(admission, async () => {
    await work.beginDrainAll();
    retired = true;
    lifetimes.delete(admission.coordinationKey);
    unregister();
  });
  return owner;
}

export function captureWorktreeRegistryAuthority(
  context: OpenClawStateWorkerContext,
  changes: readonly WorktreeRegistryChange[],
): () => void {
  return lifetime(context).captureRegistry(changes);
}

export function prepareWorktreeSourcePaths(
  context: OpenClawStateWorkerContext,
  records: Parameters<ReturnType<typeof createPreparedWorktreePathIndex>>[0],
) {
  context.admission.assertCurrent();
  return lifetime(context).prepareSourcePaths(records);
}

export function captureWorktreeRegistryMutation(
  context: OpenClawStateWorkerContext,
  changes: readonly WorktreeRegistryChange[],
  options: { settlement?: boolean } = {},
) {
  return lifetime(context).registryMutation(changes, options.settlement);
}

export function setWorktreeRunEndCleanupFailure(
  context: OpenClawStateWorkerContext,
  key: object,
  failure?: { error: unknown },
): void {
  lifetimes.get(context.admission.coordinationKey)?.setCleanupFailure(key, failure);
}

function lifetime(context: OpenClawStateWorkerContext) {
  let owner = lifetimes.get(context.admission.coordinationKey);
  if (!owner) {
    owner = createLifetime(context);
    lifetimes.set(context.admission.coordinationKey, owner);
  }
  return owner;
}

export function captureWorktreeRunEndContext(env: NodeJS.ProcessEnv): OpenClawStateWorkerContext {
  const captured = captureOpenClawStateWorkerContext({ env });
  const operation = current.getStore();
  if (!operation) {
    return captured;
  }
  if (!operation.active) {
    throw new Error("Worktree settlement scope is closed");
  }
  if (operation.uncertain) {
    throw operation.uncertain;
  }
  if (operation.context.admission.coordinationKey !== captured.admission.coordinationKey) {
    throw new Error("Worktree settlement database changed");
  }
  operation.context.admission.assertCurrent();
  return {
    ...captured,
    admission: {
      ...captured.admission,
      get identity() {
        return captured.admission.identity;
      },
      assertCurrent() {
        operation.context.admission.assertCurrent();
        captured.admission.assertCurrent();
      },
    },
  };
}

export function onManagedTemplateUsed(
  env: NodeJS.ProcessEnv,
  listener: (repoRoot: string) => void,
): () => void {
  return lifetime(captureWorktreeRunEndContext(env)).onTemplateUsed(listener);
}

// Background refresh runs only inside a Gateway with worktree maintenance; without it a stale
// template would never advance.
export function hasManagedTemplateRefreshOwner(env: NodeJS.ProcessEnv) {
  return lifetime(captureWorktreeRunEndContext(env)).hasTemplateRefreshOwner();
}

export function recordManagedTemplateUse(env: NodeJS.ProcessEnv, request: ManagedTemplateRequest) {
  lifetime(captureWorktreeRunEndContext(env)).recordTemplateUse(request);
}

export function worktreeForegroundSweep(env: NodeJS.ProcessEnv) {
  return lifetime(captureWorktreeRunEndContext(env)).foregroundSweep;
}

export function recentWorktreeTemplates(env: NodeJS.ProcessEnv) {
  return lifetime(captureWorktreeRunEndContext(env)).recentTemplates();
}

export const trackWorktreeCleanup = async <T>(
  context: OpenClawStateWorkerContext,
  run: () => Promise<T>,
) =>
  current.getStore()?.context.admission.coordinationKey === context.admission.coordinationKey
    ? withWorktreeRunEnd(context.environment, run, { independent: true })
    : current.exit(() => withWorktreeRunEnd(context.environment, run));

export function withWorktreeRunEnd<T>(
  env: NodeJS.ProcessEnv,
  run: () => Promise<T>,
  options: { independent?: boolean } = {},
): Promise<T> {
  const context = captureWorktreeRunEndContext(env);
  const acceptedParent = current.getStore() !== undefined;
  if (acceptedParent && !options.independent) {
    return trackAsyncWork(run);
  }
  const operation: RunEndOperation = { context, active: true };
  return lifetime(context).run(
    () =>
      runWithAsyncStore(current, operation, async () => {
        try {
          return await run();
        } finally {
          operation.active = false;
        }
      }),
    acceptedParent,
  );
}

export function retainWorktreeRunEndFailure(error: unknown): void {
  const operation = current.getStore();
  if (operation && hasSqliteWorkerOutcomeUnknown(error) && isNativeError(error)) {
    materializeErrorStack(error);
    operation.uncertain ??= error;
  }
}

export function prepareWorktreeRunEndClose() {
  const owner = lifetime(captureOpenClawStateWorkerContext());
  return owner.retainGateway();
}
