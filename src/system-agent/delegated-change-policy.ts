import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePluginInstallSourcePlan } from "../plugins/install-source-plan.js";
import {
  formatConcreteConfigPath,
  parseConcreteConfigPath,
  readObjectPath,
} from "../shared/dot-path.js";
import type { SystemAgentOperation } from "./operation-types.js";

export class DelegatedChangeApprovalRequiredError extends Error {
  constructor(
    message: string,
    /** Plain description when a non-full permission mode or a known Gateway exec policy other than full/off limits this run. */
    readonly executionRestriction?: string,
  ) {
    super(message);
  }
}

export function describeDelegatedChangePolicyApproval(
  operation: SystemAgentOperation,
  config?: OpenClawConfig,
  sessionFullAccessConsent = false,
): string | undefined {
  if (operation.kind === "channel-bot-setting") {
    return "Changing what a channel bot can do or read always needs a person's approval, including in Full Access.";
  }
  if (sessionFullAccessConsent) {
    return undefined;
  }
  if (operation.kind === "create-agent" && operation.accessPreset === "inherit-main") {
    return "Exact approval is required to copy Main's saved access. If Main has tools.openclaw.autoApproveChanges: true, the new agent can make future delegated changes without individual approval.";
  }
  if (operation.kind === "plugin-install") {
    if (operation.capabilityReview) {
      return "Review and approve these declared plugin capabilities. Source approval does not accept new capabilities.";
    }
    const plan = resolvePluginInstallSourcePlan({ raw: operation.spec, mode: "install" });
    return plan.ok && plan.acknowledgement
      ? "Explicit approval is required to acknowledge this non-ClawHub plugin source."
      : undefined;
  }
  if (
    operation.kind === "template-install" &&
    (operation.acknowledgeClawHubRisk ||
      operation.acknowledgeCapabilities?.some((entry) => entry.acknowledgeRiskWarning) ||
      operation.acknowledgeSkillWarnings?.length)
  ) {
    return "This Template or one of its dependencies has a trust warning. Review the exact artifact and warnings above. Without explicit session Full access consent, trust exceptions require this exact human approval; inferred access and model-supplied acknowledgements alone do not grant consent. Deny to keep it uninstalled.";
  }
  if (
    operation.kind !== "config-set" &&
    operation.kind !== "config-unset" &&
    operation.kind !== "config-set-ref"
  ) {
    return undefined;
  }
  const path = parseConcreteConfigPath(operation.path);
  const indexedRoster = path[0] === "agents" && path[1] === "list";
  const grant =
    path[0] === "agents"
      ? [
          "agents",
          indexedRoster ? "list" : "entries",
          path[2],
          "tools",
          "openclaw",
          "autoApproveChanges",
        ]
      : ["tools", "openclaw", "autoApproveChanges"];
  const overlaps = path
    .slice(0, Math.min(path.length, grant.length))
    .every((part, index) => part === grant[index]);
  if (!overlaps) {
    return undefined;
  }
  if (
    path.length === grant.length &&
    operation.kind === "config-set" &&
    operation.value.trim() === "false"
  ) {
    return undefined;
  }
  let detail =
    "This proposal may change tools.openclaw.autoApproveChanges or its per-agent overrides and future approval behavior. Review the proposed policy carefully; its resulting authority has not been established here.";
  let settingPath = "tools.openclaw.autoApproveChanges or the relevant per-agent override";
  if (path.length === grant.length && !indexedRoster) {
    settingPath = formatConcreteConfigPath(path);
    const current = config ? readObjectPath(config, path) : undefined;
    const previous =
      typeof current === "boolean"
        ? String(current)
        : current === undefined && config
          ? "unset"
          : undefined;
    if (operation.kind === "config-set" && operation.value.trim() === "true") {
      detail = previous
        ? `This proposal changes ${settingPath} from ${previous} to true.`
        : `This proposal sets ${settingPath} to true.`;
      detail +=
        " Approving saves standing authorization for future permitted delegated changes, including changes that can enable Gateway-host code execution.";
      if (path[0] === "tools") {
        detail += " Per-agent overrides still take precedence.";
      }
    } else if (operation.kind === "config-unset") {
      detail = `This proposal removes ${settingPath}${previous ? ` (currently ${previous})` : ""}.`;
      if (path[0] === "agents" && config) {
        const inherited = config.tools?.openclaw?.autoApproveChanges;
        detail +=
          inherited === undefined
            ? " This agent will inherit the global default: permitted changes may be automatic under Full Access."
            : ` This agent will inherit tools.openclaw.autoApproveChanges: ${inherited}. ${inherited ? "This supplies standing authorization for future permitted delegated changes, including changes that can enable Gateway-host code execution." : "This requires individual approval, including in Full Access."}`;
      } else {
        detail +=
          " Future automatic changes depend on Full Access and per-agent overrides; removing a setting does not necessarily disable automatic changes.";
      }
    }
  }
  return `${detail} Exact approval is required for this policy change. Approve this proposal, or edit ${settingPath} directly through operator configuration. To keep the current policy, deny this proposal. Containment, inherited authority, and operation limits still apply. See https://docs.openclaw.ai/gateway/permission-modes#delegated-setup-and-repair.`;
}
