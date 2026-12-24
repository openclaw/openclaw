import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import { sessionPersonalProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureResidentUserProfileAccess,
  prepareUserProfileCatalog,
  prepareUserProfileIdentity,
} from "../state/user-profile-list.js";
import { assertSignInRemains } from "./operator-admission.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import { prepareSessionPrincipalRunAuthority } from "./session-sharing-authorization-async.js";
import { resolveSessionUtilityPrimary } from "./session-utility-route.js";

export type ActivitySummaryRefusal = {
  reason: "profile-unavailable" | "agent-denied" | "role-policy" | "session-access";
};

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
      const refuse = (reason: ActivitySummaryRefusal["reason"]) => ({ refused: { reason } });
      const prepared = await prepareUserProfileCatalog();
      catalog = prepared;
      assertOwnerCurrent();
      const original = prepared.readCurrentIdentity(profileId);
      if (!original) {
        return refuse("profile-unavailable");
      }
      const canonicalProfileId = original.profileId;
      const identity = await prepareUserProfileIdentity(canonicalProfileId);
      try {
        await assertSignInRemains(
          identity,
          session?.context ?? { getRuntimeConfig: captureConfig },
          undefined,
        );
      } catch (error) {
        if (error instanceof OperatorRefusalError) {
          return refuse("session-access");
        }
        throw error;
      } finally {
        identity.release();
      }
      assertOwnerCurrent();
      if (session) {
        if (!session.context) {
          throw new Error("Activity summary Gateway context is unavailable");
        }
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
      const cfg = captureConfig();
      let authority = admitted?.authority;
      if (!authority) {
        const assignedRole = original.role || null;
        const githubLogin = original.githubLogin ?? null;
        const source = captureResidentUserProfileAccess(profileId);
        assertOwnerCurrent();
        const profile = source.assertCurrent();
        if (
          profile.id !== canonicalProfileId ||
          (profile.role || null) !== assignedRole ||
          (profile.githubLogin ?? null) !== githubLogin
        ) {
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
    release(this: void) {
      active = false;
      admitted?.release();
      catalog?.release();
    },
  };
}
