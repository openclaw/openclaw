import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export type MessagingTargetKind = "user" | "channel";

export type MessagingTarget = {
  kind: MessagingTargetKind;
  id: string;
  raw: string;
  normalized: string;
};

export type MessagingTargetParseOptions = {
  defaultKind?: MessagingTargetKind;
  ambiguousMessage?: string;
};

export function buildMessagingTarget(
  kind: MessagingTargetKind,
  id: string,
  raw: string,
): MessagingTarget {
  return {
    kind,
    id,
    raw,
    normalized: normalizeLowercaseStringOrEmpty(`${kind}:${id}`),
  };
}

export function ensureTargetId(params: {
  candidate: string;
  pattern: RegExp;
  errorMessage: string;
}): string {
  if (!params.pattern.test(params.candidate)) {
    throw new Error(params.errorMessage);
  }
  return params.candidate;
}

function toAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

export function parseMentionPrefixOrAtUserTarget(params: {
  raw: string;
  mentionPattern: RegExp;
  prefixes: Array<{ prefix: string; kind: MessagingTargetKind }>;
  atUserPattern: RegExp;
  atUserErrorMessage: string;
  caseInsensitivePrefixes?: boolean;
}): MessagingTarget | undefined {
  const match = params.raw.match(params.mentionPattern);
  if (match?.[1]) {
    return buildMessagingTarget("user", match[1], params.raw);
  }
  for (const { prefix, kind } of params.prefixes) {
    const matchesPrefix = params.caseInsensitivePrefixes
      ? toAsciiLower(params.raw.slice(0, prefix.length)) === toAsciiLower(prefix)
      : params.raw.startsWith(prefix);
    if (matchesPrefix) {
      const id = params.raw.slice(prefix.length).trim();
      if (id) {
        return buildMessagingTarget(kind, id, params.raw);
      }
    }
  }
  if (!params.raw.startsWith("@")) {
    return undefined;
  }
  const id = ensureTargetId({
    candidate: params.raw.slice(1).trim(),
    pattern: params.atUserPattern,
    errorMessage: params.atUserErrorMessage,
  });
  return buildMessagingTarget("user", id, params.raw);
}

export function requireTargetKind(params: {
  platform: string;
  target: MessagingTarget | undefined;
  kind: MessagingTargetKind;
}): string {
  const kindLabel = params.kind;
  if (!params.target) {
    throw new Error(`${params.platform} ${kindLabel} id is required.`);
  }
  if (params.target.kind !== params.kind) {
    throw new Error(`${params.platform} ${kindLabel} id is required (use ${kindLabel}:<id>).`);
  }
  return params.target.id;
}
