export const openClawIdProfileProvider = "openclaw.id";

export type OpenClawIdProfileRoleAssignment = {
  accountId: string;
  profileId: string;
  role: string;
  onlyIfUnassigned: boolean;
};

export const openClawIdInvitePlaceholderProvider = "openclaw.id.invite";

export type OpenClawIdUserProfileInput = {
  accountId: string;
  name?: string | null;
  email?: string | null;
};

export type OpenClawIdUserProfiles = Record<
  string,
  { id: string; displayName: string | null; email: string | null }
>;

export type OpenClawIdProfileDisplayMetadata = {
  kind: "openclaw-id-display";
  email: string | null;
};
