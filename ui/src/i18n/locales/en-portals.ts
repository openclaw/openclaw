import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enPortals = {
  portalsPage: {
    readPermissionDenied: "You need read access to view portals. Ask a Gateway admin for access.",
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
    unsupported: "This Gateway doesn’t support portals.",
    loadFailed: "Couldn’t load portals. Try again. {error}",
    closeFailed: "Couldn’t close the portal. Try again. {error}",
    unreachableTitle: "Portal isn’t reachable",
    unreachableBody:
      "Check the portal address and your network connection, then select Retry. If it still fails, ask whoever manages the portal’s network access to check the address, HTTPS certificate, and access to its separate Tailscale port or private proxy.",
    newTabRequiredTitle: "Open this HTTP portal in a new tab",
    newTabRequiredBody:
      "This HTTP portal’s hostname or protocol doesn’t match the Control UI. Use the portal link to open a new tab, or use an HTTPS address for the preview.",
    ingressRequiredTitle: "This portal uses a local address",
    ingressRequiredBody:
      "Open the Control UI on the computer running OpenClaw and connect locally, or ask a Gateway admin to set up private Tailscale Serve or a separate private HTTPS proxy. Forwarding only the Gateway port won’t make the portal reachable.",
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
    embeddedUnavailableTitle: "This portal isn’t available",
    embeddedUnavailableBody: "Ask the agent to reopen the app.",
    embeddedWriteAccessBody: "You need write access to view this portal.",
    embeddedNewTabRequiredTitle: "Open this portal in a new tab",
    embeddedNewTabRequiredBody:
      "This HTTP portal’s hostname or protocol doesn’t match the Control UI. To preview it here, use an HTTPS portal address.",
    embeddedIngressRequiredTitle: "This portal needs a remote address",
    embeddedIngressRequiredBody:
      "This address points back to the device running your browser, not the remote Gateway. Connect locally from the computer running OpenClaw, or ask a Gateway admin for a private remote portal address.",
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
