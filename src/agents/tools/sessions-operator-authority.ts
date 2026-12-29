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
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

export function captureSessionControlAuthority(prepared?: AdmittedRunOperatorAuthority) {
  const invocation = readOperatorToolGatewayAuthority();
  const caller = getGatewayToolCallerIdentity()?.operatorAuthority;
  const scope = getPluginRuntimeGatewayRequestScope();
  const ambient = scope?.client?.internal?.operatorRunAuthority;
  const retained = caller || (prepared && prepared !== ambient) ? undefined : ambient;
  const authority = prepared ?? caller ?? invocation?.operatorRunAuthority ?? retained;
  if (!authority) {
    return undefined;
  }
  const sources = [
    ...new Set([authority, caller, invocation?.operatorRunAuthority, retained]),
  ].filter((source): source is AdmittedRunOperatorAuthority => source !== undefined);
  for (const source of sources) {
    assertAdmittedRunOperatorAuthority(source);
    if (source.source !== authority.source) {
      throw new Error("Session control operator source changed.");
    }
  }
  const assertCurrent = composeSessionSourceAssertion(
    [invocation?.assertCurrent],
    (assertSource) => {
      invocation?.signal.throwIfAborted();
      assertSource();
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

export function hasSessionControlAuthority(prepared?: AdmittedRunOperatorAuthority): boolean {
  return captureSessionControlAuthority(prepared)?.allows("operator.write") ?? false;
}

export function hasSessionWriteAuthority(prepared?: AdmittedRunOperatorAuthority): boolean {
  return captureSessionControlAuthority(prepared)?.allows("operator.sessions.write") ?? false;
}

export function prepareSandboxSessionTools(params: {
  policy?: SandboxToolPolicy;
  senderIsOwner?: boolean;
  authority?: AdmittedRunOperatorAuthority | null;
}): { policy?: SandboxToolPolicy; renameOnly: boolean } {
  const policy = params.policy;
  const defaultAllow = policy?.[SANDBOX_DEFAULT_TOOL_ALLOW];
  if (params.senderIsOwner !== false || !policy || !defaultAllow || defaultAllow !== policy.allow) {
    return { policy, renameOnly: false };
  }
  const authority = params.authority;
  if (authority) {
    assertAdmittedRunOperatorAuthority(authority);
  }
  const canWrite =
    authority === undefined
      ? hasSessionWriteAuthority()
      : authority !== null && operatorScopeSatisfied("operator.sessions.write", authority.scopes);
  if (!canWrite) {
    return { policy, renameOnly: false };
  }
  const added = ["sessions", "sessions_create"].filter((name) => {
    const blocked = classifyToolAgainstSandboxToolPolicy(name, policy);
    return blocked.blockedByAllow && !blocked.blockedByDeny;
  });
  return {
    policy: added.length ? { ...policy, allow: [...defaultAllow, ...added] } : policy,
    renameOnly: added.includes("sessions"),
  };
}
