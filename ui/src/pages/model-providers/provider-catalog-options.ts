import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import type { LoginProvider } from "./login-providers.ts";

const LOCAL_PROVIDER_CATEGORIES = new Set([
  "apple-fm",
  "ollama",
  "lmstudio",
  "llama-cpp",
  "llama-app",
  "llmman",
  "omlx",
  "vllm",
  "sglang",
]);

export function isLocalProviderCategory(provider: string | undefined): boolean {
  return provider !== undefined && LOCAL_PROVIDER_CATEGORIES.has(provider);
}

export function localAccountProviders(providers: LoginProvider[]): LoginProvider[] {
  return providers.flatMap((provider) => {
    const authProviders = provider.authProviders.filter(isLocalProviderCategory);
    if (!authProviders.length) {
      return [];
    }
    return [
      {
        ...provider,
        authProviders,
        choices: provider.choices.filter((choice) => authProviders.includes(choice.authProvider)),
        apiKeyProviders: provider.apiKeyProviders.filter(isLocalProviderCategory),
      },
    ];
  });
}

export function matchesProviderSearch(
  query: string,
  entry: { id: string; label: string; brandId?: string; hint?: string; groupLabel?: string },
): boolean {
  const needle = query.trim().toLocaleLowerCase().normalize("NFC");
  return [
    entry.id,
    entry.label,
    entry.hint,
    entry.groupLabel,
    entry.brandId,
    entry.brandId ? providerDisplayLabel(entry.brandId) : undefined,
  ].some((value) => value?.toLocaleLowerCase().normalize("NFC").includes(needle));
}
