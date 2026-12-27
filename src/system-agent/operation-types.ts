import type {
  TemplatesAddReviewedApplyParams,
  TemplatesAddPlanParams,
} from "../../packages/gateway-protocol/src/schema/templates.js";
import type { AgentRoleId } from "../agents/agent-roles.js";

export type SystemAgentPluginCapabilityReview = {
  pluginId: string;
  reviewToken: string;
  description: string;
};

export type SystemAgentTemplateOperation =
  | ({
      kind: "template-review";
      source: { packageName: string; version: string };
    } & TemplatesAddPlanParams)
  | ({
      kind: "template-install";
      source: { packageName: string; version: string };
      agentId: string;
      planIntegrity: string;
    } & TemplatesAddReviewedApplyParams);

export type SystemAgentOperation =
  | SystemAgentTemplateOperation
  | { kind: "none"; message: string }
  | { kind: "overview" }
  | { kind: "doctor" }
  | { kind: "doctor-fix" }
  | { kind: "status" }
  | { kind: "health" }
  | { kind: "recommendations-read"; agentId: string }
  | { kind: "recommendations-acknowledge"; agentId: string; offerHash?: string }
  | { kind: "config-validate" }
  | { kind: "config-get"; path: string }
  | { kind: "config-schema"; path?: string }
  | { kind: "config-unset"; path: string }
  | { kind: "config-set"; path: string; value: string }
  | {
      kind: "config-set-ref";
      path: string;
      source: "env" | "file" | "exec" | "store";
      id: string;
      provider?: string;
      secret?: string;
    }
  | { kind: "setup"; workspace?: string; model?: string; agentName?: string }
  | SystemAgentNavigationOperation
  | { kind: "channel-list" }
  | { kind: "channel-info"; channel: string }
  | {
      kind: "channel-bot-setting";
      channel: string;
      accountId?: string;
      setting: string;
      enabled: boolean;
      reviewed?: { botId: string; description: string };
    }
  | { kind: "gateway-status" }
  | { kind: "gateway-start" }
  | { kind: "gateway-stop" }
  | { kind: "gateway-restart" }
  | { kind: "agents" }
  | { kind: "models" }
  | { kind: "plugin-list" }
  | { kind: "plugin-search"; query: string }
  | {
      kind: "plugin-install";
      spec: string;
      capabilityReview?: SystemAgentPluginCapabilityReview;
    }
  | { kind: "plugin-activate-artifact"; path: string; sha256: string }
  | { kind: "plugin-uninstall"; pluginId: string }
  | { kind: "audit" }
  | {
      kind: "create-agent";
      agentId: string;
      name?: string;
      purpose?: string;
      role?: AgentRoleId;
      workspace?: string;
      model?: string;
      requesterAgentId?: string;
    }
  | { kind: "create-team"; coordinatorId?: string; prefix?: string; workspaceRoot?: string }
  | { kind: "set-default-model"; model: string; agentId?: string };

export type SystemAgentOperatorProposal = {
  operation: SystemAgentOperation;
  hash: string;
  description?: string;
};

export type SystemAgentNavigationOperation =
  | { kind: "model-setup"; workspace?: string }
  | { kind: "model-accounts" }
  | { kind: "channel-setup"; channel: string }
  | { kind: "skills-setup" }
  | { kind: "search-setup" }
  | { kind: "gateway-config-setup" }
  | { kind: "memory-import" }
  | {
      kind: "open-setup";
      target: "guided" | "classic" | "channels" | "search" | "gateway";
      channel?: string;
    }
  | { kind: "open-tui"; agentId?: string; workspace?: string; agentDraft?: "hatch" };

export function isSystemAgentNavigationOperation(
  operation: SystemAgentOperation,
): operation is SystemAgentNavigationOperation {
  switch (operation.kind) {
    case "channel-setup":
    case "skills-setup":
    case "search-setup":
    case "gateway-config-setup":
    case "memory-import":
    case "model-setup":
    case "model-accounts":
    case "open-setup":
    case "open-tui":
      return true;
    default:
      return false;
  }
}
