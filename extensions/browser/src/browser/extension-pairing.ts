import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveAuthenticatedLocalGatewayTargetV1,
  resolveGatewayPort,
} from "openclaw/plugin-sdk/gateway-config-runtime";
import type { GatewayRpcOpts } from "openclaw/plugin-sdk/gateway-runtime";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { relayListenerAudience } from "../../chrome-extension/modules/relay-listener.js";
import {
  readAuthenticatedBrowserGatewayDescriptor,
  resolveBrowserRelayDescriptor,
} from "./extension-relay-descriptor.js";
import { effectiveBrowserRelayAuthRelease } from "./extension-relay/auth-release.js";

/** Gateway route for extension pairing that must wake Browser control. */
const GATEWAY_EXTENSION_RELAY_PATH = "/browser/extension";

type BrowserExtensionPairing = {
  pairingString: string;
  relayPort: number;
  topology: "local" | "browser-node" | "direct-remote";
};

/** Resolve a safe Gateway relay URL with the v3-bound route path. */
function buildGatewayExtensionRelayUrl(raw: string): URL {
  const url = URL.parse(raw.trim());
  if (!url) {
    throw new Error("--gateway-url must be a valid ws:// or wss:// URL");
  }
  const secure = url.protocol === "wss:";
  const localPlaintext = url.protocol === "ws:" && isLoopbackHost(url.hostname);
  if (!secure && !localPlaintext) {
    throw new Error("--gateway-url must use wss:// (ws:// is allowed only for loopback)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("--gateway-url must not include credentials, a query, or a fragment");
  }
  if (url.pathname !== "/") {
    throw new Error(
      "--gateway-url must not include a path prefix; Browser Relay Authentication v3 binds the exact /browser/extension path",
    );
  }
  url.pathname = GATEWAY_EXTENSION_RELAY_PATH;
  return url;
}

/**
 * Build the canonical host-owned extension pairing used by both the CLI and
 * native bootstrap. A direct remote pairing is opt-in because its key belongs
 * to the remote Gateway rather than the browser host.
 */
export async function buildBrowserExtensionPairing(params: {
  cfg: OpenClawConfig;
  gatewayUrl?: string;
  localTransport?: "relay" | "gateway";
  profile?: string;
  authVersion?: 2 | 3;
  gatewayRpc?: GatewayRpcOpts;
}): Promise<BrowserExtensionPairing> {
  const authVersion = params.authVersion ?? 2;
  if (authVersion === 2 && effectiveBrowserRelayAuthRelease().minimumAuthVersion === 3) {
    throw new Error(
      "Browser relay authentication v3 is required. Update the extension and request --auth-version 3.",
    );
  }
  const descriptor = await resolveBrowserRelayDescriptor(params.cfg, params.profile, authVersion);
  const { token, metadata } = descriptor;
  let relayPort = descriptor.relayPort;
  const gateway = params.gatewayUrl?.trim();
  const configuredRemote =
    !gateway && params.cfg.gateway?.mode === "remote" ? params.cfg.gateway.remote?.url?.trim() : "";
  if (
    !gateway &&
    !configuredRemote &&
    params.cfg.gateway?.tls?.enabled === true &&
    (authVersion === 2 || params.localTransport === "gateway")
  ) {
    throw new Error("Gateway TLS pairing requires --gateway-url wss://<certificate-host>[:port]");
  }
  const gatewayHint =
    gateway ||
    configuredRemote ||
    `${params.cfg.gateway?.tls?.enabled ? "wss" : "ws"}://127.0.0.1:${resolveGatewayPort(params.cfg)}`;
  // Native local bootstrap needs the Gateway to wake Browser control. Manual
  // local pairing and browser nodes target an already-running host relay.
  const relayUrl =
    gateway || (!configuredRemote && params.localTransport === "gateway")
      ? buildGatewayExtensionRelayUrl(gatewayHint)
      : new URL(`ws://127.0.0.1:${relayPort}/extension`);
  if (!gateway && params.profile && relayUrl.pathname === GATEWAY_EXTENSION_RELAY_PATH) {
    relayUrl.searchParams.set("profile", params.profile);
  }
  relayUrl.searchParams.set("gateway", gatewayHint);
  if ("schemaVersion" in metadata) {
    let owner = metadata.owner;
    let browserProfile = metadata.profile;
    let keyId = metadata.auth.keyId;
    let listener = relayListenerAudience("relay", relayPort);
    if (relayUrl.pathname === GATEWAY_EXTENSION_RELAY_PATH) {
      const selected = new URL(gatewayHint);
      const localTarget =
        params.gatewayRpc?.url || params.gatewayRpc?.port
          ? null
          : await resolveAuthenticatedLocalGatewayTargetV1();
      const rpc =
        params.gatewayRpc?.url || params.gatewayRpc?.port
          ? params.gatewayRpc
          : localTarget
            ? { port: String(localTarget.port), expectUrl: localTarget.url }
            : selected.protocol === "ws:" && isLoopbackHost(selected.hostname)
              ? { port: selected.port || "80" }
              : { url: gatewayHint };
      const running = await readAuthenticatedBrowserGatewayDescriptor(rpc, params.profile);
      if (running.keyId !== keyId) {
        throw new Error("The selected Gateway does not own this browser relay pairing");
      }
      owner = running.owner;
      browserProfile = running.profile;
      keyId = running.keyId;
      relayPort = running.relayPort;
      listener = running.listener;
    }
    relayUrl.searchParams.set("schema", "1");
    relayUrl.searchParams.set("auth", "3");
    relayUrl.searchParams.set("owner", owner);
    relayUrl.searchParams.set("browserProfile", browserProfile);
    relayUrl.searchParams.set("keyId", keyId);
    relayUrl.searchParams.set("relayPort", String(relayPort));
    relayUrl.searchParams.set("listener", listener);
  }
  return {
    pairingString: `${relayUrl.toString()}#${token}`,
    relayPort,
    topology:
      gateway && params.localTransport !== "gateway"
        ? "direct-remote"
        : configuredRemote
          ? "browser-node"
          : "local",
  };
}
