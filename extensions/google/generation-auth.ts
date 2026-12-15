import type { ImageGenerationRequest } from "openclaw/plugin-sdk/image-generation";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import type { GoogleGenerationCapability } from "./model-auth-policy.js";

export async function resolveGoogleGenerationApiKey(
  req: Pick<ImageGenerationRequest, "cfg" | "agentDir" | "authStore" | "model">,
  capability: GoogleGenerationCapability,
): Promise<string> {
  const { apiKey } = await resolveApiKeyForProvider({
    provider: "google",
    modelId: req.model,
    cfg: req.cfg,
    agentDir: req.agentDir,
    store: req.authStore,
    capability,
  });
  if (!apiKey) {
    throw new Error("Google API key missing");
  }
  return apiKey;
}
