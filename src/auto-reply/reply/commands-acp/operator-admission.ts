import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../../agents/admitted-run-context.js";

export function admitOperatorAgent(
  authority: AdmittedRunOperatorAuthority | undefined,
  agentId: string,
) {
  if (!authority) {
    return;
  }
  assertAdmittedRunOperatorAuthority(authority);
  authority.assertCurrent();
  const agents = authority.rolePolicy?.agents;
  if (agents && agents !== "*" && !agents.includes(agentId)) {
    throw new Error("Operator role does not include this agent.");
  }
}
