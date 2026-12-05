import { expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { prepareCorePluginStateReplacement } from "../plugin-state/plugin-state-store.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { listProfiles } from "./user-profile-reads.js";
import {
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  setCanonicalUserProfileRole,
  setCanonicalUserProfileRolesWithCoreState,
} from "./user-profile-writes.js";
import { useProfileState } from "./user-profiles-fixture.test-support.js";

useProfileState();

const openMembership = () =>
  prepareCorePluginStateReplacement<{ role: string }>({
    ownerId: "core:test-membership-commit",
    namespace: "members",
    retention: "retained",
  });
const membership = (role: string) => new Map([["members", { role }]]);

it("commits member roles and their namespace together, including import and independent profile roles", async () => {
  const accountId = "membership-account";
  const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId });
  await setCanonicalUserProfileRole(profile.id, "operator");
  await openMembership().replace(membership("operator"));
  const changed = vi.fn();
  const commit = (role: string, onlyIfUnassigned = false) =>
    setCanonicalUserProfileRolesWithCoreState(
      openMembership().prepare(membership(role)),
      [
        {
          accountId,
          profileId: profile.id,
          role,
          onlyIfUnassigned,
        },
      ],
      { onRoleCommitted: changed },
    );
  const read = async () => ({
    profile: (await listProfiles()).find(({ id }) => id === profile.id)?.role,
    membership: (await openMembership().entries()).find(({ key }) => key === "members")?.value.role,
  });

  // Reject a later namespace write after the profile UPDATE has executed in SQL.
  const { db } = openOpenClawStateDatabase();
  withEngineStoreAdmission(() =>
    db.exec(`CREATE TRIGGER refuse_membership_commit
    BEFORE INSERT ON plugin_state_entries
    WHEN NEW.plugin_id = 'core:test-membership-commit' AND NEW.entry_key = 'members'
    BEGIN SELECT RAISE(ABORT, 'fixture membership refusal'); END;`),
  );
  try {
    await expect(commit("viewer")).rejects.toThrow("Failed to replace plugin state namespace");
  } finally {
    withEngineStoreAdmission(() => db.exec("DROP TRIGGER refuse_membership_commit"));
  }
  expect(await read()).toEqual({ profile: "operator", membership: "operator" });
  expect(changed).not.toHaveBeenCalled();
  await closeOpenClawStateDatabaseAsync();

  await commit("viewer");
  expect(await read()).toEqual({ profile: "viewer", membership: "viewer" });
  expect(changed).toHaveBeenCalledExactlyOnceWith({
    profileId: profile.id,
    previousRole: "operator",
    role: "viewer",
  });
  await closeOpenClawStateDatabaseAsync();
  expect(await read()).toEqual({ profile: "viewer", membership: "viewer" });

  changed.mockClear();
  await commit("viewer");
  expect(changed).toHaveBeenCalledExactlyOnceWith({
    profileId: profile.id,
    previousRole: "viewer",
    role: "viewer",
  });

  await setCanonicalUserProfileRole(profile.id, "admin");
  changed.mockClear();
  await commit("viewer", true);
  expect(await read()).toEqual({ profile: "admin", membership: "viewer" });
  expect(changed).not.toHaveBeenCalled();
});
