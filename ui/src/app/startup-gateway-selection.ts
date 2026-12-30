import type { ApplicationGateway } from "./gateway.ts";
import { releaseNativeForBrowserSignIn } from "./native-admission.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";
import { resolveGatewayCredentialsForUrlEdit } from "./settings.ts";
import type { resolveApplicationStartupSettings } from "./startup-settings.ts";

// One startup link, consumed by matching admission, cancellation or an explicit switch.
// The store owns the connection barrier, including timeout and browser takeover.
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
  let decision: { kind: "native"; url: string } | { kind: "browser" } | undefined;
  return {
    get pending() {
      return link;
    },
    nativeAuthForGateway: (url: string) =>
      decision?.kind === "native" && url === decision.url ? native?.nativeConnectAuth : undefined,
    cancel() {
      link = null;
    },
    admit(gateway: ApplicationGateway, gatewayUrl: string) {
      if (!native || decision || (native.deferBrowserStart && !gateway.isConnectionDeferred?.())) {
        return false;
      }
      decision = { kind: "native", url: gatewayUrl };
      if (link && (startup.implicitPageSignIn || sameEndpoint(link.gatewayUrl, gatewayUrl))) {
        consume();
      }
      decision = { kind: "native", url: gatewayUrl };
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
      link = null;
      decision = { kind: "browser" };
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
