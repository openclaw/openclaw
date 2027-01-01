import { isDeepStrictEqual } from "node:util";
import { registerOpenClawStateDatabaseAsyncResource } from "../../state/openclaw-state-db-cache.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { sandboxRegistryPublication } from "./registry-publication.js";
import {
  assertSandboxRegistryGenerationCurrent,
  rowToBrowserEntry,
  rowToContainerEntry,
  sameSandboxRegistryGeneration,
} from "./registry.kernel.js";
import type { SandboxBrowserRegistryEntry, SandboxRegistryEntry } from "./registry.types.js";

type Entry = SandboxRegistryEntry | SandboxBrowserRegistryEntry;
type Kind = "container" | "browser";
type Facts = { revision: number; entries: Map<string, Entry | null> };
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

sandboxRegistryPublication.subscribeFacts((change) => {
  if ("kind" in change) {
    if (change.kind === "unknown") {
      const facts = databases.get(String(change.identity));
      if (facts) {
        facts.revision++;
        facts.entries.clear();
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
    facts.entries.set(
      key,
      fact.kind === "postimage"
        ? fact.value.registry_kind === "container"
          ? rowToContainerEntry(fact.value)
          : rowToBrowserEntry(fact.value)
        : null,
    );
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
  options: { path?: string; env?: NodeJS.ProcessEnv; requireUnchangedUse?: boolean } = {},
): void {
  const current = currentFact(entry, kind, options);
  if (
    !current ||
    !sameSandboxRegistryGeneration(current, entry) ||
    (options.requireUnchangedUse && current.lastUsedAtMs !== entry.lastUsedAtMs)
  ) {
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
    !isDeepStrictEqual(current.backendTarget, entry.backendTarget) ||
    current.dockerDaemonId !== entry.dockerDaemonId ||
    current.instanceId !== entry.instanceId ||
    current.configHash !== entry.configHash
  ) {
    throw new Error("Sandbox browser workspace owner changed");
  }
}
