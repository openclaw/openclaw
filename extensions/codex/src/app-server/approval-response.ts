import { resolveCommandApproval } from "./native-command-approval.js";
import type { AppServerApprovalOutcome } from "./plugin-approval-roundtrip.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
export function buildApprovalResponse(
  method: string,
  requestParams: JsonObject | undefined,
  outcome: AppServerApprovalOutcome,
): JsonValue {
  if (method === "item/commandExecution/requestApproval") {
    return { decision: resolveCommandApproval(requestParams, outcome).decision };
  }
  if (method === "item/fileChange/requestApproval") {
    return {
      decision: {
        cancelled: "cancel",
        denied: "decline",
        unavailable: "decline",
        "approved-session": "acceptForSession",
        "approved-once": "accept",
      }[outcome],
    };
  }
  if (method === "item/permissions/requestApproval") {
    return {
      permissions:
        outcome === "approved-session" || outcome === "approved-once"
          ? requestedPermissions(requestParams)
          : {},
      scope: outcome === "approved-session" ? "session" : "turn",
    };
  }
  return {
    decision: "decline",
    reason: "OpenClaw codex app-server bridge does not grant native approvals yet.",
  };
}
export function requestedPermissions(requestParams: JsonObject | undefined): JsonObject {
  const permissions = isJsonObject(requestParams?.permissions) ? requestParams.permissions : {};
  return Object.fromEntries(
    ["network", "fileSystem"].flatMap((key) =>
      isJsonObject(permissions[key]) ? [[key, permissions[key]]] : [],
    ),
  );
}
