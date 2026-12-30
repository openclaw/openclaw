import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";

type AccessRolePolicy = Pick<
  NonNullable<AdmittedRunOperatorAuthority["rolePolicy"]>,
  "accessPrograms"
>;
type OperatorModelExecutionPolicy = Pick<AdmittedRunOperatorAuthority, "modelPolicy" | "scopes"> & {
  rolePolicy?: AccessRolePolicy;
};

export type OperatorAccessProgramPolicy = Pick<
  OperatorModelExecutionPolicy,
  "scopes" | "rolePolicy" | "modelPolicy"
>;

export function isOperatorAccessProgramAllowed(
  authority: OperatorAccessProgramPolicy | undefined,
  program: CyberAccessProgram | undefined,
): boolean {
  if (!authority?.rolePolicy || !program || program === "standard") {
    return true;
  }
  const grants = authority.rolePolicy.accessPrograms;
  return grants ? grants.cyber.includes(program) : authority.scopes.includes("operator.admin");
}

export function resolvePermittedOperatorCyberAccessPrograms(
  authority: OperatorAccessProgramPolicy | undefined,
): CyberAccessProgram[] {
  return (["standard", "daybreak_blue", "daybreak_red"] as const).filter((program) =>
    isOperatorAccessProgramAllowed(authority, program),
  );
}

export function requiresOperatorModelExecutionPolicy(
  authority: OperatorModelExecutionPolicy | undefined,
): boolean {
  return (
    authority?.modelPolicy !== undefined ||
    !isOperatorAccessProgramAllowed(authority, "daybreak_blue") ||
    !isOperatorAccessProgramAllowed(authority, "daybreak_red")
  );
}

export function resolveAgentHarnessOperatorPolicyError(
  harness: { id: string; nativeModelPolicySupport?: "exact" } | undefined,
  authority: OperatorModelExecutionPolicy | undefined,
): string | undefined {
  return harness &&
    requiresOperatorModelExecutionPolicy(authority) &&
    harness.nativeModelPolicySupport !== "exact"
    ? `Agent harness ${harness.id} cannot enforce your operator role's model policy or Access grants. Choose a compatible runtime or ask a gateway administrator to update the harness.`
    : undefined;
}
