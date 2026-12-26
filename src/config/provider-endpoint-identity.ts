import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

type ProviderEndpointLike = {
  baseUrl?: string;
};

export function isAzureUrl(baseUrl: string, openAiOnly = false): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host.endsWith(".openai.azure.com") || (!openAiOnly && host.endsWith(".services.ai.azure.com"))
    );
  } catch {
    return false;
  }
}

export function normalizeCustomSetupBaseUrl(baseUrl: string): string {
  const suffix = baseUrl.search(/[?#]/);
  const pathEnd = suffix < 0 ? baseUrl.length : suffix;
  return baseUrl.slice(0, pathEnd).replace(/\/+$/, "") + baseUrl.slice(pathEnd);
}

export function azureResourceAlias(baseUrl: string): string | undefined {
  const resource =
    /^(https?:\/\/[^/\\?#]+)(?:\/openai\/(?:v1|deployments\/[A-Za-z0-9][\w.-]*))?([?#].*)?$/.exec(
      baseUrl,
    );
  return resource && isAzureUrl(baseUrl)
    ? `${resource[1]}/openai/v1${resource[2] ?? ""}`
    : undefined;
}

export function hasSameHost(a: string, b: string): boolean {
  try {
    return (
      normalizeLowercaseStringOrEmpty(new URL(a).hostname) ===
      normalizeLowercaseStringOrEmpty(new URL(b).hostname)
    );
  } catch {
    return false;
  }
}

export function providerEndpointsMatch(existingBaseUrl: string, candidateBaseUrl: string): boolean {
  const existing = normalizeCustomSetupBaseUrl(existingBaseUrl.trim());
  const candidate = normalizeCustomSetupBaseUrl(candidateBaseUrl.trim());
  if (existing === candidate) {
    return true;
  }
  return (
    (isAzureUrl(candidate) || isAzureUrl(existing)) &&
    hasSameHost(existingBaseUrl, candidateBaseUrl)
  );
}

export function resolveEndpointProviderId(params: {
  providers: Record<string, ProviderEndpointLike | undefined>;
  requestedId: string;
  baseUrl: string;
  explicitProviderId?: string;
}): { providerId: string; providerIdRenamedFrom?: string } {
  const { providers, requestedId, explicitProviderId } = params;
  const baseUrl = normalizeCustomSetupBaseUrl(params.baseUrl.trim());
  const existing = providers[requestedId];
  if (existing?.baseUrl) {
    if (
      normalizeCustomSetupBaseUrl(existing.baseUrl) === baseUrl ||
      (isAzureUrl(baseUrl) && hasSameHost(existing.baseUrl, baseUrl))
    ) {
      return { providerId: requestedId };
    }
  } else if (existing || explicitProviderId) {
    return { providerId: requestedId };
  }
  const suffixUrl = azureResourceAlias(baseUrl) ?? baseUrl;
  const prefix = `${requestedId}-`;
  let matchingSuffix: bigint | undefined;
  for (const [id, provider] of Object.entries(providers)) {
    if (!id.startsWith(prefix) || !provider?.baseUrl) {
      continue;
    }
    const digits = id.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(digits)) {
      continue;
    }
    const storedUrl = normalizeCustomSetupBaseUrl(provider.baseUrl);
    if ((azureResourceAlias(storedUrl) ?? storedUrl) !== suffixUrl) {
      continue;
    }
    const suffix = BigInt(digits);
    if (suffix >= 2n && (matchingSuffix === undefined || suffix < matchingSuffix)) {
      matchingSuffix = suffix;
    }
  }
  if (matchingSuffix !== undefined) {
    return {
      providerId: `${prefix}${matchingSuffix}`,
      ...(existing ? { providerIdRenamedFrom: requestedId } : {}),
    };
  }
  if (!existing) {
    return { providerId: requestedId };
  }
  let suffix = 2;
  while (providers[`${prefix}${suffix}`]) {
    suffix += 1;
  }
  return { providerId: `${prefix}${suffix}`, providerIdRenamedFrom: requestedId };
}
