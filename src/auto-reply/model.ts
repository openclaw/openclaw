import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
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
const QUOTED_MODEL_PREFIX_RE = new RegExp(`^${QUOTED_ATOM_PATTERN}`);
// Compact picks must validate the whole saved ID, including punctuation after @.
const MODEL_CHAR = String.raw`[\p{L}\p{M}\p{N}\p{S}\p{Join_Control}_.:+-]`;
const PROFILE_CHARS = String.raw`[^\s"\\/\u0000-\u001f]*`;
const UNQUOTED_TOKEN_PATTERN = String.raw`(?:${MODEL_CHAR}*@${PROFILE_CHARS}|${MODEL_CHAR}+)`;
const UNQUOTED_MODEL_REF_PATTERN = String.raw`${UNQUOTED_TOKEN_PATTERN}(?:\/${UNQUOTED_TOKEN_PATTERN})*`;
const ACCOUNT_REF_PATTERN = String.raw`@(?:${QUOTED_ATOM_PATTERN}|${UNQUOTED_TOKEN_PATTERN})(?=$|\s)`;
const MODEL_REF_PATTERN = String.raw`(?:${ACCOUNT_REF_PATTERN}|(?:${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})@${QUOTED_ATOM_PATTERN}|${QUOTED_ATOM_PATTERN}|${UNQUOTED_MODEL_REF_PATTERN})`;
const TASK_PUNCTUATION = String.raw`[,，、;；!?！？。…]`;
const TASK_SEPARATOR = new RegExp(`^${TASK_PUNCTUATION}`);
const FIRST_TASK_SEPARATOR = new RegExp(TASK_PUNCTUATION);
export const INVALID_QUOTED_MODEL =
  "Invalid quoted model for /model. Correct the model name using double quotes and valid JSON escapes, then retry.";
const MODEL_RUNTIME_VALUE_PATTERN = String.raw`[A-Za-z0-9_.:-]+`;
const RUNTIME_OPTION = /^(?:--runtime(?=$|\s|=)|(?:runtime|harness)=)/i;
const MODEL_SCOPE_OPTION_PATTERN = String.raw`(?:--session|-s|--agent|-a|--global|-g)(?=$|\s)`;
const MODEL_OPTION_PATTERN = String.raw`(?:(?:${MODEL_SCOPE_OPTION_PATTERN}|--runtime)(?=$|\s)|runtime=|harness=)`;
const MODEL_RUNTIME_OPTION_PATTERN = String.raw`(?:--runtime(?=\s)|runtime=|harness=)\s*((?!${MODEL_OPTION_PATTERN})${MODEL_RUNTIME_VALUE_PATTERN})(?=$|\s|${TASK_PUNCTUATION})`;
const MODEL_DIRECTIVE_PATTERN = /(?<!\S)\/model(?=$|\s|:)(?:\s*:)?/gi;
const EXAMPLE_ATOM = String.raw`"(?:[^"\\\r\n]|\\.)*"?`;
const INCOMPLETE_EXAMPLE = new RegExp(
  String.raw`^\s*(?:[^\s"\\]*@)?(${EXAMPLE_ATOM}(?:@${EXAMPLE_ATOM})?)`,
);

function maskModelArguments(text: string) {
  let start = 0;
  let result = "";
  for (const match of text.matchAll(MODEL_DIRECTIVE_PATTERN)) {
    if (match.index < start) {
      continue;
    }
    const offset = match.index + match[0].length;
    const rest = text.slice(offset);
    const reference = matchModelReference(rest, { aliases: [] });
    const raw = reference?.[1];
    const span =
      raw?.includes('"') && !rest.slice(reference?.[0].length).startsWith('@"')
        ? reference?.[0]
        : INCOMPLETE_EXAMPLE.exec(rest)?.[0];
    if (!span) {
      continue;
    }
    const firstQuote = offset + span.indexOf('"');
    const end = offset + span.length;
    result += text.slice(start, firstQuote) + text.slice(firstQuote, end).replaceAll("/", " ");
    start = end;
  }
  return result + text.slice(start);
}

export function maskQuotedModelCommands(body: string) {
  if (!body.includes('"') || !/\/model(?=$|\s|:)/i.test(body)) {
    return body;
  }
  const regions = findCodeRegions(body);
  const first = body.search(/\S/u);
  let offset = 0;
  let result = "";
  for (const { start, end } of regions) {
    if (start <= first && first < end && body[first] === "/") {
      continue;
    }
    result += body.slice(offset, start);
    result += body.slice(start, end).replaceAll("/", " ");
    offset = end;
  }
  return maskModelArguments(result + body.slice(offset));
}

const MODEL_REFERENCE = new RegExp(String.raw`^\s*(${MODEL_REF_PATTERN})`, "u");
const MODEL_WORD = new RegExp(String.raw`^\s*([^\s"\\\u0000-\u001f]+)`, "u");
const MODEL_OPTIONS = new RegExp(
  String.raw`^\s*(?:${MODEL_RUNTIME_OPTION_PATTERN}(\s+${MODEL_SCOPE_OPTION_PATTERN})?|(${MODEL_SCOPE_OPTION_PATTERN})(?:\s+${MODEL_RUNTIME_OPTION_PATTERN})?)`,
  "i",
);
const MODEL_OPTION_TOKEN = new RegExp(
  String.raw`^\s*((?:${MODEL_OPTION_PATTERN}|--runtime=)\S*)`,
  "iu",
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
  options?: { start?: number; accept?: (match: RegExpExecArray) => boolean },
) {
  let code: ReturnType<typeof findCodeRegions> | undefined;
  const commandStart = text.search(/\S/u);
  for (const match of maskQuotedModelCommands(text).matchAll(pattern)) {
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

function aliasEnd(token: string, aliases: string[], index?: ModelAliasIndex) {
  const names = new Set(aliases.map((name) => normalizeLowercaseStringOrEmpty(name)));
  const providerEnd = token.indexOf("/") + 1;
  let longest = 0;
  for (const name of names) {
    longest = Math.max(longest, name.length);
  }
  for (let end = Math.min(token.length, providerEnd + longest); end > 0; end--) {
    if (end !== token.length && !TASK_SEPARATOR.test(token.charAt(end))) {
      continue;
    }
    const start = providerEnd && end > providerEnd ? providerEnd : 0;
    const matches = (offset: number) =>
      end - offset <= longest &&
      names.has(normalizeLowercaseStringOrEmpty(token.slice(offset, end)));
    if (!matches(start) && (!start || !matches(0))) {
      continue;
    }
    const candidate = token.slice(0, end);
    if (!index || findIndexedModelAlias(index, candidate, candidate)) {
      return end;
    }
  }
  return 0;
}

type ModelNames = {
  aliases: string[];
  index?: ModelAliasIndex;
  modelIds?: (provider?: string) => Iterable<string>;
};

function configuredNameEnd(candidate: string, names: ModelNames, separator: number) {
  let end = names.aliases.length ? aliasEnd(candidate, names.aliases, names.index) : 0;
  if (!names.modelIds || end === candidate.length || separator < 0) {
    return end;
  }
  const slash = candidate.indexOf("/");
  const start = slash >= 0 && slash < separator ? slash + 1 : 0;
  const provider = start ? candidate.slice(0, slash).toLowerCase() : undefined;
  for (const id of names.modelIds(provider)) {
    const next = start + id.length;
    if (
      next > end &&
      next > separator &&
      candidate.startsWith(id, start) &&
      (next === candidate.length || TASK_SEPARATOR.test(candidate.charAt(next)))
    ) {
      end = next;
    }
  }
  return end;
}

function explicitAccount(suffix: string, following: string) {
  if (/^[a-z0-9_-]+:[^/]/i.test(suffix)) {
    return true;
  }
  if (!suffix.includes("@") || FIRST_TASK_SEPARATOR.test(suffix)) {
    return false;
  }
  return /^[^@]+@[a-z0-9_-]+:[^/]/i.test(suffix) || ADDITIONAL_MODEL_SCOPE_PATTERN.test(following);
}

function matchModelReference(rest: string, names: ModelNames) {
  if (MODEL_OPTION_TOKEN.test(rest)) {
    return null;
  }
  const word = MODEL_WORD.exec(rest);
  const token = word?.[1];
  if (!word || !token || token.startsWith("@")) {
    return MODEL_REFERENCE.exec(rest);
  }

  const following = rest.slice(word[0].length);
  if (token.endsWith("@")) {
    const quoted = QUOTED_MODEL_PREFIX_RE.exec(following)?.[0];
    return quoted ? ([word[0] + quoted, token + quoted] as const) : word;
  }

  const separator = token.search(FIRST_TASK_SEPARATOR);
  if (separator < 0 && token.includes("@")) {
    return word;
  }
  const account = separator > 0 ? token.indexOf("@", separator) : -1;
  const candidate = account < 0 ? token : token.slice(0, account);
  const known = configuredNameEnd(candidate, names, separator);
  if (known === candidate.length) {
    return word;
  }
  const end = known || (account >= 0 ? separator : 0);
  const prefix = token.slice(0, end);
  if (account >= 0) {
    if (
      explicitAccount(token.slice(account + 1), following) ||
      prefix.endsWith("@") ||
      splitTrailingAuthProfile(prefix).profile
    ) {
      return word;
    }
    if (!known && MODEL_REFERENCE.exec(prefix)?.[1] !== prefix) {
      return word;
    }
  }
  if (known || account >= 0) {
    return [word[0].slice(0, word[0].length - token.length + end), prefix] as const;
  }
  const at = token.lastIndexOf("@");
  if (at >= 0 && at > token.lastIndexOf("/")) {
    return word;
  }
  return MODEL_REFERENCE.exec(rest);
}

function readModelOptions(tail: string, atArgumentStart: boolean) {
  const boundary = atArgumentStart || /^\s/.test(tail);
  const flags = boundary ? MODEL_OPTIONS.exec(tail) : null;
  const consumed = flags?.[0].length ?? 0;
  const remaining = tail.slice(consumed);
  const rawRuntime = flags?.[1] ?? flags?.[4];
  const unexpectedOption = (flags ? /^\s/.test(remaining) : boundary)
    ? MODEL_OPTION_TOKEN.exec(remaining)?.[1]
    : undefined;
  return {
    consumed,
    unexpectedOption,
    rawRuntime,
    runtimeTaskBoundary: Boolean(rawRuntime && TASK_SEPARATOR.test(remaining)),
    scope: MODEL_SCOPE_OPTIONS.get((flags?.[2] ?? flags?.[3])?.trim().toLowerCase() ?? ""),
  };
}

function readModelArguments(body: string, match: RegExpExecArray, names: ModelNames) {
  let end = match.index + match[0].length;
  const reference = match[1] ? null : matchModelReference(body.slice(end), names);
  end += reference?.[0].length ?? 0;
  const { consumed, ...options } = readModelOptions(body.slice(end), !reference && !match[1]);
  return { end: end + consumed, raw: match[1] ?? reference?.[1], ...options };
}

function selectionIntent(
  match: RegExpExecArray,
  args: ReturnType<typeof readModelArguments>,
  isKnown?: (raw: string) => boolean,
) {
  const ref = args.raw;
  if (args.rawRuntime || args.scope || /^\/model\s*:/i.test(match[0])) {
    return true;
  }
  if (!ref) {
    return RUNTIME_OPTION.test(args.unexpectedOption ?? "");
  }
  if (/[/@"]/.test(ref) || /^(?:default|\d+)$/i.test(ref)) {
    return true;
  }
  return isKnown?.(ref);
}

export function scanModelDirective(body: string, names: ModelNames = { aliases: [] }) {
  const match = findDirective(body, MODEL_DIRECTIVE_PATTERN);
  const args = match && readModelArguments(body, match, names);
  return {
    cleaned: match && args ? removeDirectiveSpan(body, match.index, args.end) : body,
    hasDirective: Boolean(match),
    match,
    args,
  };
}

export function extractModelDirective(
  body = "",
  options?: {
    aliases?: string[];
    modelAliasIndex?: ModelAliasIndex;
    modelIds?: (provider?: string) => Iterable<string>;
    isKnownInlineModel?: (raw: string) => boolean;
    onRemove?: DirectiveRemoval;
  },
): {
  cleaned: string;
  rawModel?: string;
  rawProfile?: string;
  numericProfileConflict?: boolean;
  invalidQuotedModel?: boolean;
  invalidQuotedProfile?: boolean;
  unexpectedOption?: string;
  deferred?: boolean;
  rawRuntime?: string;
  scope?: ModelSelectionScope;
  scopeConflict: boolean;
  hasDirective: boolean;
  source?: "alias" | "model";
} {
  const aliases = normalizeStringEntries(options?.aliases);
  const names = {
    aliases,
    index: options?.modelAliasIndex,
    modelIds: options?.modelIds,
  };
  const scanned = scanModelDirective(body, names);
  const modelMatch = scanned.match;
  const modelReference = scanned.args?.raw;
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
  const modelEnd = scanned.args?.end ?? body.length;
  const tail = body.slice(modelEnd);
  const malformedQuotedModel =
    !modelReference &&
    !scanned.args?.scope &&
    !scanned.args?.rawRuntime &&
    tail.trimStart().startsWith('"');
  const aliasPattern =
    (modelMatch && !profileSelection) || aliases.length === 0
      ? undefined
      : new RegExp(
          String.raw`(?<!\S)\/(${aliases.map(escapeRegExp).join("|")})(?=$|\s|:)(?:\s*:)?`,
          "gi",
        );
  const invalidQuotedProfile =
    (quotedProfile !== undefined && !decodedProfile) ||
    tail.startsWith('@"') ||
    (modelReference?.endsWith("@") && tail.trimStart().startsWith('"'));
  const invalidQuotedModel = malformedQuotedModel || (quotedModel !== undefined && !decodedModel);
  const invalidReference =
    modelReference?.endsWith("@") ||
    (quotedModel && tail.startsWith("@")) ||
    (profileSelection &&
      ((!scanned.args?.runtimeTaskBoundary &&
        !(profileSelection === "numeric-suffix" && TASK_SEPARATOR.test(tail)) &&
        /^\S/.test(tail)) ||
        RUNTIME_OPTION.test(scanned.args?.unexpectedOption ?? "")));
  const match = modelMatch ?? (aliasPattern && findDirective(body, aliasPattern));
  if (!match) {
    return { cleaned: body, scopeConflict: false, hasDirective: false };
  }
  const { raw, rawRuntime, scope, end, unexpectedOption } =
    scanned.args ?? readModelArguments(body, match, names);
  const remaining = body.slice(end);
  if (
    (invalidQuotedModel || invalidQuotedProfile || invalidReference || unexpectedOption) &&
    body.slice(0, match.index).trim()
  ) {
    return { cleaned: body, scopeConflict: false, hasDirective: false, deferred: true };
  }
  if (invalidQuotedModel) {
    return {
      cleaned: body,
      scopeConflict: false,
      hasDirective: true,
      source: "model",
      invalidQuotedModel: true,
    };
  }
  if (invalidQuotedProfile) {
    return { cleaned: body, scopeConflict: false, hasDirective: false, invalidQuotedProfile: true };
  }
  const competingProfile = () =>
    tail.includes("@") &&
    findDirective(body, MODEL_DIRECTIVE_PATTERN, {
      start: modelEnd,
      accept: (candidate) =>
        Boolean(profileSelectionKind(readModelArguments(body, candidate, names).raw)),
    });
  const competingSelection = profileSelection
    ? findDirective(body, MODEL_DIRECTIVE_PATTERN, {
        start: modelEnd,
        accept: (candidate) => {
          return (
            selectionIntent(
              candidate,
              readModelArguments(body, candidate, names),
              options?.isKnownInlineModel,
            ) === true
          );
        },
      }) ||
      (aliasPattern &&
        findDirective(body, aliasPattern, {
          accept: (candidate) =>
            candidate.index < (modelMatch?.index ?? 0) || candidate.index >= modelEnd,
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
  const cleaned = modelMatch ? scanned.cleaned : removeDirectiveSpan(body, match.index, end);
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

  const scopeConflict = ADDITIONAL_MODEL_SCOPE_PATTERN.test(remaining);
  if (
    modelMatch &&
    rawModel &&
    cleaned &&
    scanned.args &&
    !scopeConflict &&
    !RUNTIME_OPTION.test(unexpectedOption ?? "") &&
    selectionIntent(modelMatch, scanned.args, options?.isKnownInlineModel) === false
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
    ...(numericProfileConflict ? { numericProfileConflict } : {}),
    rawRuntime,
    scope: scope ?? (accountOnly ? "session" : undefined),
    scopeConflict,
    unexpectedOption,
    hasDirective: true,
    source: modelMatch ? "model" : "alias",
  };
}
