import {
  normalizeGatewayClientId,
  normalizeGatewayClientMode,
} from "@openclaw/gateway-protocol/client-info";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";

type NativeControlAuth = {
  gatewayUrl?: string | null;
  nativeConnectAuth?: boolean;
  token?: string | null;
  password?: string | null;
  client?: {
    id?: string | null;
    mode?: string | null;
    platform?: string | null;
    deviceFamily?: string | null;
    instanceId?: string | null;
    scopes?: unknown;
  } | null;
};

declare global {
  interface Window {
    __OPENCLAW_NATIVE_CONTROL_AUTH__?: NativeControlAuth;
  }
}

export function readNativeControlAuth(hash: string, remoteIngress: boolean) {
  const injected =
    remoteIngress || typeof window === "undefined"
      ? undefined
      : window["__OPENCLAW_NATIVE_CONTROL_AUTH__"];
  const portGateway =
    !remoteIngress && new URLSearchParams(hash.replace(/^#/, "")).get("nativeControlAuth");
  const auth: NativeControlAuth | undefined =
    injected ?? (portGateway ? { gatewayUrl: portGateway, nativeConnectAuth: true } : undefined);
  return { auth, messagePort: !injected && Boolean(portGateway) };
}

export function normalizeNativeClientMetadata(client: NativeControlAuth["client"]) {
  const clientName = normalizeGatewayClientId(client?.id);
  const mode = normalizeGatewayClientMode(client?.mode);
  const platform = normalizeOptionalString(client?.platform);
  const deviceFamily = normalizeOptionalString(client?.deviceFamily);
  const instanceId = normalizeOptionalString(client?.instanceId);
  const scopes = normalizeUniqueTrimmedStringList(client?.scopes);
  return clientName && mode && platform && deviceFamily && scopes.length > 0
    ? { clientName, mode, platform, deviceFamily, ...(instanceId ? { instanceId } : {}), scopes }
    : null;
}
