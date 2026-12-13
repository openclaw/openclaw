import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enPortals = {
  portalsPage: {
    readPermissionDenied: "You don’t have permission to view portals.",
    listLabel: "Active portals",
    portLabel: "Port {port}",
    openNewTab: "Open in new tab",
    closePortal: "Close {title}",
    closePermanentPortal: "Close {title} until the Gateway restarts",
    closePromptTitle: "Close {title}?",
    closePromptBody:
      "Its link stops working immediately. The agent or an operator has to open it again.",
    closePermanentPromptBody:
      "Its link stops working immediately. It’s declared in Gateway config, so it comes back when the Gateway restarts, or you can reopen it from Portals.",
    closeConfirm: "Close portal",
    permanentLabel: "Permanent",
    permanentHint:
      "Kept open by Gateway config. If closed, it comes back when the Gateway restarts or when you reopen it.",
    closedLabel: "Closed",
    closedTitle: "{title} is closed",
    closedBody:
      "It’s declared in Gateway config and comes back when the Gateway restarts. Reopen it now to use it.",
    reopen: "Reopen",
    reopenFailed: "Couldn’t reopen the portal. Try again. {error}",
    expand: "Expand {title}",
    restore: "Show all portals",
    previewTitle: "{title} portal preview",
    loading: "Loading portals…",
    emptyHint: "Ask the agent to start a portal:",
    unavailable: "This portal is no longer available. Ask the agent to reopen the app.",
    environmentStarting: "Starting your device…",
    waitingForApp: "Device ready. Waiting for your app…",
    environmentUnavailable: "This device is unavailable. Ask the agent to check it.",
    environmentStatusFailed: "Couldn’t check this device’s status.",
    environmentStopping: "This device is stopping.",
    checkAgain: "Check again",
    promptShow: "Show me in a portal.",
    promptStart: "Start the application in a portal.",
    promptMakeAvailable: "Make the server available in a portal.",
    unsupported: "This gateway does not support portals.",
    loadFailed: "Couldn’t load portals. Try again. {error}",
    closeFailed: "Couldn’t close the portal. Try again. {error}",
    unreachableTitle: "Portal isn’t reachable",
    unreachableBody:
      "Check the portal URL’s DNS, TLS, and network access. For private Tailscale Serve, allow its HTTPS port in your tailnet policy. For a reverse proxy, check the dedicated portal ingress route, then retry.",
    newTabRequiredTitle: "Open this HTTP portal in a new tab",
    newTabRequiredBody:
      "This portal uses HTTP with a different hostname or scheme from OpenClaw. Open the link in a new tab so its authentication cookies work, or use an HTTPS portal for an embedded preview.",
    ingressRequiredTitle: "Remote portal ingress required",
    ingressRequiredBody:
      "This Gateway returned a loopback URL, which points to your device. Use a browser on the computer running OpenClaw, enable managed private Tailscale Serve, or configure gateway.portals.ingress with a separate private HTTPS wildcard proxy. Forwarding only the Gateway port is not enough.",
    writeAccessRequiredTitle: "Write access required",
    writeAccessRequiredBody: "You need write access to view this portal.",
    retry: "Retry",
    embeddedRefresh: "Refresh",
    embeddedOptions: "Portal options",
    embeddedCopyLink: "Copy link",
    embeddedCopied: "Link copied",
    embeddedCopyFailed: "Couldn’t copy the link. Try again.",
    embeddedOpen: "Open portal",
    embeddedOpenBrowser: "Open in browser",
    embeddedClose: "Close portal",
    embeddedClosePermanent: "Close until restart",
    embeddedEmptyTitle: "No portal open",
    embeddedEmptyBody: "Ask the agent to start an app in a portal.",
    embeddedUnavailableTitle: "Portal is no longer available",
    embeddedUnavailableBody: "Ask the agent to reopen the app.",
    embeddedWriteAccessBody: "You need write access to view this portal.",
    embeddedNewTabRequiredTitle: "Can’t display this portal",
    embeddedNewTabRequiredBody:
      "This portal uses HTTP. An HTTPS address allows it to appear inside this panel.",
    embeddedIngressRequiredTitle: "This portal needs a remote address",
    embeddedIngressRequiredBody:
      "This local address belongs to the computer running OpenClaw. Use a remote portal address that this browser can reach.",
    embeddedUnreachableTitle: "Portal isn’t reachable",
    embeddedUnreachableBody: "Check the portal address and your connection, then try again.",
  },
} satisfies TranslationMap;

export const registerPortalsEnglish = Object.assign(
  () => {
    en.portalsPage = enPortals.portalsPage;
  },
  { catalog: enPortals },
);
