import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { createTrustedCronScheduledToolPolicy } from "./scheduled-tool-policy.js";

const SESSION_READ_TOOLS = new Set(["sessions_list", "sessions_history", "sessions_search"]);

/** This headless runner has no conversation or per-role sandbox placement of its own. */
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
  // Only exact Gateway session reads have their own narrower authorization. Arbitrary
  // plugins, host tools and open-ended caps need the same write scope as a host command.
  if (
    !operatorScopeSatisfied("operator.write", authority.scopes) &&
    (toolsAllow === undefined ||
      toolsAllow.some((name) => !SESSION_READ_TOOLS.has(name)) ||
      (toolsAllow.length > 0 &&
        !operatorScopeSatisfied("operator.sessions.read", authority.scopes)))
  ) {
    throw new TypeError(operatorRefusalText("role-denies", "authorize this script's tools"));
  }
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
