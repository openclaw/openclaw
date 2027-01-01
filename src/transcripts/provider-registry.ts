import { createMediaProviderRegistry } from "../media-generation/provider-registry.js";
export { normalizeCapabilityProviderId as normalizeTranscriptSourceProviderId } from "../plugins/provider-registry-shared.js";

export const {
  listProviders: listTranscriptSourceProviders,
  getProvider: getTranscriptSourceProvider,
} = createMediaProviderRegistry("transcriptSourceProviders", { directLookup: true });
