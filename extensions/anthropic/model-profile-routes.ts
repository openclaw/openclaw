function opusProfileRoute(release: "5" | "5-6") {
  const profileName = `anthropic-opus-${release}` as const;
  const parentName = `anthropic-opus-sonnet-${release}` as const;
  return {
    provider: "anthropic",
    profileName,
    parentName,
    parentProfileId: `openclaw/${parentName}`,
    classId: `openclaw:${profileName}`,
  } as const;
}

export const ANTHROPIC_OPUS_PROFILE_ROUTES = {
  "5": opusProfileRoute("5"),
  "5-6": opusProfileRoute("5-6"),
} as const;
