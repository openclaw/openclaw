import {
  mintMcpLoopbackClientGrant,
  revokeMintedMcpLoopbackClientGrant,
} from "../../gateway/mcp-grant-store.js";
import type { MemoryAudience } from "../../plugins/memory-provider-types.js";
import { resolveCliMcpMemoryAudience } from "./mcp-memory-audience.js";
import type { RunCliAgentParams } from "./types.js";

type CliMcpClientGrantParams = Omit<
  Parameters<typeof mintMcpLoopbackClientGrant>[0],
  "memoryAudience" | "pluginScribeCorrections"
> & {
  turnAudience?: { memoryAudience?: MemoryAudience };
};

export async function mintCliMcpClientGrant(
  run: Parameters<typeof resolveCliMcpMemoryAudience>[0] & Pick<RunCliAgentParams, "toolBindings">,
  agentId: string,
  { turnAudience, ...params }: CliMcpClientGrantParams,
): Promise<{ grant: ReturnType<typeof mintMcpLoopbackClientGrant>; cleanup: () => Promise<void> }> {
  const { memoryAudience, release } = turnAudience
    ? { memoryAudience: turnAudience.memoryAudience, release: () => {} }
    : await resolveCliMcpMemoryAudience(run, {
        agentId,
        sessionKey: params.context.sessionKey,
      });
  let grant: ReturnType<typeof mintMcpLoopbackClientGrant>;
  try {
    grant = mintMcpLoopbackClientGrant({
      ...params,
      pluginScribeCorrections: run.toolBindings?.knowledge_plugin_corrections,
      ...(memoryAudience ? { memoryAudience } : {}),
    });
  } catch (error) {
    release();
    throw error;
  }
  let revoked = false;
  return {
    grant,
    cleanup: async () => {
      if (revoked) {
        return;
      }
      revoked = true;
      revokeMintedMcpLoopbackClientGrant(grant);
      release();
    },
  };
}
