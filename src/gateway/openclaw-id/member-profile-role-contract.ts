import type { OpenClawIdProfileRoleAssignment } from "../../state/user-profile-openclaw-id.types.js";
import type { UserProfileRoleChange } from "../../state/user-profile-writes.js";

export type PreparedMemberRole = {
  assignment: OpenClawIdProfileRoleAssignment;
  assertCurrent: () => void;
  onCommitted: (profileId: string) => void;
  onRoleChanged: (change: UserProfileRoleChange) => void;
  settle: () => Promise<void>;
};
