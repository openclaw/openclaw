import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function splitTrailingAuthProfile(raw: string): {
  model: string;
  profile?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { model: "" };
  }

  const lastSlash = trimmed.lastIndexOf("/");
  let profileDelimiter = trimmed.indexOf("@", lastSlash + 1);
  if (profileDelimiter <= 0) {
    return { model: trimmed };
  }

  for (const suffix of [/^\d{8}(?:@|$)/, /^(?:i?q\d+(?:_[a-z0-9]+)*|\d+bit)(?:@|$)/i]) {
    if (!suffix.test(trimmed.slice(profileDelimiter + 1))) {
      continue;
    }
    const nextDelimiter = trimmed.indexOf("@", profileDelimiter + 1);
    if (nextDelimiter < 0) {
      return { model: trimmed };
    }
    profileDelimiter = nextDelimiter;
  }

  const model = trimmed.slice(0, profileDelimiter).trim();
  const profile = trimmed.slice(profileDelimiter + 1).trim();
  if (!model || !profile) {
    return { model: trimmed };
  }

  return { model, profile };
}

export function parseModelAliasSelector(rawModel: string) {
  const trimmed = rawModel.trim();
  const { model: modelWithoutProfile } = splitTrailingAuthProfile(trimmed);
  const profileStripped = Boolean(modelWithoutProfile && modelWithoutProfile !== trimmed);
  const providerSeparator = modelWithoutProfile.indexOf("/");
  const qualifiedProvider =
    providerSeparator > 0 ? modelWithoutProfile.slice(0, providerSeparator) : undefined;
  const qualifiedModel = qualifiedProvider
    ? modelWithoutProfile.slice(providerSeparator + 1)
    : undefined;
  const aliasKeys = new Set(
    [
      trimmed,
      ...(profileStripped ? [modelWithoutProfile] : []),
      ...(qualifiedProvider ? [trimmed.slice(providerSeparator + 1)] : []),
      ...(qualifiedModel ? [qualifiedModel] : []),
    ].map(normalizeLowercaseStringOrEmpty),
  );
  return {
    trimmed,
    modelWithoutProfile,
    profileStripped,
    providerSeparator,
    qualifiedProvider,
    qualifiedModel,
    aliasKeys,
  };
}
