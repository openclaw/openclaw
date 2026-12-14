import type { Model } from "../types.js";

export function isCloudflareProvider(provider: string): boolean {
  return provider === "cloudflare-workers-ai" || provider === "cloudflare-ai-gateway";
}

export function resolveCloudflareBaseUrl(model: Model): string {
  const url = model.baseUrl;
  if (!url.includes("{")) {
    return url;
  }
  return url.replace(/\{([A-Z_][A-Z0-9_]*)\}/g, (_match, name: string) => {
    const value = process.env[name];
    if (!value) {
      throw new Error(`${name} is required for provider ${model.provider} but is not set.`);
    }
    return value;
  });
}
