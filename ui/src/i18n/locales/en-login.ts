import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enLogin = {
  connection: {
    help: {
      title: "How to connect",
      step1: "On the computer where OpenClaw is installed, start the Gateway:",
      step2: "Get a one-time sign-in link:",
      step3:
        "Enter the Gateway URL and secret above, or open the link. Example for the work profile: openclaw --profile work dashboard.",
      docsLink: "Read the docs →",
    },
  },
  login: {
    unsupportedBrowser: {
      title: "Update your browser to use OpenClaw",
      description: "This browser is missing features OpenClaw needs to display menus and dialogs.",
      apple: "Use macOS 26.2 or iOS 26.2 or later, with Safari 26.2 or later.",
      browsers: "You can also use Chrome or Firefox released within the last six months.",
      native: "On an older Mac, open this page in an up-to-date browser instead.",
      open: "Open in browser",
      opened: "Opened in your default browser.",
      failed: "Couldn’t open your browser. Copy this page’s address into an up-to-date browser.",
    },
    heading: "Connect to OpenClaw",
    lede: "Enter the Gateway URL and secret, or open the one-time link from openclaw dashboard on the computer running OpenClaw.",
    gatewayUrl: "Gateway URL",
    gatewaySettings: "Gateway settings",
    noAccess: "Your account can’t view anything on this Gateway. Ask an admin for access.",
    secret: "Gateway secret",
    setupCodeHint:
      "This is a device setup code for the OpenClaw mobile app, not the Gateway secret. Paste it in the app's Gateway settings instead; the Gateway secret comes from openclaw gateway auth-token --show on the Gateway host.",
    secretPlaceholder: "Paste the token or type the password",
    runOnHost: "Run on the computer running OpenClaw",
    browserPair: {
      action: "Pair this browser",
      open: "Pair with a code instead",
      back: "Back to sign-in",
      intro:
        "Run the command yourself on the computer running OpenClaw, or sign in instead. Never share the code: approving it gives this browser administrator access.",
      runOnGatewayHost: "Run on the computer running OpenClaw",
      reconnecting: "Couldn’t check for approval. Retrying with the same code.",
      cancelling: "Withdrawing the request on the Gateway…",
      cancelled: "Pairing request withdrawn.",
      cancelFailed:
        "Your pairing request might still be open or already approved. Choose Retry cancellation to try withdrawing it again.",
      retryCancel: "Retry cancellation",
      alreadyApproved:
        "The pairing request was already approved, so Cancel didn’t remove access. Choose Continue to connect.",
      continue: "Continue",
      getCode: "Get a code",
      starting: "Requesting a pairing code…",
      waiting:
        "Keep this page open while you approve the code. Browser codes don’t appear in the pending list in Devices.",
      failure: {
        identityRequired:
          "This Gateway requires a sign-in that verifies who you are. Ask an admin how to sign in.",
        declined:
          "An OpenClaw administrator declined this pairing request. Check with them before choosing Retry.",
        expired: "This pairing code no longer works. Choose Retry to request another one.",
        busy: "Too many pairing requests right now. Wait before choosing Retry.",
        unavailable:
          "Couldn’t get a pairing code. Choose Retry, or choose Back to sign-in to use a different method.",
        noIdentity: "This browser couldn’t get ready for pairing. Choose Retry to try again.",
      },
    },
    connection: {
      target: "Connecting to {host}",
      secretEntered: "secret entered",
      noSecret: "no secret",
      change: "Change",
    },
    toggleSecretVisibility: "Toggle Gateway secret visibility",
    failure: {
      rawError: "Show details",
      busy: {
        title: "Gateway is busy",
        summary:
          "Couldn’t connect because the Gateway is busy. This page will retry automatically.",
        countdown: "Retrying in {seconds}s…",
        retrying: "Retrying now…",
      },
      profileUnavailable: {
        title: "Couldn’t verify your account",
        summary: "OpenClaw can’t connect this browser until it verifies your account.",
        stepRetry: "Wait a moment, then choose Connect.",
        stepAdmin:
          "If you still can’t connect, ask a Gateway admin to check what’s blocking account verification.",
      },
      verifiedUserRequired: {
        title: "Verified identity required",
        summary:
          "This Gateway requires a verified sign-in for this connection. Device and setup tokens don’t identify a person.",
        stepIdentity:
          "Open OpenClaw through your sign-in proxy or Tailscale Serve, if your Gateway is set up for it.",
        stepSharedSecret:
          "If you’re authorized to administer this Gateway and it accepts a shared token or password, open Change, enter it in Gateway secret, and choose Connect.",
      },
      accessDenied: {
        title: "No access to this Gateway",
        summary: "Couldn’t connect because your account doesn’t have access to this Gateway.",
        stepAdmin: "Ask an admin to grant or restore your access.",
        stepFindProfile:
          "Admins can find your profile with openclaw users list --json, then assign a role with users.setRole.",
        stepReconnect:
          "Sign in with a different account, or choose Connect after an admin grants access.",
      },
      authRequired: {
        title: "This Gateway expects its token",
        passwordTitle: "This Gateway expects its password",
        summary: "Couldn’t connect to {host}. Enter its token or password to continue.",
        stepPaste:
          "If you manage this Gateway and it uses a token, run openclaw gateway auth-token --show in an interactive terminal on its computer. Paste the token into Gateway secret.",
        stepProfile:
          "Example for the work profile: openclaw --profile work gateway auth-token --show",
        stepPassword: "Type the configured Gateway password into Gateway secret.",
        stepGenerate:
          "If you manage this Gateway, generate a token only after confirming it uses token mode and has no token configured. Run openclaw doctor --generate-gateway-token on its computer. If Doctor configures a token, restart the Gateway and run the token lookup again.",
        stepConnect: "Click Connect again after updating the Gateway secret.",
      },
      deviceTokenRepair: {
        staleTitle: "The Gateway secret changed",
        legacyTitle: "This browser’s pairing is out of date",
        summary: "Pair this browser again to reconnect.",
      },
      authFailed: {
        title: "Gateway secret rejected",
        summary:
          "Couldn’t connect with this token or password. Check that it belongs to this Gateway and try again.",
        stepDashboard:
          "If you manage this Gateway, run openclaw dashboard --no-open on its computer. OpenClaw tries to copy a one-time pairing link. If this Gateway uses a token, you can instead run openclaw gateway auth-token --show there in an interactive terminal.",
        stepReplace: "Replace the Gateway secret with the token for this Gateway URL.",
      },
      bootstrapInvalid: {
        title: "Pairing link is no longer valid",
        summary:
          "Couldn’t use this one-time link. It may have expired or already been used. Get a new link instead of changing the Gateway secret.",
        stepOpen:
          "Open the new link in this browser. Pairing links work once and expire after ten minutes.",
        stepJson:
          "If the browser or clipboard is unavailable, run openclaw dashboard --json --browser-only on the computer running OpenClaw and open its browserUrl in this browser.",
      },
      trustedProxy: {
        title: "Proxy sign-in failed",
        summary:
          "The Gateway didn’t accept this connection. If you’re already using the sign-in proxy or need its address, ask an admin for help.",
        stepSignIn: "Open OpenClaw through the sign-in proxy, not the Gateway directly.",
        stepHeaders:
          "Ask an admin to check your account access and whether the Gateway trusts the proxy. The proxy must forward the identity header and any other required headers on WebSocket upgrade requests.",
        stepNoToken: "A Gateway token cannot replace proxy authentication.",
      },
      rateLimited: {
        title: "Too many failed attempts",
        summary:
          "Couldn’t sign in because there were too many failed attempts. Wait before trying again.",
        stepStop: "Stop retrying from this tab for a moment.",
        stepWait: "After waiting, choose Connect to try again.",
        stepCheckClients:
          "If you manage other apps or devices that connect to this Gateway, check whether they’re also failing to sign in.",
      },
      pairing: {
        title: "Approve this browser",
        scopeTitle: "Approve the new access level",
        roleTitle: "Approve the new role",
        metadataTitle: "Re-approve this browser",
        restoreTitle: "Approve this browser again",
        restoreSummary:
          "This browser’s {role} access to {host} isn’t active. The request doesn’t add access. Have someone with device approval access approve it on the computer running OpenClaw.",
        roleSummary:
          "Couldn’t connect to {host} because this browser is asking for the {role} role, which it doesn’t have yet. Approve the request on the computer running OpenClaw.",
        scopeSummary:
          "Couldn’t connect to {host} because this browser is asking for more access: {scopes}. Approve the request on the computer running OpenClaw.",
        summary:
          "Couldn’t connect to {host} until this browser is approved. Approve it on the computer running OpenClaw.",
        upgradeSummary:
          "Couldn’t connect to {host} with the requested access. Approve the new request on the computer running OpenClaw.",
        stepDashboard:
          "If you manage this Gateway and intend to give this browser admin access, run openclaw dashboard on the computer running OpenClaw. Open the one-time link in this browser.",
        stepProfile:
          "If the Gateway uses a named profile, use that profile. For example: openclaw --profile work {approve}",
        stepLatest:
          "This previews the newest request. Run the printed approval command only if the device matches this browser.",
        stepReconnect: "Once approved, choose Connect.",
        waiting: "Waiting for approval… This page connects automatically once approved.",
        queuedDraft:
          "Queued: sends after reconnecting to the same account. Edit or cancel to stop it.",
        cancelSend: "Cancel queued send",
        queueSend: "Queue send",
        checkNow: "Check now",
        declinedTitle: "Access request declined",
        declinedSummary:
          "Couldn’t connect because this browser’s access request was declined. Automatic retries have stopped. You can request approval again.",
        expiredTitle: "Access request expired",
        expiredSummary:
          "Couldn’t connect because this browser’s access request expired. Choose Request again to try connecting.",
        requestAgain: "Request again",
      },
      browserBlocked: {
        title: "Browser blocked the Gateway connection",
        summary:
          "Check the Gateway URL. If the Gateway uses HTTPS, use its wss:// address. If the address is already correct, open Show details.",
      },
      insecure: {
        title: "Secure access requirements",
        pluginTitle: "This plugin needs a secure page",
        summary: "Couldn’t connect because the Gateway requires this browser to identify itself.",
        stepHttps:
          "If this page isn’t secure, use the Control UI’s HTTPS address (for example, through Tailscale Serve) or, on the computer running OpenClaw, this Gateway’s loopback address (localhost).",
        stepAvoidDisable:
          "Changing the Gateway secret won’t help this browser identify itself. Use HTTPS instead of a remote HTTP address.",
      },
      remotePluginFrame: {
        title: "Not available over remote access",
        summary:
          "This plugin page opens in an isolated frame that OpenClaw ID remote access can’t carry. Open it from the Gateway’s own address instead.",
      },
      origin: {
        title: "Page address not allowed",
        summary:
          "Couldn’t connect because this page’s address isn’t allowed. Ask an admin to allow it.",
        stepAllowedOrigins:
          "If this is the right address, ask a Gateway admin to check Web App Allowed Origins (gateway.controlUi.allowedOrigins).",
        stepFullOrigin:
          "Use the scheme and host, plus the port if needed (for example, http://localhost:5173). Don’t include a path or wildcard.",
        stepRestart: "Once the admin confirms the change is active, choose Connect.",
      },
      protocol: {
        title: "Incompatible versions",
        summary:
          "Couldn’t connect because this page and the Gateway use incompatible versions. Choose Refresh page or reopen OpenClaw.",
        refresh: "Refresh page",
        stepDashboard:
          "If you manage this Gateway, run openclaw dashboard on the computer running OpenClaw to reopen its Control UI.",
        stepDevUi:
          "If you use pnpm ui:dev, restart it from a checkout that matches the Gateway’s version, then reload the page.",
        stepRestart:
          "If you manage the Gateway and haven’t restarted it since updating OpenClaw, restart it now.",
      },
      network: {
        title: "Gateway connection failed",
        summary: "Couldn’t connect to {host}. Check the Gateway URL and your network connection.",
        stepGateway:
          "If you manage the Gateway, run openclaw status on the computer running OpenClaw. If you normally run the Gateway in a terminal and it’s stopped, start it with openclaw gateway run.",
        stepUrl:
          "If you reach this Gateway over HTTPS, including through Tailscale Serve, use its wss:// address in Gateway URL.",
        stepDashboard:
          "If you manage the Gateway, run openclaw dashboard --no-open on the computer running OpenClaw. On success, it prints the local Control UI address and tries to copy a one-time pairing link.",
      },
    },
  },
} satisfies TranslationMap;

export const registerLoginEnglish = Object.assign(
  () => {
    Object.assign(en.connection.help, enLogin.connection.help);
    Object.assign(en.login, enLogin.login);
  },
  { catalog: enLogin },
);
