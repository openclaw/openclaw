import { isOpenClawIdProfileMember } from "./openclaw-id/tunnel-principal.js";

type OperatorRoleConfig = {
  readonly gateway?: { readonly roles?: { readonly default?: string } };
};

export type OperatorRoleSubject = {
  profileId: string | undefined;
  openclawIdMember: boolean;
};

export function isNamedOperatorRoleEnforcementEnabled(
  cfg: OperatorRoleConfig | undefined,
): boolean {
  return cfg?.gateway?.roles?.default !== undefined;
}

export function isOperatorRoleEnforcedFor(
  cfg: OperatorRoleConfig | undefined,
  subject: OperatorRoleSubject,
): boolean {
  return (
    isNamedOperatorRoleEnforcementEnabled(cfg) ||
    (cfg?.gateway?.roles !== undefined && subject.openclawIdMember)
  );
}

export function operatorRoleSubject(
  profile:
    | {
        profileId?: string;
        id?: string;
        openclawIdAccountIds?: readonly string[];
        invitePlaceholder?: boolean;
      }
    | undefined,
): OperatorRoleSubject {
  return {
    profileId: profile?.profileId ?? profile?.id,
    openclawIdMember:
      profile?.invitePlaceholder === true ||
      isOpenClawIdProfileMember(profile?.openclawIdAccountIds),
  };
}
