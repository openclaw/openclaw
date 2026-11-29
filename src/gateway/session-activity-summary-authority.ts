import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { sessionPersonalProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureResidentUserProfileAccess,
  prepareUserProfileCatalog,
} from "../state/user-profile-list.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { resolveSessionUtilityPrimary } from "./session-utility-route.js";

/** Why a session owner may not run a recap now; the next activity asks again. */
export type ActivitySummaryRefusal = {
  reason: "profile-unavailable" | "agent-denied" | "role-policy";
};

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
      throw new Error("session owner is no longer current");
    }
  };
  return {
    operatorOwned: Boolean(profileId),
    assertCurrent(this: void) {
      assertOwnerCurrent();
      authority?.assertCurrent();
    },
    async prepare(
      this: void,
      sessionEntry?: SessionEntry,
    ): Promise<
      | { operatorAuthority?: AdmittedRunOperatorAuthority; refused?: never }
      | { refused: ActivitySummaryRefusal; operatorAuthority?: never }
    > {
      assertOwnerCurrent();
      if (!profileId) {
        return {};
      }
      const refuse = (reason: ActivitySummaryRefusal["reason"]) => ({ refused: { reason } });
      const prepared = await prepareUserProfileCatalog();
      catalog = prepared;
      assertOwnerCurrent();
      const original = prepared.readCurrentIdentity(profileId);
      if (!original) {
        return refuse("profile-unavailable");
      }
      const canonicalProfileId = original.profileId;
      const assignedRole = original.role || null;
      const githubLogin = original.githubLogin ?? null;
      // Resolve historical aliases once; effect checks retain the same catalog
      // and canonical identity without rebuilding the alias set.
      const source = captureResidentUserProfileAccess(profileId);
      const readRole = () => {
        const profile = source.assertCurrent();
        if (
          profile.id !== canonicalProfileId ||
          (profile.role || null) !== assignedRole ||
          (profile.githubLogin ?? null) !== githubLogin
        ) {
          throw new Error("Activity recap operator role changed");
        }
        return resolveOperatorRolePolicyForAssignment(
          canonicalProfileId,
          assignedRole,
          getConfig(),
          githubLogin,
        );
      };
      const deniesAgent = (role: ReturnType<typeof readRole>) =>
        role && role.agents !== "*" && !role.agents.includes(agentId);
      if (deniesAgent(readRole())) {
        return refuse("agent-denied");
      }
      authority = captureChannelOperatorRunAuthority({
        profileId: canonicalProfileId,
        assignedRole,
        githubLogin,
        scopes: [],
        gatewayAccessGrant: null,
        getRuntimeConfig: getConfig,
        assertCurrent: () => {
          assertOwnerCurrent();
          if (deniesAgent(readRole())) {
            throw new Error("Activity recap operator role cannot access this agent");
          }
        },
      });
      const cfg = getConfig();
      const utility = resolveUtilityModelSelectionForAgent({
        cfg,
        agentId,
        ...(sessionEntry && resolveSessionUtilityPrimary(cfg, agentId, sessionEntry)),
        modelPolicy: authority.modelPolicy,
      });
      return "disabled" in utility && utility.disabled === "role-policy"
        ? refuse("role-policy")
        : { operatorAuthority: authority };
    },
    // The recap owner joins preparation and completion before releasing this lease.
    release(this: void) {
      active = false;
      catalog?.release();
    },
  };
}
