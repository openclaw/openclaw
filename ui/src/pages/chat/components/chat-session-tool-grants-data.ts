import type { SessionMembersListEvidenceResult } from "../../../api/types.ts";

export type ChatSessionToolGrantRow = {
  tool: string;
  grantedBy: string;
  grantedAt: number;
  revocable: boolean;
  permanent: boolean;
};

export function projectChatSessionToolGrants(
  result: SessionMembersListEvidenceResult | undefined,
): ReadonlyMap<string, readonly ChatSessionToolGrantRow[]> {
  const identities = new Map(
    [...(result?.identities ?? []), ...(result?.owner ? [result.owner] : [])].map((identity) => [
      identity.id,
      identity,
    ]),
  );
  const grants = new Map<string, ChatSessionToolGrantRow[]>();
  for (const grant of result?.toolGrants ?? []) {
    const rows = grants.get(grant.identityId) ?? [];
    rows.push({
      tool: grant.tool,
      grantedBy: identities.get(grant.grantedBy)?.label ?? grant.grantedBy,
      grantedAt: grant.grantedAt,
      revocable: grant.actions.includes("revoke"),
      permanent: grant.actions.includes("makePermanent"),
    });
    grants.set(grant.identityId, rows);
  }
  for (const rows of grants.values()) {
    rows.sort((left, right) => left.tool.localeCompare(right.tool));
  }
  return grants;
}
