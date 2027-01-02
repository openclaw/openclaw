import type { ExecApprovalDecision } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isStringArray } from "openclaw/plugin-sdk/collection-input-runtime";
import {
  MAX_PLUGIN_APPROVAL_DESCRIPTION_LENGTH,
  sanitizeCodexApprovalVisibleText,
  type AppServerApprovalOutcome,
} from "./plugin-approval-roundtrip.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

const PERSISTENT_APPROVAL_TARGET_MAX_LENGTH = 256;

type CommandRepeatedApproval =
  | { scope: "session"; decision: "acceptForSession" }
  | { scope: "persistent"; decision: JsonObject; description: string };

type CommandApprovalResolution =
  | CommandRepeatedApproval
  | { scope: "once"; decision: "accept" }
  | { scope: "denied"; decision: "decline" }
  | { scope: "cancelled"; decision: "cancel" };

type CommandApprovalCapabilities = {
  once: boolean;
  repeated?: CommandRepeatedApproval;
  implicit?: boolean;
  writableLogin?: boolean;
  byteBound?: boolean;
};

export function resolveCommandApproval(
  capabilities: CommandApprovalCapabilities,
  outcome: AppServerApprovalOutcome,
): CommandApprovalResolution {
  if (outcome === "cancelled") {
    return { scope: "cancelled", decision: "cancel" };
  }
  if (outcome === "denied" || outcome === "unavailable") {
    return { scope: "denied", decision: "decline" };
  }
  if (outcome === "approved-session") {
    if (capabilities.repeated) {
      return capabilities.repeated;
    }
    if (capabilities.writableLogin) {
      return { scope: "denied", decision: "decline" };
    }
  }
  return capabilities.once
    ? { scope: "once", decision: "accept" }
    : { scope: "denied", decision: "decline" };
}

export function commandApprovalAllowedDecisions(
  capabilities: CommandApprovalCapabilities,
): ExecApprovalDecision[] | undefined {
  if (capabilities.implicit) {
    return undefined;
  }
  const decisions: ExecApprovalDecision[] = [];
  if (capabilities.once) {
    decisions.push("allow-once");
  }
  if (capabilities.repeated) {
    decisions.push("allow-always");
  }
  decisions.push("deny");
  return decisions;
}

export function commandApprovalCapabilities(
  requestParams: JsonObject,
  bound?: { writableLoginArgv?: readonly string[]; description: string; preview?: string },
): CommandApprovalCapabilities {
  const available = requestParams.availableDecisions;
  if (bound) {
    const once = !Array.isArray(available) || available.includes("accept");
    return bound.writableLoginArgv
      ? {
          once,
          writableLogin: true,
          repeated: writableLoginPrefix(
            requestParams,
            bound.writableLoginArgv,
            bound.description,
            bound.preview,
          ),
        }
      : { once, byteBound: true };
  }
  if (!Array.isArray(available)) {
    return {
      implicit: true,
      once: true,
      repeated: { scope: "session", decision: "acceptForSession" },
    };
  }
  return {
    once: available.includes("accept"),
    repeated: available.includes("acceptForSession")
      ? { scope: "session", decision: "acceptForSession" }
      : findAvailableCommandPersistentApproval(available),
  };
}

function writableLoginPrefix(
  request: JsonObject,
  argv: readonly string[],
  description: string,
  preview?: string,
): CommandRepeatedApproval | undefined {
  const available = request.availableDecisions;
  if (
    !preview ||
    (preview !== request.command && preview !== argv.join(" ")) ||
    !Array.isArray(available) ||
    request.additionalPermissions != null ||
    request.networkApprovalContext != null ||
    request.proposedNetworkPolicyAmendments != null
  ) {
    return undefined;
  }
  const choices = available.filter(
    (item) => item !== "accept" && item !== "decline" && item !== "cancel",
  );
  const [offer] = choices;
  if (choices.length !== 1 || !isJsonObject(offer) || Object.keys(offer).length !== 1) {
    return undefined;
  }
  const amendment = offer.acceptWithExecpolicyAmendment;
  if (!isJsonObject(amendment) || Object.keys(amendment).length !== 1) {
    return undefined;
  }
  const prefix = amendment.execpolicy_amendment;
  if (
    !isStringArray(prefix) ||
    !prefix.length ||
    !prefix.every(
      (word, index) =>
        word && word === argv[index] && sanitizeCodexApprovalVisibleText(word) === word,
    ) ||
    (request.proposedExecpolicyAmendment != null &&
      JSON.stringify(request.proposedExecpolicyAmendment) !== JSON.stringify(prefix))
  ) {
    return undefined;
  }
  const disclosure = `Always allow saves the Codex prefix ${JSON.stringify(prefix)}. In this and future sessions sharing these rules, extra arguments and updated or replacement programs may run in any directory without another prompt or executable recheck. Login scripts can change what runs. To revoke, remove the rule from $CODEX_HOME/rules/default.rules and restart Codex.`;
  if (disclosure.length + 1 + description.length > MAX_PLUGIN_APPROVAL_DESCRIPTION_LENGTH) {
    return undefined;
  }
  return {
    scope: "persistent",
    decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: [...prefix] } },
    description: disclosure,
  };
}

function findAvailableCommandPersistentApproval(
  available: JsonValue[],
): CommandRepeatedApproval | undefined {
  for (const decision of available) {
    if (!isJsonObject(decision)) {
      continue;
    }
    const exec = decision.acceptWithExecpolicyAmendment;
    const network = decision.applyNetworkPolicyAmendment;
    const prefix = isJsonObject(exec) ? exec.execpolicy_amendment : undefined;
    const amendment = isJsonObject(network) ? network.network_policy_amendment : undefined;
    let target: string;
    if (isStringArray(prefix) && prefix.length > 0) {
      target = `Command prefix: ${JSON.stringify(prefix)}`;
    } else if (
      isJsonObject(amendment) &&
      amendment.action === "allow" &&
      typeof amendment.host === "string" &&
      amendment.host.length > 0
    ) {
      target = `Network host: ${JSON.stringify(amendment.host)}`;
    } else {
      continue;
    }
    if (
      target.length > PERSISTENT_APPROVAL_TARGET_MAX_LENGTH ||
      sanitizeCodexApprovalVisibleText(target) !== target
    ) {
      continue;
    }
    return {
      scope: "persistent",
      decision,
      description: `Allow Always requests a persistent allow rule for future sessions.\n${target}`,
    };
  }
  return undefined;
}
