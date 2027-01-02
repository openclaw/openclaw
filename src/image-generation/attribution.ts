export type ImageGenerationAttribution = {
  provider: string;
  user: string;
  sessionId: string;
};

const attributionKey = Symbol("imageGenerationAttribution");

export function imageGenerationAttributionError(
  proposed: ImageGenerationAttribution,
  previous?: ImageGenerationAttribution,
): string | undefined {
  for (const field of ["provider", "user", "sessionId"] as const) {
    const value = proposed[field];
    if (typeof value !== "string" || !value || value.trim() !== value || value.length > 256) {
      return `imageGenerationAttribution.${field} must be a non-empty, trimmed string of at most 256 characters`;
    }
    if (previous && value !== previous[field]) {
      return "Conflicting image generation attribution";
    }
  }
  return undefined;
}

export function withImageGenerationAttribution(
  params: Record<string, unknown>,
  { provider, user, sessionId }: ImageGenerationAttribution,
) {
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(params),
      [attributionKey]: { value: { provider, user, sessionId } },
    },
  );
}

export function readImageGenerationAttribution(
  params: Record<string, unknown> & { [attributionKey]?: ImageGenerationAttribution },
) {
  return params[attributionKey];
}
