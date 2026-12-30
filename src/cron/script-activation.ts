import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { type ToolGrant, toolGrantNames } from "../shared/tool-grant.js";

const SESSION_READ_TOOLS = new Set(["sessions_list", "sessions_history", "sessions_search"]);

export function assertCronScriptToolScopes(
  authority: Pick<AdmittedRunOperatorAuthority, "scopes">,
  toolsAllow: ToolGrant<readonly string[]> | undefined,
) {
  const names = toolGrantNames(toolsAllow);
  if (
    !operatorScopeSatisfied("operator.write", authority.scopes) &&
    (names === undefined ||
      names.some((name) => !SESSION_READ_TOOLS.has(name)) ||
      (names.length > 0 && !operatorScopeSatisfied("operator.sessions.read", authority.scopes)))
  ) {
    throw new TypeError(operatorRefusalText("role-denies", "authorize this script's tools"));
  }
}
