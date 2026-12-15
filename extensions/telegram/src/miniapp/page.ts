import { escapeHtml } from "openclaw/plugin-sdk/text-utility-runtime";

export const TELEGRAM_MINIAPP_EXPIRED_MESSAGE =
  "This link expired. Run /controlui again in your bot chat.";

const TELEGRAM_MINIAPP_AUTH_TIMEOUT_MS = 15_000;

export function renderTelegramMiniAppPage(params: {
  accountId: string;
  scriptNonce: string;
  portal?: boolean;
}): string {
  const portal = params.portal === true;
  const title = portal ? "Portal" : "OpenClaw";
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
    iframe { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; }
    main { width: min(28rem, calc(100vw - 2rem)); }
    h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
    p { margin: 0; line-height: 1.5; }
  </style>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
</head>
<body>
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
      }, ${TELEGRAM_MINIAPP_AUTH_TIMEOUT_MS});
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
      }).then(async (payload) => {
        if (portal) {
          const target = new URL(payload.portalUrl);
          if (target.protocol !== "https:" || target.origin === location.origin) {
            throw new Error("Portal unavailable");
          }
          await fetch(target.origin, {
            method: "HEAD",
            mode: "no-cors",
            credentials: "omit",
            signal: authController.signal
          });
          const frame = document.createElement("iframe");
          frame.title = "Portal";
          frame.referrerPolicy = "no-referrer";
          frame.setAttribute("sandbox", "allow-forms allow-same-origin allow-scripts");
          frame.src = target.href;
          document.body.replaceChildren(frame);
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
