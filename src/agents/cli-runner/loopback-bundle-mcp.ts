import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  prepareLoopbackBundleMcpShared,
  type LoopbackBundleMcpResult,
} from "../loopback-bundle-mcp-shared.js";
import { cliBackendLog } from "./log.js";
import type { resolveCliNativeMcpPolicy } from "./prepare-mcp.js";
import type { RunCliAgentParams } from "./types.js";

type CliCapabilityProfile = Awaited<ReturnType<typeof resolveCliNativeMcpPolicy>>;

/** Run-owned configured MCP tools served through the OpenClaw loopback bridge. */
export type CliLoopbackBundleMcp = LoopbackBundleMcpResult;

/**
 * Local Claude and exclusive CLI runs use one Gateway-owned configured MCP
 * catalog. Materialize its tools for the bridge, which enforces each turn's
 * policy on call independently of the CLI's native tool selection.
 */
export async function prepareCliLoopbackBundleMcp(params: {
  run: RunCliAgentParams;
  storeAdmission?: object;
  config: OpenClawConfig;
  workspaceDir: string;
  agentId: string;
  agentDir: string;
  resolveCapabilityProfile: () => Promise<CliCapabilityProfile>;
  runtimeToolsAllow?: string[];
}): Promise<CliLoopbackBundleMcp | undefined> {
  const { run } = params;
  let cachedProfile: CliCapabilityProfile | undefined;
  const resolveProfile = async () => {
    cachedProfile ??= await params.resolveCapabilityProfile();
    return cachedProfile;
  };
  const profile = await resolveProfile();
  return await prepareLoopbackBundleMcpShared({
    config: params.config,
    workspaceDir: params.workspaceDir,
    agentId: params.agentId,
    agentDir: params.agentDir,
    sessionId: run.sessionId,
    sessionKey: run.sessionKey,
    senderId: run.senderId ?? undefined,
    agentAccountId: run.agentAccountId,
    messageChannel: run.messageChannel ?? run.messageProvider,
    storeAdmission: params.storeAdmission,
    toolOverrides: run.toolOverrides,
    disableTools: run.disableTools,
    toolsAllow: params.runtimeToolsAllow ?? run.cliToolAvailability?.openClaw,
    explicitToolDenylist: profile.policy.explicitToolDenylist,
    resolveCapabilityProfile: resolveProfile,
    logInfo: (message) => cliBackendLog.info(message),
    logWarn: (message) => cliBackendLog.warn(message),
  });
}
