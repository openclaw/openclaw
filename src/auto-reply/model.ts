import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { ModelSelectionScope } from "../config/types.agent-defaults.js";
import { escapeRegExp } from "../shared/regexp.js";
import { removeDirectiveSpan, type DirectiveRemoval } from "./reply/directive-parsing.js";

export type { ModelSelectionScope } from "../config/types.agent-defaults.js";

const QUOTED_ATOM_PATTERN = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const QUOTED_ATOM_RE = new RegExp(`^${QUOTED_ATOM_PATTERN}$`);
const QUOTED_MODEL_PREFIX_RE = new RegExp(`^${QUOTED_ATOM_PATTERN}`, "i");
const UNQUOTED_MODEL_REF_PATTERN = String.raw`[A-Za-z0-9_.:@-]+(?:\/[A-Za-z0-9_.:@-]+)*`;
const ACCOUNT_REF_PATTERN = String.raw`@(?:${QUOTED_ATOM_PATTERN}|[A-Za-z0-9_.:@+-]+)(?=$|\s)`;
const MODEL_REF_PATTERN = String.raw`(?:${ACCOUNT_REF_PATTERN}|(?:${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})@${QUOTED_ATOM_PATTERN}|${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})`;
const MODEL_RUNTIME_VALUE_PATTERN = String.raw`[A-Za-z0-9_.:-]+`;
const MODEL_SCOPE_OPTION_PATTERN = String.raw`(?:--session|-s|--agent|-a|--global|-g)(?=$|\s)`;
const MODEL_OPTION_PATTERN = String.raw`(?:(?:${MODEL_SCOPE_OPTION_PATTERN}|--runtime)(?=$|\s)|runtime=|harness=)`;
const MODEL_RUNTIME_OPTION_PATTERN = String.raw`(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN})`;
const MODEL_TRAILING_OPTIONS_PATTERN = String.raw`(?:(?:\s+(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN}))(\s+${MODEL_SCOPE_OPTION_PATTERN})?|(\s+${MODEL_SCOPE_OPTION_PATTERN})(?:\s+(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN}))?)?`;
const MODEL_OPTIONS_ONLY_DIRECTIVE_PATTERN = new RegExp(
  String.raw`(?<!\S)\/model(?=$|\s|:)\s*:?\s*(?:${MODEL_RUNTIME_OPTION_PATTERN}(\s+${MODEL_SCOPE_OPTION_PATTERN})?|(${MODEL_SCOPE_OPTION_PATTERN})(?:\s+${MODEL_RUNTIME_OPTION_PATTERN})?)`,
  "i",
);
const MODEL_DIRECTIVE_PATTERN = new RegExp(
  String.raw`(?<!\S)\/model(?=$|\s|:)(?:\s*:)?(?:\s*((?!${MODEL_OPTION_PATTERN})${MODEL_REF_PATTERN}))?${MODEL_TRAILING_OPTIONS_PATTERN}`,
  "i",
);
const ALL_MODEL_DIRECTIVES = new RegExp(MODEL_DIRECTIVE_PATTERN, "gi");

const MODEL_SCOPE_OPTIONS = new Map<string, ModelSelectionScope>([
  ["-s", "session"],
  ["--session", "session"],
  ["-a", "agent"],
  ["--agent", "agent"],
  ["-g", "global"],
  ["--global", "global"],
]);
const ADDITIONAL_MODEL_SCOPE_PATTERN = new RegExp(
  String.raw`^\s+${MODEL_SCOPE_OPTION_PATTERN}`,
  "i",
);

function decodeQuotedAtom(atom?: string): string | undefined {
  return atom && QUOTED_ATOM_RE.test(atom) ? normalizeOptionalString(JSON.parse(atom)) : undefined;
}

function profileSelectionKind(reference?: string) {
  if (!reference?.includes("@")) {
    return undefined;
  }
  if (reference.startsWith('@"') || (reference.startsWith("@") && !reference.includes("/"))) {
    return "account";
  }
  if (/@\d{8}"?$/.test(reference)) {
    return "numeric-suffix";
  }
  if (QUOTED_ATOM_RE.test(reference)) {
    return undefined;
  }
  return reference.includes('@"') || splitTrailingAuthProfile(reference).profile
    ? "model-and-account"
    : undefined;
}

function containsAccountSelection(text: string): boolean {
  if (text.includes("@")) {
    for (const match of text.matchAll(ALL_MODEL_DIRECTIVES)) {
      if (profileSelectionKind(match[1])) {
        return true;
      }
    }
  }
  return false;
}

export function extractModelDirective(
  body?: string,
  options?: {
    aliases?: string[];
    isKnownInlineModel?: (raw: string) => boolean;
    onRemove?: DirectiveRemoval;
  },
): {
  cleaned: string;
  rawModel?: string;
  rawProfile?: string;
  rawRuntime?: string;
  scope?: ModelSelectionScope;
  scopeConflict: boolean;
  hasDirective: boolean;
  source?: "alias" | "model";
} {
  if (!body) {
    return { cleaned: "", scopeConflict: false, hasDirective: false };
  }

  const modelDirectiveMatch = MODEL_DIRECTIVE_PATTERN.exec(body);
  const modelReference = modelDirectiveMatch?.[1];
  const quotedModel = modelReference?.startsWith('"')
    ? QUOTED_MODEL_PREFIX_RE.exec(modelReference)?.[0]
    : undefined;
  const quotedProfileOffset = modelReference?.indexOf('@"', quotedModel?.length) ?? -1;
  const quotedProfile =
    quotedProfileOffset >= 0 ? modelReference?.slice(quotedProfileOffset + 1) : undefined;
  const decodedModel = decodeQuotedAtom(quotedModel);
  const decodedProfile = decodeQuotedAtom(quotedProfile);
  const profileSelection = profileSelectionKind(modelReference);
  const accountOnly = profileSelection === "account";
  const tail = modelDirectiveMatch
    ? body.slice(modelDirectiveMatch.index + modelDirectiveMatch[0].length)
    : "";
  const aliases = normalizeStringEntries(options?.aliases);
  const aliasPattern =
    (modelDirectiveMatch && !profileSelection) || aliases.length === 0
      ? undefined
      : new RegExp(
          String.raw`(?<!\S)\/(${aliases.map(escapeRegExp).join("|")})(?=$|\s|:)(?:\s*:)?${MODEL_TRAILING_OPTIONS_PATTERN}`,
          "i",
        );
  const invalidReference =
    (quotedModel !== undefined && !decodedModel) ||
    (quotedProfile !== undefined && !decodedProfile) ||
    modelReference?.endsWith("@") ||
    (quotedModel && tail.startsWith("@")) ||
    (profileSelection && /^\S/.test(tail));
  const competingSelection = profileSelection
    ? MODEL_DIRECTIVE_PATTERN.test(tail) ||
      aliasPattern?.test(tail) ||
      aliasPattern?.test(body.slice(0, modelDirectiveMatch?.index))
    : containsAccountSelection(tail);
  if (invalidReference || competingSelection) {
    return {
      cleaned: body,
      hasDirective: true,
      source: "model",
      rawProfile: "",
      scope: "session",
      scopeConflict: false,
    };
  }
  if (!modelReference && tail.trimStart().startsWith('"')) {
    return { cleaned: body, scopeConflict: false, hasDirective: false };
  }
  const optionsMatch =
    modelReference === undefined ? MODEL_OPTIONS_ONLY_DIRECTIVE_PATTERN.exec(body) : null;
  const modelOptionsOnlyMatch =
    optionsMatch?.index === modelDirectiveMatch?.index ? optionsMatch : null;
  const modelMatch = modelOptionsOnlyMatch ?? modelDirectiveMatch;

  const match = modelMatch ?? aliasPattern?.exec(body);
  const raw = modelOptionsOnlyMatch ? undefined : match?.[1]?.trim();
  const rawRuntime = (
    modelOptionsOnlyMatch
      ? (modelOptionsOnlyMatch[1] ?? modelOptionsOnlyMatch[4])
      : (match?.[2] ?? match?.[5])
  )?.trim();
  const scope = MODEL_SCOPE_OPTIONS.get(
    (modelOptionsOnlyMatch
      ? (modelOptionsOnlyMatch[2] ?? modelOptionsOnlyMatch[3])
      : (match?.[3] ?? match?.[4])
    )
      ?.trim()
      .toLowerCase() ?? "",
  );

  let rawModel = raw;
  let rawProfile: string | undefined;
  if (accountOnly && modelMatch && raw) {
    rawModel = undefined;
    const invalidTail = /^\s+(?:--runtime\b|(?:runtime|harness)=)/i.test(tail);
    rawProfile =
      invalidTail || quotedProfileOffset > 0
        ? ""
        : (decodedProfile ?? normalizeOptionalString(raw.slice(1)) ?? "");
  } else if (raw && (decodedModel || decodedProfile)) {
    rawModel = decodedModel ?? raw.slice(0, quotedProfileOffset);
    rawProfile = decodedProfile;
  } else if (raw) {
    const split = splitTrailingAuthProfile(raw);
    rawModel = split.model;
    rawProfile = split.profile;
  }

  const cleaned = match
    ? removeDirectiveSpan(body, match.index, match.index + match[0].length)
    : body;
  const scopeConflict = match
    ? ADDITIONAL_MODEL_SCOPE_PATTERN.test(body.slice(match.index + match[0].length))
    : false;
  if (
    modelMatch &&
    rawModel &&
    cleaned &&
    !quotedModel &&
    !/^\/model\s*:/i.test(modelMatch[0]) &&
    !rawProfile &&
    !rawRuntime &&
    !scope &&
    !scopeConflict &&
    !/[/@]/.test(rawModel) &&
    !/^\d+$/.test(rawModel) &&
    options?.isKnownInlineModel &&
    !options.isKnownInlineModel(rawModel)
  ) {
    return { cleaned: body, scopeConflict: false, hasDirective: false };
  }

  if (match && options?.onRemove) {
    removeDirectiveSpan(body, match.index, match.index + match[0].length, options.onRemove);
  }
  return {
    cleaned,
    rawModel,
    rawProfile,
    rawRuntime,
    scope: scope ?? (accountOnly ? "session" : undefined),
    scopeConflict,
    hasDirective: Boolean(match),
    ...(match ? { source: modelMatch ? ("model" as const) : ("alias" as const) } : {}),
  };
}
