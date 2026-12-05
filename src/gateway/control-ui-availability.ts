import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  controlUiStatusSidebarBrand,
  controlUiStatusSidebarContent,
  controlUiStatusSidebarStyles,
} from "../shared/control-ui-status-sidebar.js";
import { escapeHtml } from "../shared/html-escape.js";
import { openClawMascotStyles, renderOpenClawMascot } from "../shared/openclaw-mascot.js";
import { openClawWordmarkTextSvg } from "../shared/openclaw-wordmark.js";
import {
  applyControlUiSecurityHeaders,
  buildControlUiCspHeader,
  computeInlineScriptHashes,
} from "./control-ui-csp.js";
import { isReadHttpMethod } from "./control-ui-http-utils.js";
import { classifyControlUiRequest } from "./control-ui-routing.js";
import { controlUiSessionEntryPath } from "./control-ui-session-entry-path.js";
import { normalizeControlUiBasePath } from "./control-ui-shared.js";
import { isControlUiStaticAssetExtension } from "./control-ui-static.js";
import {
  getRemoteControlUiIngressContext,
  prepareGatewayIngressAttribution,
} from "./ingress-attribution.js";
import type { GatewayHttpServerOptions } from "./server-http.types.js";
import type { StartupResult } from "./server/readiness.js";

// This document must not depend on application assets or the request runtime it explains.
const recoveryScript = `(() => {
  let timer;
  let controller;
  let attempts = 0;
  let stopped = false;
  async function check() {
    if (controller || stopped) return;
    clearTimeout(timer);
    controller = new AbortController();
    const timeout = setTimeout(() => controller?.abort(), 6000);
    try {
      const response = await fetch(location.href, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "text/html" },
        signal: controller.signal,
      });
      await response.body?.cancel();
      // Hand access/route errors back to normal document navigation (including native HTTP auth).
      const terminal = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status);
      if (terminal || (response.status === 200 && response.headers.get("content-type")?.includes("text/html"))) {
        stopped = true;
        // Replacing an identical URL with a fragment is only a same-document navigation.
        location.reload();
        return;
      }
    } catch {
      // A failed request does not establish an update, restart, or worker failure.
    } finally {
      clearTimeout(timeout);
      controller = undefined;
      if (!stopped) {
        timer = setTimeout(check, Math.min(15000, 1000 * 2 ** Math.min(attempts++, 4)));
      }
    }
  }
  // Preserve the existing bootstrap window-drag bridge while the native embed has no app bundle.
  document.body.addEventListener("mousedown", (event) => {
    const target = event.target;
    const empty = target === document.body || (target instanceof Element && target.hasAttribute("data-window-drag"));
    if (event.button !== 0 || event.defaultPrevented || !empty) return;
    const drag = window.webkit?.messageHandlers?.openclawWindowDrag;
    if (!drag) return;
    try { drag.postMessage({ type: "window-drag" }); event.preventDefault(); } catch {}
  });
  addEventListener("pageshow", () => { if (stopped) { stopped = false; void check(); } });
  addEventListener("online", check);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void check(); });
  addEventListener("pagehide", () => { stopped = true; clearTimeout(timer); controller?.abort(); });
  timer = setTimeout(check, 1000);
})();`;

const SHELL_SIDEBAR = `<svg width="0" height="0" aria-hidden="true" focusable="false" style="position:absolute"><defs>${controlUiStatusSidebarBrand}</defs></svg><aside class="sidebar status-sidebar" aria-hidden="true">${controlUiStatusSidebarContent}</aside>`;

// The page only ever waits, so the mascot's own motion is its busy indicator.
const MASCOT = renderOpenClawMascot("openclaw-mascot-shell");
const MASCOT_STYLES = openClawMascotStyles({
  busy: ".mascot",
  error: ".mascot[data-pose=error]",
  phone:
    "@media(max-width:768px),(max-width:932px) and (max-height:500px) and (orientation:landscape)",
});

function renderControlUiUnavailableDocument(title: string): string {
  // Control UI default theme tokens and geometry (ui/src/styles); the fonts are app assets, so system faces stand in.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark"><title>OpenClaw — Temporarily unavailable</title>
<style>
:root{color-scheme:light;--bg:#f8f8f8;--text:#353535;--text-strong:#202020;--muted:#5e5e5e;--accent:#bd4531;--mascot-ground:radial-gradient(closest-side,rgb(32 32 32/.16),rgb(32 32 32/.06) 60%,transparent);font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:14px;line-height:1.55;letter-spacing:-.01em;color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#0e1015;--text:#bcbcc0;--text-strong:#f4f4f5;--muted:#8e8e97;--accent:#ff5c5c;--mascot-ground:radial-gradient(closest-side,rgb(0 0 0/.42),rgb(0 0 0/.16) 60%,transparent)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg)}
.shell{display:flex;min-height:100svh}
.sidebar{flex:0 0 310px;position:sticky;top:0;height:100svh}
${controlUiStatusSidebarStyles}
.content{position:relative;display:flex;flex-direction:column;flex:1;min-width:0}
.topbar{display:none}
.wordmark{display:block;width:105px;height:32px;color:var(--text-strong)}
main{position:relative;flex:1;min-height:100svh}
/* Every status page shares one anatomy: the mascot stands above a centred title, which holds a fixed height a little above centre. */
.body{position:absolute;top:38%;left:50%;width:min(460px,calc(100% - 48px));transform:translateX(-50%);text-align:center}
h1{position:relative;margin:0;color:var(--text-strong);font-size:22px;font-weight:600;line-height:28px;letter-spacing:-.01em;text-wrap:balance}
p{margin:6px 0 0;color:var(--muted);font-size:14px;line-height:21px;text-wrap:pretty}
@media(max-width:900px),(max-width:932px) and (max-height:500px) and (orientation:landscape){.sidebar{display:none}.content{padding:0 4px}.topbar{display:flex;align-items:flex-start;justify-content:center;padding:14.5px 12px 0}main{min-height:calc(100svh - 64px)}}
@media(max-width:768px),(max-width:932px) and (max-height:500px) and (orientation:landscape){.body{top:36%;left:24px;right:24px;width:auto;transform:none}h1{font-size:20px;line-height:26px}}
${MASCOT_STYLES}
</style></head><body>
<div class="shell" data-window-drag>${SHELL_SIDEBAR}
<div class="content" data-window-drag><header class="topbar" data-window-drag>${openClawWordmarkTextSvg}</header>
<main id="openclaw-maintenance" data-window-drag><div class="body" data-window-drag>
<h1>${MASCOT}${escapeHtml(title)}</h1>
<p role="status" aria-live="polite">Hang on while the Gateway gets ready.</p>
</div></main></div></div><script>${recoveryScript}</script></body></html>`;
}

function serveControlUiUnavailableDocument(
  req: IncomingMessage,
  res: ServerResponse,
  startup: Exclude<StartupResult, { status: "started" }>,
  url: URL,
  basePath: string,
): boolean {
  if (!isReadHttpMethod(req.method)) {
    return false;
  }
  const sessionEntry = url.pathname === controlUiSessionEntryPath(basePath);
  const route = classifyControlUiRequest({
    basePath,
    pathname: url.pathname,
    search: url.search,
    method: req.method,
    accept: req.headers.accept,
  });
  const relative = url.pathname.slice(basePath.length);
  if (
    !sessionEntry &&
    (!(route.kind === "redirect" || (route.kind === "serve" && route.spaFallback)) ||
      !req.headers.accept?.includes("text/html") ||
      relative.startsWith("/__openclaw__/") ||
      isControlUiStaticAssetExtension(path.extname(relative).toLowerCase()))
  ) {
    return false;
  }
  if (!canServeControlUiDuringStartup(req)) {
    return false;
  }
  const html = renderControlUiUnavailableDocument(
    startup.status === "starting" ? "OpenClaw is starting" : "OpenClaw is temporarily unavailable",
  );
  const ingress = getRemoteControlUiIngressContext(req);
  applyControlUiSecurityHeaders(res, ingress);
  res.statusCode = 503;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Retry-After", "1");
  res.setHeader("Content-Length", Buffer.byteLength(html));
  res.setHeader(
    "Content-Security-Policy",
    buildControlUiCspHeader({
      inlineScriptHashes: computeInlineScriptHashes(html),
      frameAncestors: ingress?.frameAncestors,
    }),
  );
  res.end(req.method === "HEAD" ? undefined : html);
  return true;
}

/** Static startup responses retain the normal proxy-attribution rejection owner. */
function canServeControlUiDuringStartup(req: IncomingMessage): boolean {
  const gateway = getRuntimeConfigSnapshot()?.gateway;
  return (
    prepareGatewayIngressAttribution({
      req,
      trustedProxies: gateway?.trustedProxies ?? [],
      allowRealIpFallback: gateway?.allowRealIpFallback === true,
    }).kind !== "unattributable-proxy"
  );
}

/** Prefer the real app; the standalone document is only an assets-unavailable fallback. */
export async function serveControlUiStartupRequest(
  req: IncomingMessage,
  res: ServerResponse,
  startup: Exclude<StartupResult, { status: "started" }>,
  url: URL,
  options: Pick<
    GatewayHttpServerOptions,
    "controlUiBasePath" | "controlUiEnabled" | "controlUiRoot" | "isRequestRuntimeReady"
  >,
): Promise<boolean> {
  if (startup.status !== "draining" && options.isRequestRuntimeReady?.() === true) {
    return false;
  }
  if (
    !(options.controlUiEnabled ?? getRuntimeConfigSnapshot()?.gateway?.controlUi?.enabled ?? true)
  ) {
    return false;
  }
  const basePath = normalizeControlUiBasePath(options.controlUiBasePath);
  const root = options.controlUiRoot;
  const route = classifyControlUiRequest({
    basePath,
    pathname: url.pathname,
    search: url.search,
    method: req.method,
    accept: req.headers.accept,
  });
  if (
    canServeControlUiDuringStartup(req) &&
    (route.kind === "redirect" || route.kind === "serve") &&
    !url.pathname.slice(basePath.length).startsWith("/__openclaw__/") &&
    (root?.kind === "bundled" || root?.kind === "resolved")
  ) {
    const { handleControlUiHttpRequest } = await import("./control-ui.js");
    if (
      await handleControlUiHttpRequest(req, res, {
        basePath,
        config: getRuntimeConfigSnapshot() ?? undefined,
        root,
        onUnavailableDocument: () =>
          serveControlUiUnavailableDocument(req, res, startup, url, basePath),
      })
    ) {
      return true;
    }
  }
  return serveControlUiUnavailableDocument(req, res, startup, url, basePath);
}
