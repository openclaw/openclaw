import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  type UsersListParams,
  type UsersSetRoleParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { isRestrictedSessionGuest } from "../../shared/operator-scope-compat.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import {
  readUserProfileSnapshot,
  prepareUserProfileCatalog,
} from "../../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { listProfiles } from "../../state/user-profiles.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { operatorRoleSubject } from "../operator-role-enforcement.js";
import {
  invalidateOperatorRolePolicy,
  resolveOperatorRoleSelection,
  resolveOperatorRoleSelfLockout,
  roleChangeLosesAccess,
} from "../operator-role-policy.js";
import { holdGatewayPolicyResponse } from "../server/ws-policy-close.js";
import { respondError } from "./response.js";
import { recordRoleAssignmentChange } from "./system-changes.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import {
  prepareUserProfileAdministration,
  resolveUserRoleAssignmentError,
} from "./users-profile-access.js";

export async function handleUsersSetRole(
  options: Omit<GatewayRequestHandlerOptions, "params"> & { params: UsersSetRoleParams },
): Promise<void> {
  const { context, params, respond } = options;
  const { profileId, role } = params;
  const assertCurrent = await prepareUserProfileAdministration(options);
  const target = await prepareUserProfileRoleAuthority(profileId);
  const roleAssignmentError = () =>
    resolveUserRoleAssignmentError(() => context.getRuntimeConfig(), role);
  const assignmentError =
    roleAssignmentError() ??
    resolveOperatorRoleSelfLockout({
      client: options.client,
      config: context.getRuntimeConfig(),
      assignment: { profileId: target?.profileId ?? profileId, role },
    });
  if (assignmentError) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, assignmentError);
    return;
  }
  holdGatewayPolicyResponse(respond);
  let recorded: Promise<void> | undefined;
  const write = setCanonicalUserProfileRole(profileId, role, {
    assertCurrent: () => {
      assertCurrent();
      if (target && !target.isCurrent()) {
        throw new Error("Target profile changed; retry the role assignment.");
      }
      const error = roleAssignmentError();
      if (error) {
        throw new Error(error);
      }
    },
    onCommitted: (canonicalProfileId) => {
      invalidateOperatorRolePolicy(canonicalProfileId, { roleOnly: true });
      context.disconnectClientsForUserProfile?.(canonicalProfileId, { roleOnly: true });
    },
    onRoleChanged: (change) => {
      recorded = recordRoleAssignmentChange(change, options.client, context.logGateway);
      if (roleChangeLosesAccess(context.getRuntimeConfig(), change, target)) {
        recorded = Promise.all([
          recorded,
          stopWorkStartedBy(context, {
            profileId: change.profileId,
            stopReason: "access-reduced",
            automationLosesAccess: (started) =>
              roleChangeLosesAccess(context.getRuntimeConfig(), change, target, undefined, started),
          }),
        ]).then(() => undefined);
      }
    },
  });
  await write.then(
    () => recorded,
    () => recorded,
  );
  respond(true, { profile: await write });
}

export async function listUserProfiles({
  params,
  respond,
  context,
  client,
}: Omit<GatewayRequestHandlerOptions, "params"> & { params: UsersListParams }): Promise<void> {
  const showsInvitePending = hasGatewayClientCap(
    client?.connect?.caps,
    GATEWAY_CLIENT_CAPS.INVITE_PENDING_PROFILES,
  );
  const { githubAccountIds } = params;
  const result =
    githubAccountIds === undefined
      ? { profiles: await listProfiles() }
      : await readUserProfileSnapshot(githubAccountIds);
  const cfg = context.getRuntimeConfig();
  const profilesById = new Map(result.profiles.map((profile) => [profile.id, profile]));
  const catalog = await prepareUserProfileCatalog();
  try {
    respond(true, {
      ...result,
      profiles: result.profiles.map((profile) => {
        const canonical = profilesById.get(profile.mergedInto ?? profile.id) ?? profile;
        if (!showsInvitePending) {
          delete profile.invitePending;
        }
        const selection = resolveOperatorRoleSelection(
          canonical.id,
          canonical.role ?? null,
          cfg,
          canonical.githubIdentity?.host ? null : (canonical.githubIdentity?.login ?? null),
          operatorRoleSubject(catalog.readCurrentIdentity(canonical.id)),
        );
        const role = selection.effectiveRole
          ? cfg.gateway?.roles?.definitions[selection.effectiveRole]
          : undefined;
        return Object.assign(profile, selection, {
          isGuest: role
            ? isRestrictedSessionGuest({ scopes: role.scopes, sessionCap: role.sessions.others })
            : undefined,
        });
      }),
    });
  } finally {
    catalog.release();
  }
}
