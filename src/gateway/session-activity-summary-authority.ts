import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { sessionPersonalProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureResidentUserProfileAccess,
  prepareUserProfileCatalog,
} from "../state/user-profile-list.js";
import { operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { resolveSessionUtilityPrimary } from "./session-utility-route.js";

/** Bind the session owner's restriction, independently of the viewer requesting a refresh. */
export function createActivitySummaryAuthority({
  agentId,
  getEntry,
  getConfig,
  assertCurrent,
}: {
  agentId: string;
  getEntry: () => Pick<SessionEntry, "owner" | "createdActor">;
  getConfig: () => OpenClawConfig;
  assertCurrent: () => void;
}) {
  const profileId = sessionPersonalProfileId(getEntry());
  let catalog: Awaited<ReturnType<typeof prepareUserProfileCatalog>> | undefined;
  let authority: ReturnType<typeof captureChannelOperatorRunAuthority> | undefined;
  let active = true;
  const assertOwnerCurrent = () => {
    assertCurrent();
    if (!active || sessionPersonalProfileId(getEntry()) !== profileId) {
      throw new Error("Activity recap operator ownership is no longer current");
    }
  };
  return {
    operatorOwned: Boolean(profileId),
    assertCurrent: assertOwnerCurrent,
    /**
     * The owner's run authority, and whether their role refuses every utility
     * model. A refusal is a state for the caller to publish, never a retry; other
     * disabled reasons stay with the caller's role-blind selection.
     */
    async prepare(this: void, sessionEntry?: SessionEntry): Promise<{
      operatorAuthority?: AdmittedRunOperatorAuthority;
      roleRefusesUtility?: true;
    }> {
      assertOwnerCurrent();
      if (!profileId) {
        return {};
      }
      const prepared = await prepareUserProfileCatalog();
      catalog = prepared;
      assertOwnerCurrent();
      const original = prepared.readCurrentIdentity(profileId);
      if (!original) {
        throw new Error("Activity recap operator profile is unavailable");
      }
      const canonicalProfileId = original.profileId;
      const assignedRole = original.role || null;
      const githubLogin = original.githubLogin ?? null;
      // Resolve historical aliases once; effect checks retain the same catalog
      // and canonical identity without rebuilding the alias set.
      const source = captureResidentUserProfileAccess(profileId);
      assertOwnerCurrent();
      const profile = source.assertCurrent();
      if (
        profile.id !== canonicalProfileId ||
        (profile.role || null) !== assignedRole ||
        (profile.githubLogin ?? null) !== githubLogin
      ) {
        throw new Error("Activity recap operator role changed");
      }
      const role = resolveOperatorRolePolicyForAssignment(
        canonicalProfileId,
        assignedRole,
        getConfig(),
        githubLogin,
        operatorRoleSubject(profile),
      );
      if (role && role.agents !== "*" && !role.agents.includes(agentId)) {
        throw new Error("Activity recap operator role cannot access this agent");
      }
      authority = captureChannelOperatorRunAuthority({
        profileId: canonicalProfileId,
        canonicalIdentity: { profileId: canonicalProfileId },
        assignedRole,
        githubLogin,
        openclawIdAccountIds: original.openclawIdAccountIds,
        scopes: [],
        gatewayAccessGrant: null,
        getRuntimeConfig: getConfig,
      });
      const cfg = getConfig();
      const utility = resolveUtilityModelSelectionForAgent({
        cfg,
        agentId,
        ...(sessionEntry && resolveSessionUtilityPrimary(cfg, agentId, sessionEntry)),
        modelPolicy: authority.modelPolicy,
      });
      return {
        operatorAuthority: authority,
        ...("disabled" in utility && utility.disabled === "role-policy"
          ? { roleRefusesUtility: true as const }
          : {}),
      };
    },
    // The recap owner joins preparation and completion before releasing this lease.
    release(this: void) {
      active = false;
      catalog?.release();
    },
  };
}
