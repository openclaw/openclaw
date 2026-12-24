import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  OpenClawAgentDatabase,
  OpenClawAgentDatabaseOptions,
} from "./openclaw-agent-db-contract.js";
import {
  isSameOpenClawAgentDatabasePath,
  resolveOpenClawAgentSqlitePath,
} from "./openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

type AgentCreationClaimScope = {
  kind: "host";
  agentId: string;
  statePath: string;
  isActive: () => boolean;
  registerClose: (close: () => Promise<void>) => void;
  retryClose: () => Promise<void>;
};
type AgentCreationClaimResource = Pick<OpenClawAgentDatabase, "agentId" | "path">;
export type AgentCreationClaimWitness = { agentId: string; statePath: string };
type DelegatedAgentCreationClaim = AgentCreationClaimWitness & {
  kind: "worker";
  assertCurrent: () => void;
};

const creationClaim = resolveGlobalSingleton(
  Symbol.for("openclaw.agentCreationClaim"),
  () => new AsyncLocalStorage<AgentCreationClaimScope | DelegatedAgentCreationClaim>(),
);
const creationResources = resolveGlobalSingleton(
  Symbol.for("openclaw.agentCreationClaimResources"),
  () => new Map<AgentCreationClaimResource, AgentCreationClaimScope>(),
);

export async function runWithAgentCreationClaim<T>(
  target: { agentId: string; env?: NodeJS.ProcessEnv },
  run: () => Promise<T>,
): Promise<T> {
  let active = true;
  const closers = new Set<() => Promise<void>>();
  let pendingClose: Promise<unknown[]> | undefined;
  const closeHandles = (): Promise<unknown[]> => {
    pendingClose ??= (async () => {
      const errors: unknown[] = [];
      for (const close of [...closers].toReversed()) {
        try {
          await close();
          closers.delete(close);
        } catch (error) {
          errors.push(error);
        }
      }
      return errors;
    })().finally(() => {
      pendingClose = undefined;
    });
    return pendingClose;
  };
  const scope: AgentCreationClaimScope = {
    kind: "host",
    agentId: normalizeAgentId(target.agentId),
    statePath: path.resolve(resolveOpenClawStateSqlitePath(target.env ?? process.env)),
    isActive: () => active,
    registerClose: (close) => {
      if (!active) {
        throw new Error("Agent creation claim is no longer active.");
      }
      closers.add(close);
    },
    retryClose: async () => {
      if (active) {
        throw new Error("Agent database belongs to an active agent creation claim.");
      }
      await pendingClose;
      const errors = await closeHandles();
      if (errors.length > 0) {
        throw new AggregateError(errors, "Agent creation database close retry failed.");
      }
    },
  };
  return await creationClaim.run(scope, async () => {
    let outcome: Result<T, unknown>;
    const closeErrors: unknown[] = [];
    try {
      for (const previous of new Set(creationResources.values())) {
        if (previous.agentId === scope.agentId && previous.statePath === scope.statePath) {
          await previous.retryClose();
        }
      }
      outcome = ok(await run());
    } catch (error) {
      outcome = err(error);
    } finally {
      active = false;
      closeErrors.push(...(await closeHandles()));
    }
    if (!outcome.ok) {
      throw closeErrors.length > 0
        ? new AggregateError([outcome.error, ...closeErrors], "Agent creation claim failed.")
        : outcome.error;
    }
    if (closeErrors.length > 0) {
      throw closeErrors.length === 1
        ? closeErrors[0]
        : new AggregateError(closeErrors, "Agent creation claim failed.");
    }
    return outcome.value;
  });
}

function getActiveAgentCreationClaim(
  agentId: string,
  statePath: string,
): AgentCreationClaimScope | undefined {
  const scope = creationClaim.getStore();
  if (
    !scope ||
    scope.kind !== "host" ||
    !scope.isActive() ||
    scope.agentId !== normalizeAgentId(agentId) ||
    scope.statePath !== path.resolve(statePath)
  ) {
    return undefined;
  }
  return scope;
}

export function resolveAgentCreationClaimAgentId(
  claimAgentId: string,
  statePath: string,
): string | undefined {
  const scope = creationClaim.getStore();
  if (
    scope &&
    scope.kind === "worker" &&
    scope.agentId === normalizeAgentId(claimAgentId) &&
    scope.statePath === path.resolve(statePath)
  ) {
    scope.assertCurrent();
    return scope.agentId;
  }
  return getActiveAgentCreationClaim(claimAgentId, statePath)?.agentId;
}

export function captureAgentCreationClaim(
  options: OpenClawAgentDatabaseOptions,
): { witness: AgentCreationClaimWitness; assertCurrent: () => void } | undefined {
  const scope = getActiveAgentCreationClaim(
    options.agentId,
    resolveOpenClawStateSqlitePath(options.env ?? process.env),
  );
  if (!scope) {
    return undefined;
  }
  return {
    witness: { agentId: scope.agentId, statePath: scope.statePath },
    assertCurrent() {
      if (!scope.isActive() || creationClaim.getStore() !== scope) {
        throw new Error("Agent database belongs to an active agent creation claim.");
      }
    },
  };
}

export function withAgentCreationClaimWitness<T>(
  witness: AgentCreationClaimWitness,
  assertCurrent: () => void,
  run: () => T,
): T {
  if (isMainThread) {
    throw new Error("Agent creation witnesses require their native worker");
  }
  assertCurrent();
  return creationClaim.run({ kind: "worker", ...witness, assertCurrent }, run);
}

export function reserveAgentCreationClaimAdmission(
  admission: AgentCreationClaimResource,
  options: OpenClawAgentDatabaseOptions,
  close: () => Promise<void>,
): (() => void) | undefined {
  const scope = getActiveAgentCreationClaim(
    options.agentId,
    resolveOpenClawStateSqlitePath(options.env ?? process.env),
  );
  if (!scope) {
    return undefined;
  }
  creationResources.set(admission, scope);
  scope.registerClose(async () => {
    if (creationResources.get(admission) !== scope) {
      return;
    }
    await close();
    creationResources.delete(admission);
  });
  return () => {
    creationResources.delete(admission);
  };
}

export function registerAgentCreationClaimHandle(
  database: OpenClawAgentDatabase,
  options: OpenClawAgentDatabaseOptions,
): AgentCreationClaimScope | undefined {
  const scope = getActiveAgentCreationClaim(
    options.agentId,
    resolveOpenClawStateSqlitePath(options.env ?? process.env),
  );
  if (scope) {
    creationResources.set(database, scope);
  }
  return scope;
}

export function assertAgentCreationClaimAccess(
  database: AgentCreationClaimResource,
  options: OpenClawAgentDatabaseOptions,
): void {
  assertAgentCreationClaimCurrent(options);
  const owner = creationResources.get(database);
  if (!owner) {
    return;
  }
  const scope = getActiveAgentCreationClaim(
    options.agentId,
    resolveOpenClawStateSqlitePath(options.env ?? process.env),
  );
  if (owner !== scope) {
    throw new Error("Agent database belongs to an active agent creation claim.");
  }
}

export function assertAgentCreationClaimCurrent(options: OpenClawAgentDatabaseOptions): void {
  const scope = creationClaim.getStore();
  if (
    scope &&
    scope.kind === "host" &&
    !scope.isActive() &&
    scope.agentId === normalizeAgentId(options.agentId) &&
    scope.statePath === path.resolve(resolveOpenClawStateSqlitePath(options.env ?? process.env))
  ) {
    throw new Error("Agent creation claim is no longer active.");
  }
}

export function assertAgentCreationClaimAliases(options: OpenClawAgentDatabaseOptions): void {
  const pathname = resolveOpenClawAgentSqlitePath(options);
  for (const owned of creationResources.keys()) {
    if (isSameOpenClawAgentDatabasePath(owned.path, pathname)) {
      assertAgentCreationClaimAccess(owned, options);
    }
  }
}

export function releaseAgentCreationClaimHandle(database: OpenClawAgentDatabase): void {
  creationResources.delete(database);
}
