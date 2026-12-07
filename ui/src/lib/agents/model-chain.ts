import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import { normalizeAgentModelRefForConfig } from "../../../../src/config/model-input.js";

/** One editable entry of an agent's model chain. */
export type ModelChainEntry = {
  /** `provider/model` ref without the auth-profile suffix. */
  model: string;
  /** Auth-profile key (`provider:name`), or "" for the provider default. */
  profile: string;
  /** Reasoning level, or "" to inherit the agent/default level. */
  thinking: string;
};

/** Per-entry chain validation issue; `null` marks a valid entry. */
export type ModelChainIssue =
  | "duplicate"
  | "unknownProfile"
  | "profileProviderMismatch"
  | "profileWithoutModel"
  | "thinkingWithoutModel";

export function emptyModelChainEntry(): ModelChainEntry {
  return { model: "", profile: "", thinking: "" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The provider a stored ref names, lowercased; empty when the ref has no provider part. */
function modelProviderOf(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) {
    return "";
  }
  const slash = trimmed.indexOf("/");
  return (slash > 0 ? trimmed.slice(0, slash) : "").trim().toLowerCase();
}

/** The provider an auth-profile key belongs to (`<provider>:<name>`). */
function profileProviderOf(profile: string): string {
  const colon = profile.trim().indexOf(":");
  return (colon > 0 ? profile.trim().slice(0, colon) : profile.trim()).toLowerCase();
}

/** Reads the known auth-profile keys from an authoring config object. */
export function readKnownAuthProfiles(config: unknown): Set<string> {
  if (!isRecord(config)) {
    return new Set();
  }
  const auth = config.auth;
  const profiles = isRecord(auth) ? auth.profiles : null;
  return new Set(profiles ? Object.keys(profiles) : []);
}

function normalizeEntryModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) {
    return "";
  }
  const { model: bare } = splitTrailingAuthProfile(trimmed);
  return normalizeAgentModelRefForConfig(bare);
}

/** Splits a stored ref (`provider/model[@provider:profile]`) into a chain entry. */
export function modelChainEntryFromRef(ref: string): ModelChainEntry {
  const { model, profile } = splitTrailingAuthProfile(ref);
  return { model: model.trim(), profile: profile ?? "", thinking: "" };
}

/** Rebuilds the stored ref from a chain entry, keeping the auth-profile suffix. */
export function modelChainEntryToRef(entry: ModelChainEntry): string {
  const model = entry.model.trim();
  if (!model) {
    return "";
  }
  const profile = entry.profile.trim();
  return profile ? `${model}@${profile}` : model;
}

/** Stored ref without the reasoning level: the identity used for duplicate checks. */
export function modelChainEntryKey(entry: ModelChainEntry): string {
  const ref = modelChainEntryToRef(entry);
  const { model, profile } = splitTrailingAuthProfile(ref);
  return `${model.toLowerCase()}|${profile?.toLowerCase() ?? ""}`;
}

/** Reads the authored primary entry; a missing primary reads as an empty (inherit) entry. */
export function readModelChainPrimary(setting: unknown): ModelChainEntry {
  if (typeof setting === "string") {
    return modelChainEntryFromRef(setting);
  }
  if (!isRecord(setting)) {
    return emptyModelChainEntry();
  }
  const thinking = typeof setting.primaryThinking === "string" ? setting.primaryThinking : "";
  if (typeof setting.primary !== "string" || !setting.primary.trim()) {
    return { ...emptyModelChainEntry(), thinking };
  }
  return { ...modelChainEntryFromRef(setting.primary), thinking };
}

/** Reads the authored fallback entries in order, including their reasoning levels. */
export function readModelChainFallbacks(setting: unknown): ModelChainEntry[] {
  if (!isRecord(setting) || !Array.isArray(setting.fallbacks)) {
    return [];
  }
  const entries: ModelChainEntry[] = [];
  for (const raw of setting.fallbacks) {
    if (typeof raw === "string") {
      const entry = modelChainEntryFromRef(raw);
      if (entry.model) {
        entries.push(entry);
      }
      continue;
    }
    if (!isRecord(raw) || typeof raw.model !== "string") {
      continue;
    }
    const entry = modelChainEntryFromRef(raw.model);
    if (!entry.model) {
      continue;
    }
    entries.push({
      ...entry,
      thinking: typeof raw.thinking === "string" ? raw.thinking : "",
    });
  }
  return entries;
}

/**
 * Builds the stored model setting from the edited chain, preserving the authored shape.
 *
 * `original` is the current stored `model` setting, when the caller has it. It keeps an
 * unrelated edit lossless: a bare-string primary stays a bare string, a `{ primary }`
 * object stays an object, and an authored (even empty) `fallbacks` list stays authored so
 * clearing the last fallback never re-inherits the global chain or drops the primary.
 */
export function buildModelChainSetting(
  primary: ModelChainEntry,
  fallbacks: readonly ModelChainEntry[],
  original?: unknown,
): unknown {
  const primaryRef = buildEntryRef(primary);
  const primaryThinking = primary.thinking.trim();
  const fallbackEntries = fallbacks
    .filter((entry) => entry.model.trim())
    .map((entry) => {
      const ref = buildEntryRef(entry);
      const thinking = entry.thinking.trim();
      return thinking ? { model: ref, thinking } : ref;
    });
  const hadFallbacksKey = isRecord(original) && Object.hasOwn(original, "fallbacks");
  const hasPrimary = Boolean(primaryRef || primaryThinking);
  if (!hasPrimary && fallbackEntries.length === 0) {
    // Keep the authored fallback list so inherited/global fallbacks stay suppressed.
    return hadFallbacksKey ? { fallbacks: [] } : undefined;
  }
  if (primaryRef && !primaryThinking && fallbackEntries.length === 0 && !hadFallbacksKey) {
    // A brand-new or bare-string chain keeps the bare-string primary shape.
    return original === undefined || typeof original === "string"
      ? primaryRef
      : { primary: primaryRef };
  }
  return {
    ...(primaryRef ? { primary: primaryRef } : {}),
    ...(primaryThinking ? { primaryThinking } : {}),
    ...(fallbackEntries.length || hadFallbacksKey ? { fallbacks: fallbackEntries } : {}),
  };
}

function buildEntryRef(entry: ModelChainEntry): string {
  const model = normalizeEntryModel(entry.model);
  if (!model) {
    return "";
  }
  const profile = entry.profile.trim();
  return profile ? `${model}@${profile}` : model;
}

/** Validates the ordered entries, returning one issue per entry (or `null`). */
export function validateModelChain(
  entries: readonly ModelChainEntry[],
  knownProfiles: ReadonlySet<string>,
): (ModelChainIssue | null)[] {
  const seen = new Set<string>();
  return entries.map((entry) => {
    if (!entry.model.trim()) {
      if (entry.profile.trim()) {
        return "profileWithoutModel";
      }
      return entry.thinking.trim() ? "thinkingWithoutModel" : null;
    }
    if (entry.profile.trim() && !knownProfiles.has(entry.profile.trim())) {
      return "unknownProfile";
    }
    const provider = modelProviderOf(entry.model);
    if (entry.profile.trim() && provider && profileProviderOf(entry.profile) !== provider) {
      return "profileProviderMismatch";
    }
    const key = modelChainEntryKey(entry);
    if (seen.has(key)) {
      return "duplicate";
    }
    seen.add(key);
    return null;
  });
}
