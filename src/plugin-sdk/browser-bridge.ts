import type { Server } from "node:http";
import type { ResolvedBrowserConfig } from "./browser-types.js";
import { loadActivatedBundledPluginPublicSurfaceModule } from "./facade-runtime.js";

export type BrowserBridge = {
  server: Server;
  port: number;
  baseUrl: string;
  state: {
    resolved: ResolvedBrowserConfig;
  };
};

type BrowserBridgeFacadeModule = {
  startBrowserBridgeServer(params: {
    resolved: ResolvedBrowserConfig;
    host?: string;
    port?: number;
    authToken?: string;
    authPassword?: string;
    onEnsureAttachTarget?: (profile: unknown) => Promise<void>;
    takeDownload?: (browserPath: string) => Promise<Uint8Array | undefined>;
    resolveSandboxNoVncToken?: (token: string) => { noVncPort: number; password?: string } | null;
  }): Promise<BrowserBridge>;
  stopBrowserBridgeServer(server: Server): Promise<void>;
};

function loadFacadeModule(): Promise<BrowserBridgeFacadeModule> {
  return loadActivatedBundledPluginPublicSurfaceModule<BrowserBridgeFacadeModule>({
    dirName: "browser",
    artifactBasename: "bridge-api.js",
  });
}

export async function startBrowserBridgeServer(
  params: Parameters<BrowserBridgeFacadeModule["startBrowserBridgeServer"]>[0],
): Promise<BrowserBridge> {
  return await (await loadFacadeModule()).startBrowserBridgeServer(params);
}

export async function stopBrowserBridgeServer(server: Server): Promise<void> {
  await (await loadFacadeModule()).stopBrowserBridgeServer(server);
}
