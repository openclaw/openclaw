import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { escapeHtml } from "openclaw/plugin-sdk/text-utility-runtime";

export const TELEGRAM_MINIAPP_EXPIRED_MESSAGE =
  "This link expired. Run /controlui again in your bot chat.";

const PORTAL_HELP_DELAY_MS = 15_000;

export function renderTelegramMiniAppPage(params: {
  accountId: string;
  scriptNonce: string;
  cfg?: OpenClawConfig;
  portal?: boolean;
}): string {
  const portal = params.portal === true;
  const title = portal ? "Portal" : "OpenClaw";
  const help = portal
    ? `<details>
      <summary>Portal help</summary>
      <div id="direct" hidden>
        <p>Some apps block embedded views. Open the Portal directly in this window instead.</p>
        <button type="button">Open Portal</button>
      </div>
      <p>For an expired link, check that the Portal is running and send <code>/controlui portal &lt;id&gt;</code> again in your bot chat.</p>
    </details>`
    : "";
  const failure = portal
    ? "This Portal is unavailable or the link expired. Check that the Portal is open and reachable over HTTPS, then request a fresh link in your bot chat."
    : TELEGRAM_MINIAPP_EXPIRED_MESSAGE;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
    body.portal { display: flex; flex-direction: column; align-items: stretch; height: 100vh; height: 100dvh; min-height: 0; }
    .portal main { margin: auto; }
    details { max-height: 50%; overflow: auto; flex: none; border-bottom: 1px solid GrayText; }
    summary { padding: 12px 16px; font-size: 14px; font-weight: 600; line-height: 20px; cursor: pointer; }
    details p { padding: 0 16px 12px; }
    details button { margin: 0 16px 12px; padding: 0 16px; min-height: 44px; font: inherit; cursor: pointer; }
    iframe { flex: 1; width: 100%; min-height: 0; border: 0; }
    main { width: min(28rem, calc(100vw - 2rem)); }
    h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
    p { margin: 0; line-height: 1.5; }
  </style>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
</head>
<body${portal ? ' class="portal"' : ""}>
  ${help}
  <main>
    <h1>${title}</h1>
    <p id="status">Opening ${title}...</p>
  </main>
  <script nonce="${escapeHtml(params.scriptNonce)}">
    const accountId = ${JSON.stringify(params.accountId)};
    const launchTicket = new URLSearchParams(location.hash.slice(1)).get("launchTicket") || "";
    const portal = ${portal};
    const status = document.getElementById("status");
    const showExpired = () => {
      status.textContent = ${JSON.stringify(failure)};
    };
    const webApp = window.Telegram && window.Telegram.WebApp;
    const initData = webApp && typeof webApp.initData === "string" ? webApp.initData : "";
    if (!initData || !launchTicket) {
      showExpired();
    } else {
      webApp.ready();
      // AbortController works in WebViews that predate AbortSignal.timeout.
      // Clear the timer after either outcome so a successful handoff is not aborted later.
      const authController = new AbortController();
      const authTimeout = setTimeout(function () {
        authController.abort();
      }, ${resolveTimeoutMs("plugin.telegram.miniapp-auth-request", 15_000, params.cfg)});
      fetch("auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData, accountId, launchTicket, portal: portal || undefined }),
        credentials: "same-origin",
        signal: authController.signal
      }).then(async (response) => {
        if (!response.ok) {
          throw new Error("auth failed");
        }
        return await response.json();
      }).then((payload) => {
        if (portal) {
          const target = new URL(payload.portalUrl);
          if (target.protocol !== "https:" || target.origin === location.origin || target.username || target.password) {
            throw new Error("Portal unavailable");
          }
          const frame = document.createElement("iframe");
          frame.title = "Portal";
          frame.referrerPolicy = "no-referrer";
          frame.setAttribute("sandbox", "allow-forms allow-same-origin allow-scripts");
          frame.src = target.href;
          document.querySelector("main").replaceWith(frame);
          const direct = document.getElementById("direct");
          direct.querySelector("button").addEventListener("click", () => {
            // Release the pending frame's cache entry before navigating to the same URL.
            frame.remove();
            location.replace(target.href);
          });
          direct.hidden = false;
          setTimeout(() => {
            document.querySelector("summary").textContent = "If the Portal is blank, tap here for help";
          }, ${PORTAL_HELP_DELAY_MS});
          return;
        }
        const next = new URL(payload.controlUiUrl);
        next.hash = "gatewayUrl=" + encodeURIComponent(payload.gatewayUrl) +
          "&bootstrapToken=" + encodeURIComponent(payload.bootstrapToken);
        location.replace(next.toString());
      }).catch(showExpired).then(function () {
        clearTimeout(authTimeout);
      });
    }
  </script>
</body>
</html>`;
}
