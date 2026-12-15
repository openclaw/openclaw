import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { normalizeToolPolicyName } from "../../tool-policy.js";

function resolveCaseInsensitiveAllowedToolName(
  rawName: string,
  allowedToolNames: Iterable<string>,
): string | null {
  const folded = normalizeLowercaseStringOrEmpty(rawName);
  let caseInsensitiveMatch: string | null = null;
  for (const name of allowedToolNames) {
    if (normalizeLowercaseStringOrEmpty(name) !== folded) {
      continue;
    }
    if (caseInsensitiveMatch && caseInsensitiveMatch !== name) {
      return null;
    }
    caseInsensitiveMatch = name;
  }
  return caseInsensitiveMatch;
}

export type ToolCallGuard = {
  reservedToolNames?: readonly string[];
  isCallable?: (name: string) => boolean | undefined;
};

export function findDeclaredTool(
  name: string,
  tools?: readonly { name: string }[],
  guard?: ToolCallGuard,
) {
  if (!name || !tools?.length) {
    return undefined;
  }
  let declared = tools.find((tool) => tool.name === name);
  if (!declared) {
    const match = resolveCaseInsensitiveAllowedToolName(
      name,
      tools.map((tool) => tool.name),
    );
    declared = match ? tools.find((tool) => tool.name === match) : undefined;
  }
  if (!declared) {
    return undefined;
  }
  return {
    name: declared.name,
    callable: guard?.isCallable?.(declared.name) ?? isAgentToolExecutionAvailable(declared),
  };
}

function resolveExactAllowedToolName(
  rawName: string,
  allowedToolNames: Set<string>,
): string | null {
  if (allowedToolNames.has(rawName)) {
    return rawName;
  }
  const normalized = normalizeToolPolicyName(rawName);
  if (allowedToolNames.has(normalized)) {
    return normalized;
  }
  return (
    resolveCaseInsensitiveAllowedToolName(rawName, allowedToolNames) ??
    resolveCaseInsensitiveAllowedToolName(normalized, allowedToolNames)
  );
}

function buildStructuredToolNameCandidates(rawName: string): string[] {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return [];
  }

  const candidates = new Set<string>();
  const addCandidate = (value: string) => {
    const candidate = value.trim();
    if (candidate) {
      candidates.add(candidate);
      candidates.add(normalizeToolPolicyName(candidate));
    }
  };

  addCandidate(trimmed);
  const structuredSeeds = [trimmed];

  const xmlFragmentOffset = Math.min(
    ...['"', "'", "<"]
      .map((separator) => trimmed.indexOf(separator))
      .filter((offset) => offset > 0),
  );
  if (Number.isFinite(xmlFragmentOffset)) {
    const prefix = trimmed.slice(0, xmlFragmentOffset);
    addCandidate(prefix);
    structuredSeeds.push(prefix);
  }

  for (const seed of structuredSeeds) {
    const normalizedDelimiter = seed.replace(/\//g, ".");
    addCandidate(normalizedDelimiter);

    const segments = normalizeStringEntries(normalizedDelimiter.split("."));
    for (let index = 1; index < segments.length; index += 1) {
      addCandidate(segments.slice(index).join("."));
    }
  }

  return [...candidates];
}

function resolveStructuredAllowedToolName(
  rawName: string,
  allowedToolNames: Set<string>,
): string | null {
  const candidateNames = buildStructuredToolNameCandidates(rawName);
  for (const candidate of candidateNames) {
    if (allowedToolNames.has(candidate)) {
      return candidate;
    }
  }

  for (const candidate of candidateNames) {
    const caseInsensitiveMatch = resolveCaseInsensitiveAllowedToolName(candidate, allowedToolNames);
    if (caseInsensitiveMatch) {
      return caseInsensitiveMatch;
    }
  }

  return null;
}

function inferToolNameFromToolCallId(
  rawId: string | undefined,
  allowedToolNames?: Set<string>,
): string | null {
  if (!rawId || !allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  const id = rawId.trim();
  if (!id) {
    return null;
  }

  const candidateTokens = new Set<string>();
  const addCounterVariants = (value: string) => {
    candidateTokens.add(value);
    candidateTokens.add(value.replace(/[:._/-]\d+$/, ""));
    candidateTokens.add(value.replace(/\d+$/, ""));
  };
  const addToken = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    const normalizedDelimiter = trimmed.replace(/\//g, ".");
    addCounterVariants(trimmed);
    addCounterVariants(normalizedDelimiter);

    for (const prefixPattern of [/^functions?[._-]?/i, /^tools?[._-]?/i]) {
      const stripped = normalizedDelimiter.replace(prefixPattern, "");
      if (stripped !== normalizedDelimiter) {
        addCounterVariants(stripped);
      }
    }
  };

  for (const seed of [id, id.split(":")[0] ?? id]) {
    addToken(seed);
  }

  let singleMatch: string | null = null;
  for (const candidate of candidateTokens) {
    const matched = resolveStructuredAllowedToolName(candidate, allowedToolNames);
    if (!matched) {
      continue;
    }
    if (singleMatch && singleMatch !== matched) {
      return null;
    }
    singleMatch = matched;
  }

  return singleMatch;
}

function looksLikeMalformedToolNameCounter(rawName: string): boolean {
  const normalizedDelimiter = rawName.trim().replace(/\//g, ".");
  return (
    /^(?:functions?|tools?)[._-]?/i.test(normalizedDelimiter) &&
    /(?:[:._-]\d+|\d+)$/.test(normalizedDelimiter)
  );
}

export function resolveToolCallName(
  rawName: string,
  allowedToolNames?: Set<string>,
  rawToolCallId?: string,
  requireAllowed = false,
  reservedToolNames?: readonly string[],
): string | null {
  const trimmed = rawName.trim();
  const candidate = trimmed || rawToolCallId?.trim();
  if (candidate && reservedToolNames?.length) {
    if (trimmed && allowedToolNames) {
      const fullName = allowedToolNames.has(trimmed)
        ? trimmed
        : resolveCaseInsensitiveAllowedToolName(trimmed, allowedToolNames);
      if (fullName) {
        return fullName;
      }
    }
    const reserved = new Set(reservedToolNames.map(normalizeToolPolicyName));
    if (
      resolveStructuredAllowedToolName(candidate, reserved) ||
      inferToolNameFromToolCallId(candidate, reserved)
    ) {
      return requireAllowed ? null : trimmed;
    }
  }
  if (!trimmed) {
    return (
      inferToolNameFromToolCallId(rawToolCallId, allowedToolNames) ??
      (requireAllowed ? null : rawName)
    );
  }
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return trimmed;
  }

  const resolved =
    resolveExactAllowedToolName(trimmed, allowedToolNames) ||
    inferToolNameFromToolCallId(trimmed, allowedToolNames);
  if (resolved) {
    return resolved;
  }

  if (looksLikeMalformedToolNameCounter(trimmed)) {
    return requireAllowed ? null : trimmed;
  }

  return (
    resolveStructuredAllowedToolName(trimmed, allowedToolNames) ?? (requireAllowed ? null : trimmed)
  );
}
