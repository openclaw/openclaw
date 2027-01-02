import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  findIndexedModelAlias,
  type ModelAliasIndex,
} from "../agents/model-selection-alias-scope.js";
import type { ModelSelectionScope } from "../config/types.agent-defaults.js";
import { escapeRegExp } from "../shared/regexp.js";
import { findCodeRegions, isInsideCode } from "../shared/text/code-ranges.js";
import { removeDirectiveSpan, type DirectiveRemoval } from "./reply/directive-parsing.js";

export type { ModelSelectionScope } from "../config/types.agent-defaults.js";

const QUOTED_ATOM_PATTERN = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const QUOTED_ATOM_RE = new RegExp(`^${QUOTED_ATOM_PATTERN}$`);
const QUOTED_MODEL_PREFIX_RE = new RegExp(`^${QUOTED_ATOM_PATTERN}`, "i");
// Compact picks must validate the whole saved ID, including punctuation after @.
const UNQUOTED_TOKEN_PATTERN = String.raw`(?:[A-Za-z0-9_.:+-]*@[^\s"\\/\u0000-\u001f]*|[A-Za-z0-9_.:+-]+)`;
const UNQUOTED_MODEL_REF_PATTERN = String.raw`${UNQUOTED_TOKEN_PATTERN}(?:\/${UNQUOTED_TOKEN_PATTERN})*`;
const ACCOUNT_REF_PATTERN = String.raw`@(?:${QUOTED_ATOM_PATTERN}|${UNQUOTED_TOKEN_PATTERN})(?=$|\s)`;
const MODEL_REF_PATTERN = String.raw`(?:${ACCOUNT_REF_PATTERN}|(?:${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})@${QUOTED_ATOM_PATTERN}|${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})`;
const MODEL_RUNTIME_VALUE_PATTERN = String.raw`[A-Za-z0-9_.:-]+`;
const INCOMPLETE_RUNTIME_OPTION = /^\s+(?:--runtime(?=$|\s|=)|(?:runtime|harness)=)/i;
const MODEL_SCOPE_OPTION_PATTERN = String.raw`(?:--session|-s|--agent|-a|--global|-g)(?=$|\s)`;
const MODEL_OPTION_PATTERN = String.raw`(?:(?:${MODEL_SCOPE_OPTION_PATTERN}|--runtime)(?=$|\s)|runtime=|harness=)`;
const MODEL_RUNTIME_OPTION_PATTERN = String.raw`(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN})`;
const MODEL_TRAILING_OPTIONS_PATTERN = String.raw`(?:(?:\s+(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN}))(\s+${MODEL_SCOPE_OPTION_PATTERN})?|(\s+${MODEL_SCOPE_OPTION_PATTERN})(?:\s+(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN}))?)?`;
const MODEL_OPTIONS_ONLY_DIRECTIVE_PATTERN = new RegExp(
  String.raw`(?<!\S)\/model(?=$|\s|:)\s*:?\s*(?:${MODEL_RUNTIME_OPTION_PATTERN}(\s+${MODEL_SCOPE_OPTION_PATTERN})?|(${MODEL_SCOPE_OPTION_PATTERN})(?:\s+${MODEL_RUNTIME_OPTION_PATTERN})?)`,
  "gi",
);
const MODEL_DIRECTIVE_PATTERN = new RegExp(
  String.raw`(?<!\S)\/model(?=$|\s|:)(?:\s*:)?(?:\s*((?!${MODEL_OPTION_PATTERN})${MODEL_REF_PATTERN}))?${MODEL_TRAILING_OPTIONS_PATTERN}`,
  "gi",
);

const MODEL_NAME_ARGUMENT_RE = /(?<!\S)(\/model(?=\s|:)(?:\s*:)?\s*)([^\s"\\@]+)(?=$|[\s@])/gi;

function maskNonAsciiAliases(text: string, aliasIndex?: ModelAliasIndex) {
  return aliasIndex
    ? text.replace(MODEL_NAME_ARGUMENT_RE, (argument, command: string, name: string) =>
        /[^ -~]/.test(name) && findIndexedModelAlias(aliasIndex, name, name)
          ? command + "x".repeat(name.length)
          : argument,
      )
    : text;
}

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

export function hasNumericProfileSuffix(reference?: string) {
  return /@\d{8}$/.test(reference ?? "");
}

function profileSelectionKind(reference?: string) {
  if (!reference?.includes("@") || QUOTED_ATOM_RE.test(reference)) {
    return undefined;
  }
  if (reference.startsWith('@"') || (reference.startsWith("@") && !reference.includes("/"))) {
    return "account";
  }
  if (reference.includes('@"') || splitTrailingAuthProfile(reference).profile) {
    return "model-and-account";
  }
  return hasNumericProfileSuffix(reference) ? "numeric-suffix" : undefined;
}

function findDirective(
  text: string,
  pattern: RegExp,
  options?: {
    start?: number;
    accept?: (match: RegExpExecArray) => boolean;
    aliasIndex?: ModelAliasIndex;
  },
) {
  let code: ReturnType<typeof findCodeRegions> | undefined;
  const commandStart = text.search(/\S/u);
  for (const match of maskNonAsciiAliases(text, options?.aliasIndex).matchAll(pattern)) {
    if (match[1]) {
      const start = match.index + match[0].indexOf(match[1]);
      match[1] = text.slice(start, start + match[1].length);
    }
    if (match.index < (options?.start ?? 0) || (options?.accept && !options.accept(match))) {
      continue;
    }
    if (
      match.index === commandStart ||
      !isInsideCode(match.index, (code ??= findCodeRegions(text)))
    ) {
      return match;
    }
  }
  return undefined;
}

export function scanModelDirective(body: string, aliasIndex?: ModelAliasIndex) {
  const directive = findDirective(body, MODEL_DIRECTIVE_PATTERN, { aliasIndex });
  const options =
    directive && !directive[1] ? findDirective(body, MODEL_OPTIONS_ONLY_DIRECTIVE_PATTERN) : null;
  const modelOptionsOnlyMatch = options?.index === directive?.index ? options : null;
  const match = modelOptionsOnlyMatch ?? directive;
  return {
    cleaned: match ? removeDirectiveSpan(body, match.index, match.index + match[0].length) : body,
    hasDirective: Boolean(match),
    match,
    modelOptionsOnlyMatch,
  };
}

export function extractModelDirective(
  body = "",
  options?: {
    aliases?: string[];
    aliasIndex?: ModelAliasIndex;
    isKnownInlineModel?: (raw: string) => boolean;
    onRemove?: DirectiveRemoval;
  },
): {
  cleaned: string;
  rawModel?: string;
  rawProfile?: string;
  numericProfileConflict?: boolean;
  rawRuntime?: string;
  scope?: ModelSelectionScope;
  scopeConflict: boolean;
  hasDirective: boolean;
  source?: "alias" | "model";
} {
  const aliasIndex = options?.aliasIndex;
  const scanned = scanModelDirective(body, aliasIndex);
  const { match: modelMatch, modelOptionsOnlyMatch } = scanned;
  const modelReference = modelOptionsOnlyMatch ? undefined : modelMatch?.[1];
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
  const modelEnd = modelMatch ? modelMatch.index + modelMatch[0].length : body.length;
  const tail = body.slice(modelEnd);
  const malformedQuotedModel =
    !modelReference && !modelOptionsOnlyMatch && tail.trimStart().startsWith('"');
  if (malformedQuotedModel && !tail.includes('@"')) {
    return { cleaned: body, hasDirective: false, scopeConflict: false };
  }
  const aliases = normalizeStringEntries(options?.aliases);
  const aliasPattern =
    (modelMatch && !profileSelection) || aliases.length === 0
      ? undefined
      : new RegExp(
          String.raw`(?<!\S)\/(${aliases.map(escapeRegExp).join("|")})(?=$|\s|:)(?:\s*:)?${MODEL_TRAILING_OPTIONS_PATTERN}`,
          "gi",
        );
  const invalidReference =
    malformedQuotedModel ||
    (quotedModel !== undefined && !decodedModel) ||
    (quotedProfile !== undefined && !decodedProfile) ||
    modelReference?.endsWith("@") ||
    (quotedModel && tail.startsWith("@")) ||
    (profileSelection && (/^\S/.test(tail) || INCOMPLETE_RUNTIME_OPTION.test(tail)));
  const competingProfile = () =>
    tail.includes("@") &&
    findDirective(body, MODEL_DIRECTIVE_PATTERN, {
      aliasIndex,
      start: modelEnd,
      accept: (match) => Boolean(profileSelectionKind(match[1])),
    });
  const competingSelection = profileSelection
    ? findDirective(body, MODEL_DIRECTIVE_PATTERN, {
        aliasIndex,
        start: modelEnd,
        accept: (match) => {
          const [directive, ref, ...flags] = match;
          if (
            flags.some(Boolean) ||
            /^\/model\s*:/i.test(directive) ||
            INCOMPLETE_RUNTIME_OPTION.test(body.slice(match.index + "/model".length))
          ) {
            return true;
          }
          if (!ref) {
            return false;
          }
          return (
            /[/@"]/.test(ref) ||
            /^(?:default|\d+)$/i.test(ref) ||
            Boolean(options?.isKnownInlineModel?.(ref))
          );
        },
      }) ||
      (aliasPattern &&
        findDirective(body, aliasPattern, {
          accept: (match) => match.index < (modelMatch?.index ?? 0) || match.index >= modelEnd,
        }))
    : competingProfile();
  // Only defer to the profile store when the date is the sole possible account.
  const numericProfileConflict =
    profileSelection === "numeric-suffix" && competingSelection && !competingProfile();
  if (invalidReference || (competingSelection && !numericProfileConflict)) {
    return {
      cleaned: body,
      hasDirective: true,
      source: "model",
      rawProfile: "",
      scope: "session",
      scopeConflict: false,
    };
  }
  const match = modelMatch ?? (aliasPattern && findDirective(body, aliasPattern));
  if (!match) {
    return { cleaned: body, scopeConflict: false, hasDirective: false };
  }
  const cleaned = modelMatch
    ? scanned.cleaned
    : removeDirectiveSpan(body, match.index, match.index + match[0].length);
  const raw = modelOptionsOnlyMatch ? undefined : match[1]?.trim();
  const rawRuntime = (
    modelOptionsOnlyMatch
      ? (modelOptionsOnlyMatch[1] ?? modelOptionsOnlyMatch[4])
      : (match[2] ?? match[5])
  )?.trim();
  const scope = MODEL_SCOPE_OPTIONS.get(
    (modelOptionsOnlyMatch
      ? (modelOptionsOnlyMatch[2] ?? modelOptionsOnlyMatch[3])
      : (match[3] ?? match[4])
    )
      ?.trim()
      .toLowerCase() ?? "",
  );

  let rawModel = raw;
  let rawProfile: string | undefined;
  if (accountOnly && modelMatch && raw) {
    rawModel = undefined;
    rawProfile =
      quotedProfileOffset > 0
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

  const scopeConflict = ADDITIONAL_MODEL_SCOPE_PATTERN.test(
    body.slice(match.index + match[0].length),
  );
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

  if (options?.onRemove) {
    removeDirectiveSpan(body, match.index, match.index + match[0].length, options.onRemove);
  }
  return {
    cleaned,
    rawModel,
    rawProfile,
    ...(numericProfileConflict ? { numericProfileConflict } : {}),
    rawRuntime,
    scope: scope ?? (accountOnly ? "session" : undefined),
    scopeConflict,
    hasDirective: true,
    source: modelMatch ? "model" : "alias",
  };
}
