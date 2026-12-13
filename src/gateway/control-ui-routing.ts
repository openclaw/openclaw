import { pluginCatalogIdFromRouteSuffix } from "../../packages/plugin-package-contract/src/catalog-route.js";
import { resolvePluginDiscoveryIdentity } from "../plugins/catalog-discovery.js";
import { acceptsControlUiHtmlResponse, isReadHttpMethod } from "./control-ui-http-utils.js";
import {
  classifyGatewayProbePath,
  classifyMcpAppStandalonePath,
  classifyNodeWorkspaceTransferPath,
  classifyWorkerGatewayPath,
} from "./gateway-http-route-contracts.js";

type ControlUiRequestClassification =
  | { kind: "not-control-ui" }
  | { kind: "not-found" }
  | { kind: "redirect"; location: string }
  | { kind: "serve"; spaFallback: boolean };

const CONTROL_UI_PLUGIN_MANAGER_PATH = "/settings/plugins";

export function isControlUiPluginManagerRequest(params: {
  basePath: string;
  pathname: string;
  method: string | undefined;
}): boolean {
  if (!isReadHttpMethod(params.method)) {
    return false;
  }
  const path = `${params.basePath}${CONTROL_UI_PLUGIN_MANAGER_PATH}`;
  return params.pathname === path || params.pathname === `${path}/`;
}

export function isControlUiApprovalDocumentPath(params: {
  basePath: string;
  pathname: string;
}): boolean {
  const root = `${params.basePath}/approve`;
  if (params.pathname === root || params.pathname === `${root}/`) {
    return true;
  }
  const prefix = `${root}/`;
  if (!params.pathname.startsWith(prefix)) {
    return false;
  }
  const encodedId = params.pathname.slice(prefix.length);
  return encodedId.length > 0 && !encodedId.includes("/");
}

export function isControlUiHttpRequest(
  req: { url?: string; method?: string; headers: { accept?: string } },
  basePath: string,
): boolean {
  const url = req.url ? new URL(req.url, "http://localhost") : undefined;
  return (
    url !== undefined &&
    classifyControlUiRequest({
      basePath,
      pathname: url.pathname,
      search: url.search,
      method: req.method,
      accept: req.headers.accept,
    }).kind !== "not-control-ui"
  );
}

export function classifyControlUiRequest(params: {
  basePath: string;
  pathname: string;
  search: string;
  method: string | undefined;
  accept?: string;
}): ControlUiRequestClassification {
  const { basePath, pathname, search, method } = params;
  const spaFallback =
    isControlUiPluginManagerRequest(params) || acceptsControlUiHtmlResponse(params.accept);
  if (!basePath) {
    if (pathname === "/ui" || pathname.startsWith("/ui/")) {
      return { kind: "not-found" };
    }
    if (
      classifyGatewayProbePath(pathname) !== "outside" ||
      classifyMcpAppStandalonePath(pathname) !== "outside" ||
      classifyWorkerGatewayPath(pathname) !== "outside" ||
      classifyNodeWorkspaceTransferPath(pathname) !== "outside"
    ) {
      return { kind: "not-control-ui" };
    }
    if (pathname === "/plugins" || pathname.startsWith("/plugins/")) {
      const marketplaceDocument =
        pathname === "/plugins" ||
        pathname === "/plugins/" ||
        resolvePluginDiscoveryIdentity(
          pluginCatalogIdFromRouteSuffix(pathname.slice("/plugins/".length)) ?? "",
        ) !== undefined;
      if (!marketplaceDocument || !isReadHttpMethod(method) || !spaFallback) {
        return { kind: "not-control-ui" };
      }
    }
    if (
      ["/api", "/j", "/v1", "/oauth"].some(
        (root) => pathname === root || pathname.startsWith(`${root}/`),
      )
    ) {
      return { kind: "not-control-ui" };
    }
  } else if (!pathname.startsWith(`${basePath}/`) && pathname !== basePath) {
    return { kind: "not-control-ui" };
  }
  if (!isReadHttpMethod(method)) {
    return { kind: "not-control-ui" };
  }
  if (basePath && pathname === basePath) {
    return { kind: "redirect", location: `${basePath}/${search}` };
  }
  return { kind: "serve", spaFallback };
}
