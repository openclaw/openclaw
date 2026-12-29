import type { MediaUnderstandingCapability } from "./types.js";

type MediaCapabilityProvider = {
  capabilities?: readonly MediaUnderstandingCapability[];
  transcribeAudio?: unknown;
  transcribeAudioWithContext?: unknown;
  describeImage?: unknown;
  describeVideo?: unknown;
};

export function providerSupportsCapability(
  provider: MediaCapabilityProvider | undefined,
  capability: MediaUnderstandingCapability,
): boolean {
  if (!provider) {
    return false;
  }
  if (capability === "audio") {
    return Boolean(provider.transcribeAudioWithContext || provider.transcribeAudio);
  }
  if (capability === "image") {
    return Boolean(provider.describeImage || provider.capabilities?.includes("image"));
  }
  return Boolean(provider.describeVideo);
}
