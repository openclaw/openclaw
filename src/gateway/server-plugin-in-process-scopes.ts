import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { readPersonalCronGrant } from "../agents/cron-creator-authority-context.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import { readParticipantPublicationAuthority } from "./github-publication-participation.js";
import { isInProcessSessionRun } from "./in-process-session-run.js";
import { projectOperatorScopesForMethod, resolveAgentRuntimeCronScope } from "./method-scopes.js";
import {
  ADMIN_SCOPE,
  CRON_SCOPE,
  READ_SCOPE,
  SESSION_READ_SCOPE,
  SESSION_WRITE_SCOPE,
  WRITE_SCOPE,
  isOperatorScope,
} from "./operator-scopes.js";
import type { DispatchGatewayMethodInProcessOptions } from "./server-plugin-in-process-dispatch.types.js";

/** Project the recorded caller ceiling to this native dispatch without manufacturing grants. */
export function resolveInProcessSyntheticScopes({
  method,
  params,
  operatorScopes,
  operatorAuthority,
  options,
  registeredScope,
  allowOwnSessionScope,
  clientScopes,
  agentRuntimeIdentity,
}: {
  method: string;
  params: unknown;
  operatorScopes?: readonly string[];
  operatorAuthority?: AdmittedRunOperatorAuthority;
  options?: DispatchGatewayMethodInProcessOptions;
  registeredScope?: string;
  allowOwnSessionScope?: boolean;
  clientScopes?: string[];
  agentRuntimeIdentity?: AgentRuntimeIdentity;
}) {
  const syntheticScopeMode = options?.syntheticScopeMode;
  const cronScope = agentRuntimeIdentity && resolveAgentRuntimeCronScope(method);
  // Scheduling retains the initiating grant for the saved continuation, not only
  // permission to edit its job. Other scoped cron calls need just cron authority.
  const cronScopes = cronScope
    ? ((method === "cron.add" || method === "cron.update" ? operatorScopes : undefined) ?? [
        cronScope,
      ])
    : undefined;
  const requestedSyntheticScopes = (
    (syntheticScopeMode === "minimum" ? cronScopes : undefined) ??
    options?.syntheticScopes ??
    (syntheticScopeMode === "exact" ? (operatorScopes ?? clientScopes) : undefined) ?? [WRITE_SCOPE]
  ).map((requested) => {
    const broad =
      requested === SESSION_READ_SCOPE
        ? READ_SCOPE
        : requested === SESSION_WRITE_SCOPE
          ? WRITE_SCOPE
          : undefined;
    return syntheticScopeMode === "minimum" &&
      broad &&
      operatorScopes &&
      roleScopesAllow({ role: "operator", requestedScopes: [broad], allowedScopes: operatorScopes })
      ? broad
      : requested;
  });
  // Narrow by authority, not literal membership: write also authorizes reads
  // and Talk, including tools called by a synthetic continuation.
  const participantPublication = readParticipantPublicationAuthority(method, params);
  const participantChild = isInProcessSessionRun(method, params)
    ? operatorAuthority?.participationCeiling
    : undefined;
  const participantLaunch = Boolean(participantChild || participantPublication);
  // The launch normally needs only read. Its child also needs the parent's existing scheduling scope.
  const parent =
    participantChild && readPersonalCronGrant(agentRuntimeIdentity?.operationalRunInstance.runId);
  const participantScopes =
    parent?.callerScopedCreation &&
    parent.profileId === participantChild?.profileId &&
    !participantChild.personalAutomationEdits
      ? [READ_SCOPE, CRON_SCOPE]
      : [READ_SCOPE];
  const syntheticScopes = operatorScopes
    ? syntheticScopeMode === "exact"
      ? requestedSyntheticScopes.filter((requestedScope) =>
          roleScopesAllow({
            role: "operator",
            requestedScopes: [requestedScope],
            allowedScopes: operatorScopes,
          }),
        )
      : projectOperatorScopesForMethod({
          method,
          requestParams: params,
          requestedScopes: participantLaunch ? participantScopes : requestedSyntheticScopes,
          allowedScopes: operatorScopes,
          ...(allowOwnSessionScope ||
          isInProcessSessionRun(method, params) ||
          participantPublication
            ? {
                sessionScope: participantLaunch ? SESSION_READ_SCOPE : SESSION_WRITE_SCOPE,
              }
            : {}),
          ...(participantLaunch
            ? { requiredScope: READ_SCOPE }
            : isOperatorScope(registeredScope)
              ? { requiredScope: registeredScope }
              : {}),
        })
    : syntheticScopeMode === "exact"
      ? requestedSyntheticScopes
      : options?.syntheticScopes;
  if (
    syntheticScopeMode !== "exact" &&
    operatorScopes?.includes(ADMIN_SCOPE) &&
    !syntheticScopes?.includes(ADMIN_SCOPE)
  ) {
    syntheticScopes?.push(ADMIN_SCOPE);
  }
  return syntheticScopes;
}
