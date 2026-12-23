export type ImageGenerationAttribution = {
  provider: string;
  user: string;
  sessionId: string;
};

// Keep per-call context outside JSON arguments and duplicate detection.
const attributionKey = Symbol("imageGenerationAttribution");

export function withImageGenerationAttribution(
  params: Record<string, unknown>,
  { provider, user, sessionId }: ImageGenerationAttribution,
) {
  for (const value of [provider, user, sessionId]) {
    if (typeof value !== "string" || !value || value.trim() !== value || value.length > 256) {
      throw new Error("Invalid image generation attribution");
    }
  }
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
