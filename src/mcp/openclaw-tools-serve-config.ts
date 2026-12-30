import { normalizeCsvOrLooseStringList } from "@openclaw/normalization-core/string-normalization";
import type { SystemAgentToolOptions } from "../agents/tools/system-agent-tool.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolvePackageRuntimeProcessEntrypointUrl } from "../infra/runtime-process-package-url.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import type { BundleMcpConfig } from "../plugins/bundle-mcp.types.js";

export const OPENCLAW_TOOLS_MCP_TOOLS_ENV = "OPENCLAW_TOOLS_MCP_TOOLS";
export const OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE_ENV =
  "OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE";
export const OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_APPROVAL_ARMED_ENV =
  "OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_APPROVAL_ARMED";
export const OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_PROPOSAL_ENV =
  "OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_PROPOSAL";
const APPROVAL_ARMED_OPERATOR_ONLY_VALUE = "operator-only";

const OPENCLAW_TOOLS_MCP_TOOL_IDS = ["cron", "openclaw"] as const;
export type OpenClawToolsMcpToolId = (typeof OPENCLAW_TOOLS_MCP_TOOL_IDS)[number];

function isOpenClawToolsMcpToolId(value: string): value is OpenClawToolsMcpToolId {
  return (OPENCLAW_TOOLS_MCP_TOOL_IDS as readonly string[]).includes(value);
}

export function resolveOpenClawToolsMcpToolSelection(
  env: NodeJS.ProcessEnv = process.env,
): OpenClawToolsMcpToolId[] {
  const raw = env[OPENCLAW_TOOLS_MCP_TOOLS_ENV]?.trim();
  if (!raw) {
    return ["cron"];
  }
  const entries = normalizeCsvOrLooseStringList(raw);
  const selection = entries.filter(isOpenClawToolsMcpToolId);
  if (selection.length === 0 || selection.length !== entries.length) {
    throw new Error(
      `${OPENCLAW_TOOLS_MCP_TOOLS_ENV} must be a comma list of: ${OPENCLAW_TOOLS_MCP_TOOL_IDS.join(", ")}`,
    );
  }
  return selection;
}

export function resolveOpenClawToolsMcpSystemAgentSurface(
  env: NodeJS.ProcessEnv = process.env,
): SystemAgentToolOptions["surface"] {
  const raw = env[OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE_ENV]?.trim();
  if (!raw || raw === "cli") {
    return "cli";
  }
  if (raw === "gateway") {
    return "gateway";
  }
  throw new Error(`${OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE_ENV} must be "cli" or "gateway"`);
}

export function resolveOpenClawToolsMcpSystemAgentApproval(env: NodeJS.ProcessEnv = process.env): {
  approvalArmed: boolean;
  proposalRef: { current?: string };
  operatorApprovalOnly?: boolean;
} {
  const pendingProposal = env[OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_PROPOSAL_ENV]?.trim();
  const armedValue = env[OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_APPROVAL_ARMED_ENV]?.trim();
  return {
    approvalArmed: armedValue === "1",
    proposalRef: pendingProposal ? { current: pendingProposal } : {},
    ...(armedValue === APPROVAL_ARMED_OPERATOR_ONLY_VALUE ? { operatorApprovalOnly: true } : {}),
  };
}

function resolveOpenClawToolsServeCommand(): { command: string; args: string[] } {
  const packageRoot = resolveOpenClawPackageRootSync({
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    throw new Error("openclaw-tools MCP: could not resolve the OpenClaw package root");
  }
  return {
    command: process.execPath,
    args: resolveRuntimeWorkerArgv(
      resolvePackageRuntimeProcessEntrypointUrl("openclawToolsServe", packageRoot),
    ),
  };
}

export function buildSystemAgentToolsMcpServerConfig(
  options: SystemAgentToolOptions,
): BundleMcpConfig {
  const entry = resolveOpenClawToolsServeCommand();
  const pendingProposal = options.proposalRef?.current;
  return {
    mcpServers: {
      openclaw: {
        command: entry.command,
        args: options.agentId
          ? [...entry.args, "--openclaw-agent-id", options.agentId]
          : entry.args,
        env: {
          [OPENCLAW_TOOLS_MCP_TOOLS_ENV]: "openclaw" satisfies OpenClawToolsMcpToolId,
          [OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE_ENV]: options.surface,
          ...(options.operatorApprovalOnly === true
            ? {
                [OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_APPROVAL_ARMED_ENV]:
                  APPROVAL_ARMED_OPERATOR_ONLY_VALUE,
              }
            : options.approvalArmed === true
              ? { [OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_APPROVAL_ARMED_ENV]: "1" }
              : {}),
          ...(pendingProposal
            ? { [OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_PROPOSAL_ENV]: pendingProposal }
            : {}),
        },
      },
    },
  };
}
