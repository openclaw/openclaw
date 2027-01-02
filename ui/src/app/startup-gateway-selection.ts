import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { ApplicationGateway } from "./gateway.ts";
import { releaseNativeForBrowserSignIn } from "./native-admission.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";
import { resolveGatewayCredentialsForUrlEdit } from "./settings.ts";
import type { resolveApplicationStartupSettings } from "./startup-settings.ts";

function sameEndpoint(left: string, right: string) {
  const endpoint = URL.parse(left);
  return endpoint !== null && endpoint.href === URL.parse(right)?.href;
}

export function createStartupGatewaySelection(
  startup: ReturnType<typeof resolveApplicationStartupSettings>,
) {
  const native = startup.pendingNativeControlAuth;
  let link =
    startup.pendingGatewayUrl !== null
      ? {
          gatewayUrl: startup.pendingGatewayUrl,
          token: startup.pendingGatewayToken,
          bootstrapToken: startup.pendingBootstrapToken ?? "",
          ...(startup.pendingBootstrapProfile
            ? { bootstrapProfile: startup.pendingBootstrapProfile }
            : {}),
        }
      : null;
  const changes = createChangeListeners();
  const consume = () => {
    if (link) {
      link = null;
      changes.publish();
    }
  };
  let decision: { kind: "native"; url: string } | { kind: "browser" } | undefined;
  return {
    subscribe: changes.subscribe,
    get pending() {
      return link;
    },
    nativeAuthForGateway: (url: string) =>
      decision?.kind === "native" && sameEndpoint(url, decision.url)
        ? native?.nativeConnectAuth
        : undefined,
    cancel: consume,
    admit(gateway: ApplicationGateway, gatewayUrl: string) {
      if (!native || decision || (native.deferBrowserStart && !gateway.isConnectionDeferred?.())) {
        return false;
      }
      decision = { kind: "native", url: gatewayUrl };
      if (link && (startup.implicitPageSignIn || sameEndpoint(link.gatewayUrl, gatewayUrl))) {
        consume();
      }
      setNativeControlHost(true);
      gateway.releaseDeferredConnection?.();
      gateway.connect({ gatewayUrl, token: "", password: "", bootstrapToken: "" });
      return true;
    },
    confirm(gateway: ApplicationGateway) {
      if (!link) {
        return false;
      }
      releaseNativeForBrowserSignIn(gateway);
      if (gateway.isConnectionDeferred?.()) {
        return false;
      }
      const pending = link;
      decision = { kind: "browser" };
      consume();
      const credentials = resolveGatewayCredentialsForUrlEdit(
        gateway.connection.gatewayUrl,
        pending.gatewayUrl,
        gateway.connection,
      );
      gateway.connect({
        gatewayUrl: pending.gatewayUrl,
        token: pending.bootstrapToken ? "" : (pending.token ?? credentials.token),
        password: credentials.password,
        bootstrapToken: pending.bootstrapToken,
        bootstrapProfile: pending.bootstrapProfile,
      });
      return true;
    },
  };
}
