import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { escapeHtml } from "../shared/html-escape.js";
import { isOpenClawIdEnabled } from "../shared/openclaw-id-policy.js";
import { escapeRegExp } from "../shared/regexp.js";
import {
  buildControlUiRootAssetPath,
  CONTROL_UI_BASE_PATH_ATTRIBUTE,
  CONTROL_UI_ID_LABS_ATTRIBUTE,
  CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  CONTROL_UI_BUILD_ID_ATTRIBUTE,
  CONTROL_UI_ENVIRONMENT_ATTRIBUTE,
  CONTROL_UI_ROOT_PUBLIC_ASSETS,
  CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE,
  controlUiPublicAssetVersion,
  isControlUiVersionedPublicAsset,
  type ControlUiBootstrapConfig,
} from "./control-ui-contract.js";
import { buildControlUiCspHeader, computeInlineScriptHashes } from "./control-ui-csp.js";
import {
  controlUiPreloadLinks,
  selectControlUiRoutePreloads,
} from "./control-ui-route-preloads.js";
import { normalizeControlUiBasePath } from "./control-ui-shared.js";
import { sendControlUiHtmlBody } from "./control-ui-static.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
} from "./ingress-attribution.js";

function rewriteControlUiIndexHtmlAssetHrefs(
  html: string,
  basePath: string,
  buildId?: string,
): string {
  const normalized = normalizeControlUiBasePath(basePath);
  const replacements = new Map<string, string>([
    ['src="./assets/', `src="${normalized}/assets/`],
    ['href="./assets/', `href="${normalized}/assets/`],
  ]);
  for (const asset of CONTROL_UI_ROOT_PUBLIC_ASSETS) {
    const version =
      buildId && isControlUiVersionedPublicAsset(asset)
        ? `?v=${encodeURIComponent(controlUiPublicAssetVersion(buildId))}`
        : "";
    const assetHref = `href="${buildControlUiRootAssetPath(normalized, asset)}${version}"`;
    replacements.set(`href="./${asset}"`, assetHref);
    replacements.set(`href="/${asset}"`, assetHref);
    replacements.set(`href="${buildControlUiRootAssetPath(normalized, asset)}"`, assetHref);
  }
  const pattern = new RegExp(
    [
      '<script\\b[^>]*\\btype="importmap"[^>]*>[\\s\\S]*?</script>',
      ...Array.from(replacements.keys(), escapeRegExp),
    ].join("|"),
    "g",
  );
  return html.replace(pattern, (match) =>
    match.startsWith("<script")
      ? match.replaceAll('"./assets/', JSON.stringify(`${normalized}/assets/`).slice(0, -1))
      : (replacements.get(match) ?? match),
  );
}

export async function serveControlUiIndexHtml(
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  uiPath: string,
  basePath?: string,
  allowWasm?: boolean,
  config?: OpenClawConfig,
  buildId?: string,
  sessionEntryPath?: string,
  isSessionEntryCurrent?: () => boolean,
  proxySessionEntry = false,
  bootstrapConfig?: ControlUiBootstrapConfig,
) {
  const ingress = getRemoteControlUiIngressContext(req);
  const environment = config?.gateway?.controlUi?.environment;
  const normalizedBasePath = normalizeControlUiBasePath(basePath);
  const preloadRoute =
    uiPath === "/chat" || uiPath.startsWith("/chat/")
      ? "chat"
      : uiPath === "/new" || uiPath === "/new/"
        ? "new"
        : null;
  const withBasePath = rewriteControlUiIndexHtmlAssetHrefs(
    selectControlUiRoutePreloads(body, preloadRoute),
    normalizedBasePath,
    buildId,
  );
  const basePathAttribute = ` ${CONTROL_UI_BASE_PATH_ATTRIBUTE}="${escapeHtml(normalizedBasePath)}"`;
  const bootstrapAttribute = bootstrapConfig
    ? ` ${CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE}="${escapeHtml(JSON.stringify(bootstrapConfig))}"`
    : "";
  const idAttribute = isOpenClawIdEnabled(config?.gateway?.openclawId)
    ? ` ${CONTROL_UI_ID_LABS_ATTRIBUTE}="true"`
    : "";
  const environmentAttributes = environment
    ? ` ${CONTROL_UI_ENVIRONMENT_ATTRIBUTE}="${escapeHtml(JSON.stringify(environment))}"`
    : "";
  const buildAttribute = buildId
    ? ` ${CONTROL_UI_BUILD_ID_ATTRIBUTE}="${escapeHtml(buildId)}"`
    : "";
  const prepared = withBasePath.replace(/<html\b[^>]*>/i, (tag) =>
    tag
      .replace(new RegExp(`\\s${CONTROL_UI_BUILD_ID_ATTRIBUTE}="[^"]*"`, "g"), "")
      .replace(
        /<html\b/i,
        () =>
          `<html${basePathAttribute}${ingress ? ' data-openclaw-remote-ingress="true"' : ""}${proxySessionEntry ? ' data-openclaw-proxy-session-entry="true"' : ""} ${CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE}="${allowWasm === true}"${environmentAttributes}${buildAttribute}${bootstrapAttribute}${idAttribute}`,
      ),
  );
  const document = sessionEntryPath
    ? prepared.replace(
        /<head\b[^>]*>/i,
        (tag) =>
          `${tag}<script>history.replaceState(null,"",${JSON.stringify(sessionEntryPath).replaceAll("<", "\\u003c")}+location.hash);</script>`,
      )
    : prepared;
  const hashes = computeInlineScriptHashes(document);
  if (ingress) {
    assertRemoteControlUiIngressCurrent(ingress);
  }
  res.setHeader(
    "Content-Security-Policy",
    buildControlUiCspHeader({
      inlineScriptHashes: hashes,
      allowWasm,
      portalHost: req.headers.host,
      frameAncestors: ingress?.frameAncestors,
    }),
  );
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader(
    "Cache-Control",
    bootstrapConfig ? "private, no-store" : sessionEntryPath ? "no-store" : "no-cache",
  );
  const links = controlUiPreloadLinks(withBasePath);
  if (links.length && (!isSessionEntryCurrent || isSessionEntryCurrent())) {
    res.setHeader("Link", links);
  }
  await sendControlUiHtmlBody(req, res, document, isSessionEntryCurrent);
}
