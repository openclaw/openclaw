import { err, ok, type Result } from "@openclaw/normalization-core/result";

/** Facts supplied by the host after route selection. An absent fact is unknown. */
export type ModelProfileFacts = Readonly<{
  artifactDigest?: string;
  providerId?: string;
  canonicalModelId?: string;
  wireModelId?: string;
  canonicalModelFamilyId?: string;
  modelSizeClass?: string;
  runtime?: string;
  task?: string;
  api?: string;
  endpointClass?: string;
  authMode?: string;
  classes?: ReadonlySet<string>;
}>;

type Match = boolean | undefined;

// The host projects admitted v2 data into these conditions. This interface
// carries no YAML, schema version dispatch, or catalogue normalization policy.
type Condition =
  | {
      fact: Exclude<keyof ModelProfileFacts, "wireModelId" | "classes">;
      anyOf: readonly string[];
    }
  | { fact: "classes"; anyOf: readonly string[] }
  | { fact: "wireModelId"; anyOf: readonly ({ exact: string } | { prefix: string })[] };

type BindingSelector =
  | { artifactDigest: string }
  | { canonicalModelId: string }
  | { providerId: string; canonicalModelFamilyId: string }
  | { classId: string }
  | { modelSizeClass: string };

type OwnerRequirement = Readonly<{ namespace: string; schemaVersion: number }>;

export type ModelProfile<T extends object> = Readonly<{
  id: string;
  packId: string;
  parentId?: string;
  applicability?: readonly Condition[];
  requiredOwners?: readonly OwnerRequirement[];
  // Supply projected atomic fields. Schema and owner projection handle nested
  // v2 settings and decide which task fields merge or get replaced on a mode change.
  fields: Readonly<Partial<T>>;
}>;

export type ModelProfileBinding = Readonly<{
  profileId: string;
  selector: BindingSelector;
  applicability?: readonly Condition[];
}>;

type Tier = "artifact" | "model" | "class" | "size";
type Source = Tier | "agent" | "global" | "baseline";

const TIERS: readonly Tier[] = ["artifact", "model", "class", "size"];

type FieldOrigin = Readonly<{
  kind: "base" | "authored";
  profileId: string;
  packId: string;
}>;

type Resolution<T extends object> = Readonly<{
  profileId: string;
  source: Source;
  ancestry: readonly string[];
  fields: Readonly<Partial<T>>;
  origins: ReadonlyMap<keyof T, FieldOrigin>;
  requiredOwners: readonly OwnerRequirement[];
}>;

type ExclusionReason = "mismatch" | "unknown";
type Exclusion = Readonly<{ profileId: string; reason: ExclusionReason }>;

type Selection<T extends object> = Readonly<{
  selected?: Resolution<T>;
  excluded: readonly Exclusion[];
}>;

type ResolutionError =
  | { kind: "missing-profile" | "cyclic-ancestry"; profileId: string }
  | { kind: "inapplicable"; profileId: string; reason: ExclusionReason }
  | { kind: "ambiguous"; tier: Tier; profileIds: readonly string[] }
  | { kind: "unsupported-owner"; profileId: string; requirement: OwnerRequirement }
  | {
      kind: "owner-version-conflict";
      profileId: string;
      namespace: string;
      inheritedVersion: number;
      declaredVersion: number;
    };

type Options<T extends object> = Readonly<{
  profiles: ReadonlyMap<string, ModelProfile<T>>;
  bindings: readonly ModelProfileBinding[];
  facts: ModelProfileFacts;
  baseProfileId?: string;
  baseline?: string;
  agentSelection?: string;
  globalSelection?: string;
  supportsOwner?: (requirement: OwnerRequirement, ancestry: readonly ModelProfile<T>[]) => boolean;
}>;

function exclusionReason(match: false | undefined): ExclusionReason {
  return match === undefined ? "unknown" : "mismatch";
}

function matchExact(actual: string | undefined, expected: string): Match {
  return actual === undefined ? undefined : actual === expected;
}

function matchBinding(selector: BindingSelector, facts: ModelProfileFacts): readonly [Tier, Match] {
  if ("artifactDigest" in selector) {
    return ["artifact", matchExact(facts.artifactDigest, selector.artifactDigest)];
  }
  if ("canonicalModelId" in selector) {
    return ["model", matchExact(facts.canonicalModelId, selector.canonicalModelId)];
  }
  if ("canonicalModelFamilyId" in selector) {
    const provider = matchExact(facts.providerId, selector.providerId);
    const family = matchExact(facts.canonicalModelFamilyId, selector.canonicalModelFamilyId);
    return ["class", intersectMatch(provider, family)];
  }
  if ("classId" in selector) {
    return ["class", facts.classes && facts.classes.has(selector.classId)];
  }
  return ["size", matchExact(facts.modelSizeClass, selector.modelSizeClass)];
}

function matchCondition(condition: Condition, facts: ModelProfileFacts): Match {
  if (condition.fact === "classes") {
    const classes = facts.classes;
    return classes && condition.anyOf.some((id) => classes.has(id));
  }
  if (condition.fact === "wireModelId") {
    const id = facts.wireModelId;
    return id === undefined
      ? undefined
      : condition.anyOf.some((rule) =>
          "exact" in rule ? id === rule.exact : id.startsWith(rule.prefix),
        );
  }
  const value = facts[condition.fact];
  return value === undefined ? undefined : condition.anyOf.includes(value);
}

function intersectMatch(left: Match, right: Match): Match {
  if (left === false || right === false) {
    return false;
  }
  return left === undefined || right === undefined ? undefined : true;
}

function getAncestry<T extends object>(
  profiles: Options<T>["profiles"],
  leafId: string,
): Result<ModelProfile<T>[], ResolutionError> {
  const seen = new Set<string>();
  const ancestry: ModelProfile<T>[] = [];
  for (let id: string | undefined = leafId; id !== undefined;) {
    if (seen.has(id)) {
      return err({ kind: "cyclic-ancestry", profileId: id });
    }
    const profile: ModelProfile<T> | undefined = profiles.get(id);
    if (!profile) {
      return err({ kind: "missing-profile", profileId: id });
    }
    seen.add(id);
    ancestry.push(profile);
    id = profile.parentId;
  }
  return ok(ancestry.reverse());
}

function materialize<T extends object>(
  options: Options<T>,
  profileId: string,
  ancestry: readonly ModelProfile<T>[],
  source: Source,
): Result<Resolution<T>, ResolutionError> {
  let fields: Partial<T> = {};
  const origins = new Map<keyof T, FieldOrigin>();
  const requiredOwners = new Map<string, OwnerRequirement>();
  for (const profile of ancestry) {
    fields = { ...fields, ...profile.fields };
    const origin: FieldOrigin = {
      kind: profile.id === options.baseProfileId ? "base" : "authored",
      profileId: profile.id,
      packId: profile.packId,
    };
    for (const field of Object.keys(profile.fields) as (keyof T)[]) {
      origins.set(field, origin);
    }
    for (const requirement of profile.requiredOwners ?? []) {
      const previous = requiredOwners.get(requirement.namespace);
      if (previous && previous.schemaVersion !== requirement.schemaVersion) {
        return err({
          kind: "owner-version-conflict",
          profileId,
          namespace: requirement.namespace,
          inheritedVersion: previous.schemaVersion,
          declaredVersion: requirement.schemaVersion,
        });
      }
      requiredOwners.set(requirement.namespace, requirement);
    }
  }
  // Requirements constrain the selected profile. They cannot make a lower
  // tier eligible after selection or grant capability to the selected route.
  for (const requirement of requiredOwners.values()) {
    if (!options.supportsOwner?.(requirement, ancestry)) {
      return err({ kind: "unsupported-owner", profileId, requirement });
    }
  }
  return ok({
    profileId,
    source,
    ancestry: ancestry.map((profile) => profile.id),
    fields,
    origins,
    requiredOwners: [...requiredOwners.values()],
  });
}

/**
 * Resolve a profile for an already selected route. The caller admits and freezes
 * registry data before publishing it for runtime use. Field values keep those references.
 */
export function resolveModelProfile<T extends object>(
  options: Options<T>,
): Result<Selection<T>, ResolutionError> {
  const excluded: Exclusion[] = [];

  function readCandidate(
    profileId: string,
    bindingConditions: readonly Condition[] = [],
  ): Result<{ ancestry: readonly ModelProfile<T>[]; applicable: Match }, ResolutionError> {
    const ancestry = getAncestry(options.profiles, profileId);
    if (!ancestry.ok) {
      return ancestry;
    }
    const conditions = [
      ...bindingConditions,
      ...ancestry.value.flatMap((profile) => profile.applicability ?? []),
    ];
    return ok({
      ancestry: ancestry.value,
      applicable: conditions.reduce<Match>(
        (match, condition) => intersectMatch(match, matchCondition(condition, options.facts)),
        true,
      ),
    });
  }

  function select(
    profileId: string,
    ancestry: readonly ModelProfile<T>[],
    source: Source,
  ): Result<Selection<T>, ResolutionError> {
    const result = materialize(options, profileId, ancestry, source);
    return result.ok ? ok({ selected: result.value, excluded }) : result;
  }

  const explicit = options.agentSelection ?? options.globalSelection;
  if (explicit !== undefined && explicit !== "auto") {
    const candidate = readCandidate(explicit);
    if (!candidate.ok) {
      return candidate;
    }
    if (candidate.value.applicable !== true) {
      return err({
        kind: "inapplicable",
        profileId: explicit,
        reason: exclusionReason(candidate.value.applicable),
      });
    }
    const source = options.agentSelection === undefined ? "global" : "agent";
    return select(explicit, candidate.value.ancestry, source);
  }

  const matching = new Map<Tier, { profileId: string; ancestry: readonly ModelProfile<T>[] }[]>();
  for (const binding of options.bindings) {
    const [tier, match] = matchBinding(binding.selector, options.facts);
    if (match !== true) {
      if (match === undefined) {
        excluded.push({ profileId: binding.profileId, reason: "unknown" });
      }
      continue;
    }
    const candidate = readCandidate(binding.profileId, binding.applicability);
    if (!candidate.ok) {
      return candidate;
    }
    if (candidate.value.applicable !== true) {
      excluded.push({
        profileId: binding.profileId,
        reason: exclusionReason(candidate.value.applicable),
      });
      continue;
    }
    const list = matching.get(tier) ?? [];
    list.push({ profileId: binding.profileId, ancestry: candidate.value.ancestry });
    matching.set(tier, list);
  }
  for (const tier of TIERS) {
    const candidates = matching.get(tier) ?? [];
    const [selected, ...others] = candidates;
    if (!selected) {
      continue;
    }
    if (others.length > 0) {
      return err({
        kind: "ambiguous",
        tier,
        profileIds: candidates.map(({ profileId }) => profileId),
      });
    }
    return select(selected.profileId, selected.ancestry, tier);
  }
  if (options.baseline !== undefined) {
    const candidate = readCandidate(options.baseline);
    if (!candidate.ok) {
      return candidate;
    }
    if (candidate.value.applicable === true) {
      return select(options.baseline, candidate.value.ancestry, "baseline");
    }
    excluded.push({
      profileId: options.baseline,
      reason: exclusionReason(candidate.value.applicable),
    });
  }
  return ok({ excluded });
}
