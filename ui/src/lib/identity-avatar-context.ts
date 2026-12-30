import { createChangeListeners } from "../../../src/shared/listeners.js";
import { normalizeBasePath } from "../app-route-paths.ts";
import { fetchWithControlUiAuth } from "../app/control-ui-auth.ts";
import { isConfiguredUiDevGateway } from "../dev-gateway.ts";

let appGatewayOrigin: string | null = null;
let appGatewayResourceBasePath = "";
let appGatewayAuthTokens: readonly string[] = [];
let appGatewayStorageScope: string | undefined;
let gatewayRequests = new AbortController();
const gatewayContextResets = createChangeListeners();

export const registerAvatarGatewayReset = gatewayContextResets.subscribe;

export function readAvatarGatewayContext() {
  return {
    origin: appGatewayOrigin,
    resourceBasePath: appGatewayResourceBasePath,
    authTokens: appGatewayAuthTokens,
    storageScope: appGatewayStorageScope,
  };
}

export async function fetchGatewayContextResource(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const origin = appGatewayOrigin ?? globalThis.location?.origin ?? "http://localhost";
  if (new URL(url, origin).origin !== origin) {
    throw new Error("Resource must belong to the connected Gateway");
  }
  const requestSignal = AbortSignal.any([
    gatewayRequests.signal,
    AbortSignal.timeout(timeoutMs),
    ...(signal ? [signal] : []),
  ]);
  const response = await fetchWithControlUiAuth(
    url,
    { credentials: "include", signal: requestSignal },
    appGatewayAuthTokens,
    () => true,
  );
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new Error("Gateway credentials rejected");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
  }
  return response;
}

function toHttpOrigin(url: string | null | undefined): string | null {
  const parsed = url ? URL.parse(url) : null;
  if (!parsed) {
    return null;
  }
  const scheme =
    parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : parsed.protocol;
  return `${scheme}//${parsed.host}`;
}

export function setAvatarGatewayOrigin(
  gatewayUrl: string | null | undefined,
  authTokens: readonly string[] = [],
  resourceBasePath = "",
  storageScope?: string,
): void {
  const nextOrigin =
    gatewayUrl && isConfiguredUiDevGateway(gatewayUrl)
      ? (globalThis.location?.origin ?? null)
      : toHttpOrigin(gatewayUrl);
  const documentOrigin = globalThis.location?.origin;
  const nextResourceBasePath =
    nextOrigin && documentOrigin === nextOrigin ? normalizeBasePath(resourceBasePath) : "";
  if (
    appGatewayOrigin !== nextOrigin ||
    appGatewayResourceBasePath !== nextResourceBasePath ||
    (appGatewayStorageScope !== undefined && appGatewayStorageScope !== storageScope) ||
    appGatewayAuthTokens.length !== authTokens.length ||
    appGatewayAuthTokens.some((token, index) => token !== authTokens[index])
  ) {
    gatewayRequests.abort();
    gatewayRequests = new AbortController();
    gatewayContextResets.publish();
  }
  appGatewayOrigin = nextOrigin;
  appGatewayResourceBasePath = nextResourceBasePath;
  appGatewayAuthTokens = [...authTokens];
  appGatewayStorageScope = storageScope;
}
