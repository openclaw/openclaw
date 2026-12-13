export type MiniMaxRegion = "cn" | "global";

const MINIMAX_OAUTH_CONFIG = {
  cn: {
    baseUrl: "https://api.minimaxi.com",
    oauthBaseUrl: "https://account.minimaxi.com",
    clientId: "78257093-7e40-4613-99e0-527b14b39113",
  },
  global: {
    baseUrl: "https://api.minimax.io",
    oauthBaseUrl: "https://account.minimax.io",
    clientId: "78257093-7e40-4613-99e0-527b14b39113",
  },
} as const;

export function getOAuthEndpoints(region: MiniMaxRegion) {
  const config = MINIMAX_OAUTH_CONFIG[region];
  return {
    codeEndpoint: `${config.oauthBaseUrl}/oauth2/device/code`,
    tokenEndpoint: `${config.oauthBaseUrl}/oauth2/token`,
    clientId: config.clientId,
    baseUrl: config.baseUrl,
    hostname: new URL(config.oauthBaseUrl).hostname,
  };
}

export function resolveMiniMaxRegionFromBaseUrl(
  baseUrl: string | undefined,
): MiniMaxRegion | undefined {
  let hostname: string;
  try {
    hostname = new URL(baseUrl ?? "").hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (hostname === "api.minimax.cn") {
    return "cn";
  }
  const regions: MiniMaxRegion[] = ["global", "cn"];
  return regions.find(
    (region) => new URL(MINIMAX_OAUTH_CONFIG[region].baseUrl).hostname === hostname,
  );
}

export function resolveMiniMaxRefreshRegion(
  tokenEndpoint: string | undefined,
  providerBaseUrl: string | undefined,
): { region: MiniMaxRegion } | { error: string } {
  const regions: MiniMaxRegion[] = ["global", "cn"];
  const region = regions.find(
    (candidate) => getOAuthEndpoints(candidate).tokenEndpoint === tokenEndpoint,
  );
  if (!region) {
    return { error: "This MiniMax sign-in does not record the account region it was issued for." };
  }
  const configuredRegion = resolveMiniMaxRegionFromBaseUrl(providerBaseUrl);
  if (configuredRegion && configuredRegion !== region) {
    return {
      error: `This MiniMax sign-in was issued for the ${region === "cn" ? "CN" : "Global"} region, but models.providers.minimax-portal.baseUrl now points to ${MINIMAX_OAUTH_CONFIG[configuredRegion].baseUrl}.`,
    };
  }
  return { region };
}
