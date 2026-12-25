import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { ModelSelectionScope } from "../config/types.agent-defaults.js";
import { escapeRegExp } from "../shared/regexp.js";
import { removeDirectiveSpan, type DirectiveRemoval } from "./reply/directive-parsing.js";

export type { ModelSelectionScope } from "../config/types.agent-defaults.js";

const QUOTED_ATOM_PATTERN = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const MODEL_SEGMENT = String.raw`[\p{L}\p{M}\p{N}\p{Join_Control}_.:@-]+`;
const UNQUOTED_MODEL_REF_PATTERN = String.raw`${MODEL_SEGMENT}(?:\/${MODEL_SEGMENT})*`;
const MODEL_NAME_PATTERN = String.raw`(?:${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})`;
const MODEL_RUNTIME_VALUE_PATTERN = String.raw`[A-Za-z0-9_.:-]+`;
const MODEL_SCOPE_OPTION_PATTERN = String.raw`(?:--session|-s|--agent|-a|--global|-g)(?=$|\s)`;
const MODEL_OPTION_PATTERN = String.raw`(?:(?:${MODEL_SCOPE_OPTION_PATTERN}|--runtime)(?=$|\s)|runtime=|harness=)`;
const MODEL_RUNTIME_OPTION_PATTERN = String.raw`(?:--runtime|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN})`;
const MODEL_DIRECTIVE_PATTERN = /(?<!\S)\/model(?=$|\s|:)(?:\s*:)?/i;
const MODEL_OPTION_START = new RegExp(String.raw`^\s*${MODEL_OPTION_PATTERN}`, "i");
const UNCONSUMED_MODEL_OPTION = new RegExp(String.raw`^\s+(${MODEL_OPTION_PATTERN}\S*)`, "iu");
function modelReferencePattern(name: string) {
  return new RegExp(String.raw`^\s*(?:(${name})@(${QUOTED_ATOM_PATTERN})|(${name}))`, "u");
}
const MODEL_REFERENCE = modelReferencePattern(MODEL_NAME_PATTERN);
const CONFIGURED_ALIAS_REFERENCE = modelReferencePattern(
  String.raw`[^\s"/@]+(?:@(?:${MODEL_SEGMENT})?)?`,
);
const MODEL_OPTIONS = new RegExp(
  String.raw`^\s*(?:${MODEL_RUNTIME_OPTION_PATTERN}(\s+${MODEL_SCOPE_OPTION_PATTERN})?|(${MODEL_SCOPE_OPTION_PATTERN})(?:\s+${MODEL_RUNTIME_OPTION_PATTERN})?)`,
  "i",
);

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

function matchModelReference(rest: string, aliases: string[]) {
  const token = aliases.length
    ? /^\s*([^\s"/@]+)(?=$|\s|@)/u.exec(rest)?.[1]?.toLowerCase()
    : undefined;
  if (token && aliases.some((alias) => alias.toLowerCase() === token)) {
    return CONFIGURED_ALIAS_REFERENCE.exec(rest);
  }
  return MODEL_REFERENCE.exec(rest);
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
  invalidQuotedProfile?: boolean;
  unexpectedOption?: string;
  source?: "alias" | "model";
} {
  if (!body) {
    return { cleaned: "", scopeConflict: false, hasDirective: false };
  }

  const modelMatch = MODEL_DIRECTIVE_PATTERN.exec(body);
  const aliases = normalizeStringEntries(options?.aliases);
  const match =
    modelMatch ??
    (aliases.length
      ? new RegExp(
          String.raw`(?<!\S)\/(${aliases.map(escapeRegExp).join("|")})(?=$|\s|:)(?:\s*:)?`,
          "i",
        ).exec(body)
      : null);
  if (!match) {
    return { cleaned: body, scopeConflict: false, hasDirective: false };
  }
  let end = match.index + match[0].length;
  const rest = body.slice(end);
  const reference =
    modelMatch && !MODEL_OPTION_START.test(rest) ? matchModelReference(rest, aliases) : null;
  const modelReference = reference?.[1] ?? reference?.[3];
  const quotedProfile = reference?.[2];
  end += reference?.[0].length ?? 0;
  const tail = body.slice(end);
  const flags = (modelMatch && !reference) || /^\s/.test(tail) ? MODEL_OPTIONS.exec(tail) : null;
  end += flags?.[0].length ?? 0;
  const quotedModel = modelReference?.startsWith('"');
  if (modelMatch && !modelReference && rest.trimStart().startsWith('"')) {
    return { cleaned: body, scopeConflict: false, hasDirective: false };
  }
  const profile = quotedProfile ? normalizeOptionalString(JSON.parse(quotedProfile)) : undefined;
  if (
    modelReference &&
    (tail.startsWith('@"') ||
      (modelReference.endsWith("@") && tail.trimStart().startsWith('"')) ||
      (quotedProfile !== undefined && !profile))
  ) {
    return {
      cleaned: body,
      scopeConflict: false,
      hasDirective: false,
      invalidQuotedProfile: !body.slice(0, match.index).trim(),
    };
  }
  const raw = modelReference ?? match[1];
  const rawRuntime = flags?.[1] ?? flags?.[4];
  const scope = MODEL_SCOPE_OPTIONS.get((flags?.[2] ?? flags?.[3])?.trim().toLowerCase() ?? "");

  let rawModel = raw;
  let rawProfile: string | undefined;
  if (raw && (quotedModel || quotedProfile)) {
    rawModel = quotedModel ? normalizeOptionalString(JSON.parse(raw)) : raw;
    rawProfile = profile;
  } else if (raw) {
    const split = splitTrailingAuthProfile(raw);
    rawModel = split.model;
    rawProfile = split.profile;
  }

  const cleaned = removeDirectiveSpan(body, match.index, end);
  const scopeConflict = ADDITIONAL_MODEL_SCOPE_PATTERN.test(body.slice(end));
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
    removeDirectiveSpan(body, match.index, end, options.onRemove);
  }
  return {
    cleaned,
    rawModel,
    rawProfile,
    rawRuntime,
    scope,
    scopeConflict,
    unexpectedOption: UNCONSUMED_MODEL_OPTION.exec(body.slice(end))?.[1],
    hasDirective: true,
    source: modelMatch ? "model" : "alias",
  };
}
