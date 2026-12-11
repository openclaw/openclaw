import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { exactToolAllowlistNames } from "../agents/tool-policy-shared.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { createTrustedCronScheduledToolPolicy } from "./scheduled-tool-policy.js";

const SESSION_READ_TOOLS = new Set(["sessions_list", "sessions_history", "sessions_search"]);

export function assertCronScriptToolScopes(
  authority: Pick<AdmittedRunOperatorAuthority, "scopes">,
  toolsAllow: readonly string[] | undefined,
) {
  const names = toolsAllow && exactToolAllowlistNames(toolsAllow);
  if (
    !operatorScopeSatisfied("operator.write", authority.scopes) &&
    (names === undefined ||
      names.some((name) => !SESSION_READ_TOOLS.has(name)) ||
      (names.length > 0 && !operatorScopeSatisfied("operator.sessions.read", authority.scopes)))
  ) {
    throw new TypeError(operatorRefusalText("role-denies", "authorize this script's tools"));
  }
}

export function authorizeCronScriptTools(
  authority: AdmittedRunOperatorAuthority | undefined,
  toolsAllow: readonly string[] | undefined,
) {
  if (!authority) {
    throw new TypeError(
      operatorRefusalText("automation-script-source-required", "authorize this script"),
    );
  }
  if (authority.participationCeiling || authority.rolePolicy?.sandboxRequired) {
    throw new TypeError(
      operatorRefusalText("automation-script-source-unsupported", "authorize this script"),
    );
  }
  assertCronScriptToolScopes(authority, toolsAllow);
  const allowsMessage = isRuntimeToolAllowed("message", toolsAllow);
  if (allowsMessage && !authority.grant.owner) {
    throw new TypeError(
      operatorRefusalText("owner-only", "authorize scheduled messaging for this script"),
    );
  }
  return {
    authority,
    scheduledToolPolicy: allowsMessage ? createTrustedCronScheduledToolPolicy() : undefined,
  };
}
