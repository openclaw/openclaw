import { resolveRuntimeConfigCacheKey } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../../state/openclaw-state-db-cache.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { getSandboxHostPathPolicyKey } from "./host-paths.js";
import { sandboxRegistryPublication } from "./registry-publication.js";
import {
  assertSandboxRegistryGenerationCurrent,
  rowToBrowserEntry,
  rowToContainerEntry,
  sameSandboxRegistryGeneration,
} from "./registry.kernel.js";
import type { SandboxBrowserRegistryEntry, SandboxRegistryEntry } from "./registry.types.js";
import type { SandboxConfig } from "./types.js";

type Entry = SandboxRegistryEntry | SandboxBrowserRegistryEntry;
type Kind = "container" | "browser";
type Facts = {
  revision: number;
  entries: Map<string, Entry | null>;
  workspaceAdmissions?: { selection: string; verified: Set<string> };
};
const databases = new Map<string, Facts>();
const keyFor = (kind: Kind, name: string) => JSON.stringify([kind, name]);

function factsFor(identity: string): Facts {
  let facts = databases.get(identity);
  if (!facts) {
    facts = { revision: 0, entries: new Map() };
    databases.set(identity, facts);
  }
  return facts;
}

function preservesLegacyWorkspaceAdmission(
  previous: SandboxRegistryEntry | null | undefined,
  next: SandboxRegistryEntry,
): boolean {
  if (!previous) {
    return false;
  }
  const { runtimeState: before, ...oldEntry } = previous;
  const { runtimeState: after, ...newEntry } = next;
  return (
    (before === after || after === "removing" || after === "removing-pending") &&
    sameSandboxRegistryGeneration(oldEntry, newEntry)
  );
}

sandboxRegistryPublication.subscribeFacts((change) => {
  if ("kind" in change) {
    if (change.kind === "unknown") {
      const facts = databases.get(String(change.identity));
      if (facts) {
        facts.revision++;
        facts.entries.clear();
        facts.workspaceAdmissions = undefined;
      }
    }
    return;
  }
  if (change.facts.size === 0) {
    return;
  }
  const facts = factsFor(String(change.source.identity));
  facts.revision++;
  for (const [key, fact] of change.facts) {
    const entry =
      fact.kind === "postimage"
        ? fact.value.registry_kind === "container"
          ? rowToContainerEntry(fact.value)
          : rowToBrowserEntry(fact.value)
        : null;
    if (
      fact.kind === "unknown" ||
      (entry &&
        entry.workspaceLayoutVersion !== 1 &&
        (!("backendId" in entry) ||
          !entry.backendId ||
          entry.backendId === "docker" ||
          entry.backendId === "podman") &&
        !preservesLegacyWorkspaceAdmission(facts.entries.get(key), entry))
    ) {
      facts.workspaceAdmissions = undefined;
    }
    facts.entries.set(key, entry);
  }
});

registerOpenClawStateDatabaseAsyncResource({
  async close(identity) {
    if (identity) {
      databases.delete(identity.key);
    } else {
      databases.clear();
    }
  },
});

export function captureSandboxRegistryFacts(context: OpenClawStateWorkerContext) {
  const facts = factsFor(context.admission.identity.key);
  const revision = facts.revision;
  return <T extends Entry>(kind: Kind, entries: T[]): T[] => {
    const current = factsFor(context.admission.identity.key);
    for (const entry of entries) {
      const key = keyFor(kind, entry.containerName);
      if (current === facts && facts.revision === revision) {
        current.entries.set(key, structuredClone(entry));
      }
    }
    return entries;
  };
}

export function resetSandboxWorkspaceRuntimeAdmissions(context: OpenClawStateWorkerContext) {
  const facts = databases.get(context.admission.identity.key);
  if (facts) {
    facts.workspaceAdmissions = undefined;
  }
}

export function captureSandboxWorkspaceRuntimeAdmission(
  params: { config: OpenClawConfig; cfg: SandboxConfig } & (
    | { rootDir: string; workspaceDir: string }
    | { rootDir?: never; workspaceDir?: never }
  ),
) {
  const context = captureOpenClawStateReadWorkerContext();
  const facts = factsFor(context.admission.identity.key);
  const env = process.env;
  const selection = JSON.stringify([
    resolveRuntimeConfigCacheKey(params.config),
    env.DOCKER_CONTEXT,
    env.DOCKER_HOST,
    env.DOCKER_CONFIG,
    env.DOCKER_TLS,
    env.DOCKER_TLS_VERIFY,
    env.DOCKER_CERT_PATH,
    env.CONTAINER_CONNECTION,
    env.CONTAINER_HOST,
    env.CONTAINER_SSHKEY,
    env.CONTAINERS_CONF,
    env.PODMAN_CONNECTIONS_CONF,
    env.PATH,
  ]);
  const admissions =
    facts.workspaceAdmissions?.selection === selection
      ? facts.workspaceAdmissions
      : (facts.workspaceAdmissions = { selection, verified: new Set<string>() });
  const key = JSON.stringify(
    params.rootDir === undefined
      ? [params.cfg.backend]
      : [
          getSandboxHostPathPolicyKey(params.rootDir),
          getSandboxHostPathPolicyKey(params.workspaceDir),
          params.cfg.backend,
          params.cfg.docker.workdir,
        ],
  );
  return {
    get verified() {
      return (
        facts.workspaceAdmissions === admissions &&
        context.admission.isCurrent() &&
        admissions.verified.has(key)
      );
    },
    clear() {
      admissions.verified.delete(key);
    },
    record() {
      if (facts.workspaceAdmissions === admissions && context.admission.isCurrent()) {
        admissions.verified.add(key);
      }
    },
  };
}

function currentFact(
  entry: Entry,
  kind: Kind,
  options: { path?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const { admission } = captureOpenClawStateReadWorkerContext(options);
  admission.assertCurrent();
  return databases.get(admission.identity.key)?.entries.get(keyFor(kind, entry.containerName));
}

export function assertSandboxRegistryRetirementCurrent(
  kind: Kind,
  entry: Entry,
  options: { path?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  const current = currentFact(entry, kind, options);
  if (!current || !sameSandboxRegistryGeneration(current, entry)) {
    throw new Error("Sandbox runtime generation changed during retirement");
  }
}

export function assertSandboxRegistryFactsCurrent(entry: Entry, kind: Kind): void {
  const current = currentFact(entry, kind);
  if (kind === "container") {
    assertSandboxRegistryGenerationCurrent(current ?? null, entry);
    return;
  }
  if (
    !current ||
    current.sessionKey !== entry.sessionKey ||
    current.createdAtMs !== entry.createdAtMs ||
    current.workspaceDir !== entry.workspaceDir ||
    current.configHash !== entry.configHash
  ) {
    throw new Error("Sandbox browser workspace owner changed");
  }
}
