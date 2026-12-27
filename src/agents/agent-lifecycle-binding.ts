import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SqliteCommittedFact } from "../infra/sqlite-commit-receipt.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { bindAgentDatabaseAdmissionRefusalReader } from "../state/agent-database-admission.js";
import { agentDeletionJournalPublication } from "../state/agent-deletion-journal-publication.js";
import type { AgentLifecycleStoreFacts } from "../state/agent-lifecycle-read.worker.js";
import { agentProvenancePublication } from "../state/agent-provenance-publication.js";
import type { AgentProvenance } from "../state/agent-provenance.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db-contract.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import type { StateDomainChange } from "../state/state-domain-publication.js";
import { resolveAgentConfig } from "./agent-scope-config.js";

export type AgentLifecycleBinding = Readonly<{
  agentId: string;
  provenance: AgentProvenance | null;
}>;

type LifecycleFacts = Partial<AgentLifecycleStoreFacts>;
type LifecycleStore = {
  context: OpenClawStateWorkerContext;
  agents: Map<string, LifecycleFacts>;
};

const lifecycleStores = resolveGlobalSingleton(
  Symbol.for("openclaw.agentLifecycleStores"),
  () => {
    const stores = new Map<string, LifecycleStore>();
    function applyFacts<T>(
      change: StateDomainChange<T>,
      project: (fact: SqliteCommittedFact<T>) => LifecycleFacts,
    ) {
      for (const store of stores.values()) {
        if (change.kind === "committed") {
          if (change.receipt.source.identity !== store.context.admission.identity.key) {
            continue;
          }
          for (const [agentId, fact] of change.receipt.facts) {
            if (fact.kind !== "unchanged") {
              store.agents.set(agentId, {
                ...store.agents.get(agentId),
                ...project(fact),
              });
            }
          }
        } else if (
          change.kind === "unknown" &&
          change.identity === store.context.admission.identity.key
        ) {
          for (const [agentId, facts] of store.agents) {
            store.agents.set(agentId, { ...facts, ...project({ kind: "unknown" }) });
          }
        }
      }
    }
    agentProvenancePublication.subscribeFacts((change) =>
      applyFacts(change, (fact) => ({
        provenance:
          fact.kind === "postimage" ? fact.value : fact.kind === "absent" ? null : undefined,
      })),
    );
    agentDeletionJournalPublication.subscribeFacts((change) =>
      applyFacts(change, (fact) => ({
        deletionBlocked:
          fact.kind === "postimage" ? true : fact.kind === "absent" ? false : undefined,
      })),
    );
    return stores;
  },
  (stores) => stores.clear(),
);

function knownLifecycleFacts(facts: LifecycleFacts | undefined): facts is AgentLifecycleStoreFacts {
  return facts?.deletionBlocked !== undefined && facts.provenance !== undefined;
}

async function readLifecycleFactsInWorker(
  agentId: string,
  options: OpenClawStateDatabaseOptions,
): Promise<AgentLifecycleStoreFacts> {
  const context = captureOpenClawStateReadWorkerContext({
    path: options.database?.path ?? options.path,
    env: options.env,
  });
  let store = lifecycleStores.get(context.admission.databasePath);
  if (!store || store.context.admission.identity.key !== context.admission.identity.key) {
    store = { context, agents: new Map() };
    lifecycleStores.set(context.admission.databasePath, store);
  } else {
    store.context = context;
  }
  const prepared = store.agents.get(agentId);
  if (knownLifecycleFacts(prepared)) {
    return prepared;
  }
  const pending = prepared ?? {};
  store.agents.set(agentId, pending);
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "agentLifecycle.read", input: agentId },
    { context, current: true },
  );
  context.admission.assertCurrent();
  const observed = store.agents.get(agentId);
  if (observed === pending) {
    const facts = reply?.facts ?? { deletionBlocked: false, provenance: null };
    store.agents.set(agentId, facts);
    return facts;
  }
  return knownLifecycleFacts(observed) ? observed : { deletionBlocked: true, provenance: null };
}

function bindLifecycleAdmission(agentId: string, options: OpenClawStateDatabaseOptions) {
  const readRefusal = bindAgentDatabaseAdmissionRefusalReader(options);
  return (config: OpenClawConfig) =>
    Boolean(resolveAgentConfig(config, agentId)) && !readRefusal(agentId);
}

export async function captureAgentLifecycleBinding(
  getConfig: () => OpenClawConfig,
  agentId: string,
  options: OpenClawStateDatabaseOptions = {},
): Promise<AgentLifecycleBinding | undefined> {
  const capturedOptions = {
    path: options.database?.path ?? options.path,
    env: { ...(options.env ?? process.env) },
  };
  const id = normalizeAgentId(agentId);
  const admitted = bindLifecycleAdmission(id, capturedOptions);
  if (!admitted(getConfig())) {
    return undefined;
  }
  const facts = await readLifecycleFactsInWorker(id, capturedOptions);
  if (facts.deletionBlocked || !admitted(getConfig())) {
    return undefined;
  }
  return Object.freeze({ agentId: id, provenance: structuredClone(facts.provenance) });
}

export async function matchesAgentLifecycleBindingAsync(
  getConfig: () => OpenClawConfig,
  binding: AgentLifecycleBinding,
  options: OpenClawStateDatabaseOptions = {},
): Promise<boolean> {
  const capturedBinding = structuredClone(binding);
  const capturedOptions = {
    path: options.database?.path ?? options.path,
    env: { ...(options.env ?? process.env) },
  };
  const id = normalizeAgentId(capturedBinding.agentId);
  const admitted = bindLifecycleAdmission(id, capturedOptions);
  if (id !== capturedBinding.agentId || !admitted(getConfig())) {
    return false;
  }
  const facts = await readLifecycleFactsInWorker(id, capturedOptions);
  return (
    !facts.deletionBlocked &&
    admitted(getConfig()) &&
    isDeepStrictEqual(facts.provenance, capturedBinding.provenance)
  );
}

export function matchesAgentLifecycleBinding(
  config: OpenClawConfig,
  binding: AgentLifecycleBinding,
  options: OpenClawStateDatabaseOptions = {},
): boolean {
  return bindAgentLifecycleMatcher(binding, options)(config);
}

export function bindAgentLifecycleMatcher(
  binding: AgentLifecycleBinding,
  options: OpenClawStateDatabaseOptions = {},
) {
  const id = normalizeAgentId(binding.agentId);
  const admitted = bindLifecycleAdmission(id, options);
  const pathname = path.resolve(
    options.database?.path ??
      options.path ??
      resolveOpenClawStateSqlitePath(options.env ?? process.env),
  );
  return (config: OpenClawConfig) => {
    if (id !== binding.agentId || !admitted(config)) {
      return false;
    }
    const store = lifecycleStores.get(pathname);
    try {
      store?.context.admission.assertCurrent();
    } catch {
      return false;
    }
    const facts = store?.agents.get(id);
    return (
      knownLifecycleFacts(facts) &&
      !facts.deletionBlocked &&
      isDeepStrictEqual(facts.provenance, binding.provenance)
    );
  };
}
