import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveChannelConfigWrites } from "openclaw/plugin-sdk/channel-config-writes";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { normalizeAccountId, resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import type { OpenClawConfig, PluginRuntime } from "../runtime-api.js";
import { resolveFeishuAccount } from "./accounts.js";
import type { DynamicAgentCreationConfig } from "./types.js";

type DynamicAgentMutationResult = {
  created: boolean;
};

class DynamicAgentMutationSkipped extends Error {
  constructor(readonly cfg: OpenClawConfig) {
    super("dynamic agent mutation skipped");
  }
}

function hasDefaultDirectRoute(
  cfg: OpenClawConfig,
  accountId: string,
  senderOpenId: string,
): boolean {
  return (
    resolveAgentRoute({
      cfg,
      channel: "feishu",
      accountId,
      peer: { kind: "direct", id: senderOpenId },
    }).matchedBy === "default"
  );
}

function resolveDynamicAgentConfig(
  cfg: OpenClawConfig,
  accountId: string,
): DynamicAgentCreationConfig | undefined {
  return resolveFeishuAccount({ cfg, accountId }).config.dynamicAgentCreation;
}

function isAtDynamicAgentLimit(
  cfg: OpenClawConfig,
  dynamicCfg: DynamicAgentCreationConfig,
): boolean {
  if (dynamicCfg.maxAgents === undefined) {
    return false;
  }
  const feishuAgentCount = Object.keys(cfg.agents?.entries ?? {}).filter((id) =>
    id.startsWith("feishu-"),
  ).length;
  return feishuAgentCount >= dynamicCfg.maxAgents;
}

function resolveDynamicAgentId(accountId: string, senderOpenId: string): string {
  if (accountId === "default") {
    return `feishu-${senderOpenId}`;
  }
  const identityDigest = sha256Hex(`${accountId}\0${senderOpenId}`).slice(0, 32);
  return `feishu-${accountId.slice(0, 12)}-${identityDigest}`;
}

export async function maybeCreateDynamicAgent(params: {
  cfg: OpenClawConfig;
  runtime: PluginRuntime;
  accountId: string;
  senderOpenId: string;
  canCreateForConfig: (cfg: OpenClawConfig) => Promise<boolean>;
  log: (msg: string) => void;
}) {
  const { cfg, runtime, senderOpenId, canCreateForConfig, log } = params;
  const accountId = normalizeAccountId(params.accountId);
  const agentId = resolveDynamicAgentId(accountId, senderOpenId);

  const checkEligible = async (targetCfg: OpenClawConfig, logWritesDisabled = false) => {
    if (!hasDefaultDirectRoute(targetCfg, accountId, senderOpenId)) {
      return null;
    }
    const dynamicCfg = resolveDynamicAgentConfig(targetCfg, accountId);
    if (!dynamicCfg?.enabled) {
      return null;
    }
    if (!resolveChannelConfigWrites({ cfg: targetCfg, channelId: "feishu", accountId })) {
      if (logWritesDisabled) {
        log(`feishu: config writes disabled, not creating agent for ${senderOpenId}`);
      }
      return null;
    }
    const agentExists = Object.hasOwn(targetCfg.agents?.entries ?? {}, agentId);
    // Legacy unscoped agents are indistinguishable from valid default-account state.
    // Keep maxAgents as a hard cap instead of auto-rebinding or deleting ambiguous user data.
    if (!agentExists && isAtDynamicAgentLimit(targetCfg, dynamicCfg)) {
      log(
        `feishu: maxAgents limit (${dynamicCfg.maxAgents}) reached, not creating agent for ${senderOpenId}`,
      );
      return null;
    }
    return (await canCreateForConfig(targetCfg)) ? { dynamicCfg, agentExists } : null;
  };

  if (!hasDefaultDirectRoute(cfg, accountId, senderOpenId)) {
    return { created: false, updatedCfg: cfg };
  }

  const currentCfg = runtime.config.current() as OpenClawConfig;
  if (!(await checkEligible(currentCfg, true))) {
    return { created: false, updatedCfg: currentCfg };
  }

  let skippedCfg: OpenClawConfig | undefined;
  const committed = await runtime.config
    .mutateConfigFile<DynamicAgentMutationResult>({
      base: "runtime",
      afterWrite: { mode: "auto" },
      mutate: async (draft) => {
        const eligible = await checkEligible(draft);
        if (!eligible) {
          throw new DynamicAgentMutationSkipped(draft);
        }
        const { dynamicCfg, agentExists } = eligible;

        if (!agentExists) {
          const workspaceTemplate =
            dynamicCfg.workspaceTemplate ?? "~/.openclaw/workspace-{agentId}";
          const agentDirTemplate =
            dynamicCfg.agentDirTemplate ?? "~/.openclaw/agents/{agentId}/agent";
          const workspace = resolveUserPath(
            workspaceTemplate.replace("{userId}", senderOpenId).replace("{agentId}", agentId),
          );
          const agentDir = resolveUserPath(
            agentDirTemplate.replace("{userId}", senderOpenId).replace("{agentId}", agentId),
          );
          log(`feishu: creating dynamic agent "${agentId}" for user ${senderOpenId}`);
          log(`  workspace: ${workspace}`);
          log(`  agentDir: ${agentDir}`);
          await fs.promises.mkdir(workspace, { recursive: true });
          await fs.promises.mkdir(agentDir, { recursive: true });
          draft.agents = {
            ...draft.agents,
            entries: { ...draft.agents?.entries, [agentId]: { workspace, agentDir } },
          };
        } else {
          log(`feishu: agent "${agentId}" exists, adding missing binding for ${senderOpenId}`);
        }

        draft.bindings = [
          ...(draft.bindings ?? []),
          {
            agentId,
            match: {
              channel: "feishu",
              accountId,
              peer: { kind: "direct", id: senderOpenId },
            },
          },
        ];
        return { created: true };
      },
    })
    .catch((error: unknown) => {
      if (error instanceof DynamicAgentMutationSkipped) {
        skippedCfg = error.cfg;
        return null;
      }
      throw error;
    });
  if (!committed) {
    return { created: false, updatedCfg: skippedCfg ?? currentCfg };
  }

  return {
    created: committed.result?.created ?? false,
    updatedCfg: runtime.config.current() as OpenClawConfig,
  };
}

function resolveUserPath(p: string): string {
  if (p.startsWith("~/")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}
