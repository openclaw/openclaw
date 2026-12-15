import { randomBytes } from "node:crypto";
import { chmod, copyFile } from "node:fs/promises";
import path from "node:path";
import type { AnyAgentTool } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { writeExternalFileWithinRoot } from "openclaw/plugin-sdk/security-runtime";
import { createBrowserTool } from "./browser-tool.js";
import { startBrowserBridgeServer, stopBrowserBridgeServer } from "./browser/bridge-server.js";
import { resolveBrowserConfig } from "./browser/config.js";
import { closePlaywrightBrowserConnection } from "./browser/pw-session.js";

const ATTACHED_PROFILE_NAME = "worker";

export type AttachedBrowserToolRuntime = {
  tool: AnyAgentTool;
  dispose: () => Promise<void>;
};

export type CreateAttachedBrowserToolRuntimeParams = {
  cdpUrl: string;
  ensureAttachTarget: () => Promise<void>;
  agentSessionKey?: string;
  agentDir?: string;
  workspaceDir: string;
};

function normalizeAttachedCdpUrl(raw: string): string {
  const parsed = URL.parse(raw);
  if (
    !parsed ||
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port === "" ||
    Number(parsed.port) < 1 ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("Attached Browser CDP URL must be a loopback HTTP URL with an explicit port.");
  }
  return parsed.toString().replace(/\/$/u, "");
}

export async function createAttachedBrowserToolRuntime(
  params: CreateAttachedBrowserToolRuntimeParams,
): Promise<AttachedBrowserToolRuntime> {
  const cdpUrl = normalizeAttachedCdpUrl(params.cdpUrl);
  const config: OpenClawConfig = {
    browser: {
      enabled: true,
      attachOnly: true,
      cdpUrl,
      defaultProfile: ATTACHED_PROFILE_NAME,
      profiles: {
        [ATTACHED_PROFILE_NAME]: {
          driver: "openclaw",
          attachOnly: true,
          cdpUrl,
        },
      },
    },
  };
  const resolved = resolveBrowserConfig(config.browser, config);

  resolved.profiles = {
    [ATTACHED_PROFILE_NAME]: {
      driver: "openclaw",
      attachOnly: true,
      cdpUrl,
    },
  };
  resolved.extensionRelayPorts = {};
  resolved.extensionRelayInternalTokens = {};

  const bridge = await startBrowserBridgeServer({
    resolved,
    host: "127.0.0.1",
    port: 0,
    authToken: randomBytes(32).toString("base64url"),
    onEnsureAttachTarget: async () => await params.ensureAttachTarget(),
  });
  const dispose = async () => {
    try {
      await stopBrowserBridgeServer(bridge.server);
    } finally {
      await closePlaywrightBrowserConnection({ cdpUrl });
    }
  };
  try {
    const tool = createBrowserTool(
      {
        sandboxBridgeUrl: bridge.baseUrl,
        allowHostControl: false,
        ...(params.agentSessionKey !== undefined
          ? { agentSessionKey: params.agentSessionKey }
          : {}),
        ...(params.agentDir !== undefined ? { agentDir: params.agentDir } : {}),
        workspaceDir: params.workspaceDir,
        screenshotResultMode: "path",
        persistScreenshot: async ({ sourcePath }) => {
          const { workspaceDir } = params;
          const fileName = `screenshot-${randomBytes(8).toString("hex")}${path.extname(sourcePath)}`;
          const result = await writeExternalFileWithinRoot({
            rootDir: workspaceDir,
            path: path.join(".artifacts", "cloud-worker-browser", fileName),
            fallbackFileName: fileName,
            write: async (stagedPath) => {
              await copyFile(sourcePath, stagedPath);
              await chmod(stagedPath, 0o600);
            },
          });
          return result.path;
        },
      },
      () => config,
    );
    return {
      tool,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
