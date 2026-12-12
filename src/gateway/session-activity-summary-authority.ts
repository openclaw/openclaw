import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import { sessionPersonalProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureResidentUserProfileAccess,
  prepareUserProfileCatalog,
} from "../state/user-profile-list.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import { prepareSessionPrincipalRunAuthority } from "./session-sharing-authorization-async.js";
import { resolveSessionUtilityPrimary } from "./session-utility-route.js";

/** Why a session owner may not run a recap now; the next activity asks again. */
export type ActivitySummaryRefusal = {
  reason: "profile-unavailable" | "agent-denied" | "role-policy" | "session-access";
};

/** Bind the session owner's restriction, independently of the viewer requesting a refresh. */
export function createActivitySummaryAuthority({
  agentId,
  getEntry,
  getConfig,
  assertCurrent,
  session,
}: {
  agentId: string;
  getEntry: () => Pick<SessionEntry, "owner" | "createdActor">;
  getConfig: () => OpenClawConfig;
  assertCurrent: () => void;
  session?: {
    context: GatewayRequestContext | undefined;
    sessionKey: string;
    sessionId: string;
    storePath: string;
  };
}) {
  const profileId = sessionPersonalProfileId(getEntry());
  const captureConfig = () =>
    captureRuntimeConfig(session?.context?.getCommittedRuntimeConfig?.() ?? getConfig());
  let catalog: Awaited<ReturnType<typeof prepareUserProfileCatalog>> | undefined;
  let admitted: Awaited<ReturnType<typeof prepareSessionPrincipalRunAuthority>> | undefined;
  let active = true;
  const assertActive = () => {
    assertCurrent();
    if (!active) {
      throw new Error("activity summary authority released");
    }
  };
  const assertOwnerCurrent = () => {
    assertActive();
    if (sessionPersonalProfileId(getEntry()) !== profileId) {
      throw new Error("session owner is no longer current");
    }
  };
  return {
    operatorOwned: Boolean(profileId),
    assertCurrent: assertActive,
    /**
     * The owner's run authority, or why the owner may not run a recap now. A
     * refusal is a state for the caller to publish, never a retry; other disabled
     * reasons stay with the caller's selection.
     */
    async prepare(
      this: void,
      sessionEntry?: SessionEntry,
    ): Promise<
      | {
          config: OpenClawConfig;
          operatorAuthority?: AdmittedRunOperatorAuthority;
          storePath?: string;
          refused?: never;
        }
      | { refused: ActivitySummaryRefusal; operatorAuthority?: never }
    > {
      assertOwnerCurrent();
      if (!profileId) {
        return { config: captureConfig() };
      }
      const standaloneConfig = session ? undefined : captureConfig();
      const refuse = (reason: ActivitySummaryRefusal["reason"]) => ({ refused: { reason } });
      const prepared = await prepareUserProfileCatalog();
      catalog = prepared;
      assertOwnerCurrent();
      const original = prepared.readCurrentIdentity(profileId);
      if (!original) {
        return refuse("profile-unavailable");
      }
      const canonicalProfileId = original.profileId;
      if (session) {
        if (!session.context) {
          throw new Error("Activity summary Gateway context is unavailable");
        }
        // Routing was selected before the transcript read. Admission uses the Gateway's
        // committed policy now and keeps the resulting grant for the rest of this recap.
        try {
          admitted = await prepareSessionPrincipalRunAuthority({
            ...session,
            context: session.context,
            agentId,
            profileId: canonicalProfileId,
            operation: "activity-summary",
            assertCurrent: assertOwnerCurrent,
          });
        } catch (error) {
          if (error instanceof OperatorRefusalError) {
            return refuse(
              error.refusal === "agent-not-in-role" ? "agent-denied" : "session-access",
            );
          }
          throw error;
        }
      }
      // Keep the selected primary, but bind fallback destinations when admission completes.
      const cfg = standaloneConfig ?? captureConfig();
      let authority = admitted?.authority;
      if (!authority) {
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
          // A read race between the catalog and the resident row, not a refusal.
          throw new Error("session owner's role changed during preparation");
        }
        const role = resolveOperatorRolePolicyForAssignment(
          canonicalProfileId,
          assignedRole,
          cfg,
          githubLogin,
          operatorRoleSubject(profile),
        );
        if (role && role.agents !== "*" && !role.agents.includes(agentId)) {
          return refuse("agent-denied");
        }
        authority = captureChannelOperatorRunAuthority({
          profileId: canonicalProfileId,
          canonicalIdentity: { profileId: canonicalProfileId },
          assignedRole,
          githubLogin,
          openclawIdAccountIds: original.openclawIdAccountIds,
          scopes: [],
          gatewayAccessGrant: null,
          getRuntimeConfig: () => cfg,
        });
      }
      const access = { config: cfg, operatorAuthority: authority, storePath: admitted?.storePath };
      // A recap without new text still needs session access, but uses no model.
      if (session && !sessionEntry) {
        return access;
      }
      const utility = resolveUtilityModelSelectionForAgent({
        cfg,
        agentId,
        ...(sessionEntry && resolveSessionUtilityPrimary(cfg, agentId, sessionEntry)),
        modelPolicy: authority.modelPolicy,
      });
      return "disabled" in utility && utility.disabled === "role-policy"
        ? refuse("role-policy")
        : access;
    },
    // The recap owner joins preparation and completion before releasing this lease.
    release(this: void) {
      active = false;
      admitted?.release();
      catalog?.release();
    },
  };
}
