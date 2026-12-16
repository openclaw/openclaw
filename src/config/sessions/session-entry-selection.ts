import { resolveSessionAuthProfileOverrideSource } from "./auth-profile-override-provenance.js";
import { hasSessionActiveAutoModelFallback } from "./model-override-provenance.js";
import type {
  SessionPatchProjectionSnapshot,
  SessionPatchProjectionTarget,
} from "./session-accessor.types.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

export class SessionLabelOwnerIndex {
  readonly #owners = new Map<string, Set<string>>();

  constructor(private readonly store: Record<string, SessionEntry>) {
    for (const [sessionKey, entry] of Object.entries(this.store)) {
      this.#add(sessionKey, entry.label);
    }
  }

  isLabelInUse(label: string, excludedKeys: readonly string[]): boolean {
    return !this.findOwners(label, excludedKeys).next().done;
  }

  *findOwners(label: string, excludedKeys: readonly string[]): Generator<string, void> {
    for (const sessionKey of this.#owners.get(label) ?? []) {
      if (!excludedKeys.includes(sessionKey)) {
        yield sessionKey;
      }
    }
  }

  replaceEntry(
    candidateKeys: readonly string[],
    primaryKey: string,
    entry: SessionEntry,
  ): SessionEntry {
    for (const sessionKey of new Set([...candidateKeys, primaryKey])) {
      const label = this.store[sessionKey]?.label;
      if (label !== undefined) {
        this.#owners.get(label)?.delete(sessionKey);
      }
      delete this.store[sessionKey];
    }
    this.store[primaryKey] = entry;
    this.#add(primaryKey, entry.label);
    return entry;
  }

  #add(sessionKey: string, label: string | undefined): void {
    if (label === undefined) {
      return;
    }
    const owners = this.#owners.get(label) ?? new Set<string>();
    owners.add(sessionKey);
    this.#owners.set(label, owners);
  }
}

type SessionModelOverrideSelection = Pick<
  SessionEntry,
  | "modelOverride"
  | "providerOverride"
  | "modelOverrideSource"
  | "subscriptionOnly"
  | "modelOverrideRouteResolution"
  | "agentRuntimeOverride"
  | "agentRuntimeOverrideSource"
>;

export function selectSessionModelOverride(
  entry: Partial<SessionModelOverrideSelection>,
): SessionModelOverrideSelection {
  return {
    modelOverride: entry.modelOverride,
    providerOverride: entry.providerOverride,
    modelOverrideSource: entry.modelOverrideSource,
    ...(entry.subscriptionOnly ? { subscriptionOnly: true } : {}),
    modelOverrideRouteResolution: entry.modelOverrideRouteResolution,
    agentRuntimeOverride: entry.agentRuntimeOverride,
    agentRuntimeOverrideSource: entry.agentRuntimeOverrideSource,
  };
}

export function inheritSessionSelection(
  parentEntry: SessionEntry | undefined,
): Partial<InternalSessionEntry> {
  if (!parentEntry) {
    return {};
  }
  const authProfileOverrideSource = resolveSessionAuthProfileOverrideSource(parentEntry);
  const inheritModelSelection = !hasSessionActiveAutoModelFallback(parentEntry);
  const inheritAuthProfile =
    inheritModelSelection ||
    authProfileOverrideSource === "user" ||
    authProfileOverrideSource === "user-link";
  return {
    ...(inheritModelSelection && parentEntry.providerOverride
      ? { providerOverride: parentEntry.providerOverride }
      : {}),
    ...(inheritModelSelection && parentEntry.modelOverride
      ? { modelOverride: parentEntry.modelOverride }
      : {}),
    ...(inheritModelSelection && parentEntry.modelOverrideSource
      ? { modelOverrideSource: parentEntry.modelOverrideSource }
      : {}),
    ...(inheritModelSelection && parentEntry.modelOverrideRouteResolution
      ? { modelOverrideRouteResolution: parentEntry.modelOverrideRouteResolution }
      : {}),
    ...(inheritModelSelection && parentEntry.agentRuntimeOverride
      ? {
          agentRuntimeOverride: parentEntry.agentRuntimeOverride,
          ...(parentEntry.subscriptionOnly ? { subscriptionOnly: true } : {}),
          ...(parentEntry.agentRuntimeOverrideSource
            ? { agentRuntimeOverrideSource: parentEntry.agentRuntimeOverrideSource }
            : {}),
        }
      : {}),
    ...(parentEntry.contextWindow ? { contextWindow: parentEntry.contextWindow } : {}),
    ...(parentEntry.thinkingLevel ? { thinkingLevel: parentEntry.thinkingLevel } : {}),
    ...(parentEntry.cyberAccessProgram !== undefined
      ? { cyberAccessProgram: parentEntry.cyberAccessProgram }
      : {}),
    ...(parentEntry.fastMode !== undefined ? { fastMode: parentEntry.fastMode } : {}),
    ...(parentEntry.toolOverrides ? { toolOverrides: parentEntry.toolOverrides } : {}),
    ...(parentEntry.verboseLevel ? { verboseLevel: parentEntry.verboseLevel } : {}),
    ...(parentEntry.traceLevel ? { traceLevel: parentEntry.traceLevel } : {}),
    ...(parentEntry.reasoningLevel ? { reasoningLevel: parentEntry.reasoningLevel } : {}),
    ...(parentEntry.elevatedLevel ? { elevatedLevel: parentEntry.elevatedLevel } : {}),
    ...(inheritAuthProfile && authProfileOverrideSource && parentEntry.authProfileOverride
      ? { authProfileOverride: parentEntry.authProfileOverride }
      : {}),
    ...(inheritAuthProfile && authProfileOverrideSource ? { authProfileOverrideSource } : {}),
  };
}

export function resolveProjectionExistingEntry(
  snapshot: SessionPatchProjectionSnapshot,
  target: SessionPatchProjectionTarget,
): SessionEntry | undefined {
  const candidateKeys = target.candidateKeys ?? [target.primaryKey];
  let freshest: SessionEntry | undefined;
  for (const candidateKey of candidateKeys) {
    const entry = snapshot.store[candidateKey];
    if (entry && (!freshest || (entry.updatedAt ?? 0) > (freshest.updatedAt ?? 0))) {
      freshest = entry;
    }
  }
  return freshest ? structuredClone(freshest) : undefined;
}
