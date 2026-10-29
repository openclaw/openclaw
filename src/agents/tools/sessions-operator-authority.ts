import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { readOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { classifyToolAgainstSandboxToolPolicy } from "../sandbox/tool-policy.js";
import { SANDBOX_DEFAULT_TOOL_ALLOW, type SandboxToolPolicy } from "../sandbox/types.js";
import {
  captureGatewayToolCallerAssertion,
  getGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";

export function captureSessionControlAuthority(prepared?: AdmittedRunOperatorAuthority) {
  const invocation = readOperatorToolGatewayAuthority();
  const caller = getGatewayToolCallerIdentity()?.operatorAuthority;
  const scope = getPluginRuntimeGatewayRequestScope();
  // The admitted caller owns continuation authority; the ambient client may still
  // belong to the completed recovery request that launched this child.
  const retained = caller ? undefined : scope?.client?.internal?.operatorRunAuthority;
  const authority = prepared ?? caller ?? invocation?.operatorRunAuthority ?? retained;
  if (!authority) {
    return undefined;
  }
  const sources = [
    ...new Set([authority, caller, invocation?.operatorRunAuthority, retained]),
  ].filter((source): source is AdmittedRunOperatorAuthority => source !== undefined);
  const assertCurrent = composeSessionSourceAssertion(
    [
      ...sources.map((source) =>
        composeSessionSourceAssertion([source.assertCurrent], (assertSource) => {
          assertAdmittedRunOperatorAuthority(source);
          assertSource();
          if (source.source !== authority.source) {
            throw new Error("Session control operator source changed.");
          }
        }),
      ),
      captureGatewayToolCallerAssertion("sessions.patch"),
      composeSessionSourceAssertion([invocation?.assertCurrent], (assertSource) => {
        invocation?.signal.throwIfAborted();
        assertSource();
      }),
    ],
    (assertSources) => {
      assertSources();
      if (retained && scope?.hasCurrentClientAuthority?.() === false) {
        throw new Error("Session control caller authority is no longer active.");
      }
    },
  );
  assertCurrent();
  return {
    authority,
    assertCurrent,
    allows: (requested: string) =>
      sources.every((source) => operatorScopeSatisfied(requested, source.scopes)) &&
      (!invocation || operatorScopeSatisfied(requested, invocation.scopes)) &&
      (!retained || operatorScopeSatisfied(requested, scope?.client?.connect.scopes ?? [])),
  };
}

/** Availability only; the target guard and underlying Gateway policy still apply. */
export function hasSessionControlAuthority(prepared?: AdmittedRunOperatorAuthority): boolean {
  return captureSessionControlAuthority(prepared)?.allows("operator.write") ?? false;
}

/** Rename uses the existing creator-scoped session mutation, not general session controls. */
export function hasSessionRenameAuthority(prepared?: AdmittedRunOperatorAuthority): boolean {
  return captureSessionControlAuthority(prepared)?.allows("operator.sessions.write") ?? false;
}

/** Default sandbox exposure is paired with a label-only implementation, never full management. */
export function prepareSandboxSessionRename(params: {
  policy?: SandboxToolPolicy;
  senderIsOwner?: boolean;
  authority?: AdmittedRunOperatorAuthority;
  projectedAuthority?: AdmittedRunOperatorAuthority | null;
}): { policy?: SandboxToolPolicy; renameOnly: boolean } {
  const policy = params.policy;
  if (
    params.senderIsOwner !== false ||
    !policy?.[SANDBOX_DEFAULT_TOOL_ALLOW] ||
    policy[SANDBOX_DEFAULT_TOOL_ALLOW] !== policy.allow
  ) {
    return { policy, renameOnly: false };
  }
  // The steering fingerprint describes the admitted run, not the request comparing it.
  // Normal tool preparation and execution still use the existing caller intersection.
  const projected = params.projectedAuthority;
  if (projected) {
    assertAdmittedRunOperatorAuthority(projected);
  }
  const canRename =
    projected === undefined
      ? hasSessionRenameAuthority(params.authority)
      : projected !== null && operatorScopeSatisfied("operator.sessions.write", projected.scopes);
  if (!canRename) {
    return { policy, renameOnly: false };
  }
  const blocked = classifyToolAgainstSandboxToolPolicy("sessions", policy);
  if (!blocked.blockedByAllow || blocked.blockedByDeny) {
    return { policy, renameOnly: false };
  }
  return {
    policy: { ...policy, allow: [...policy[SANDBOX_DEFAULT_TOOL_ALLOW], "sessions"] },
    renameOnly: true,
  };
}
