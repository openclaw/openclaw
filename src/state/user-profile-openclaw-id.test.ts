import { copyFileSync, existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "./openclaw-state-db.js";
import { readUserProfileAliasesNative } from "./user-profile-list.native.js";
import {
  ensureCanonicalUserProfileForOpenClawIdIdentity as ensureIdentity,
  linkCanonicalOpenClawIdUserProfile as link,
  readOpenClawIdLinkedProfile,
  readOpenClawIdInviteProfiles,
  readOpenClawIdLinksOfProfile,
  readOpenClawIdUserProfiles,
  unlinkCanonicalOpenClawIdUserProfile as unlink,
} from "./user-profile-openclaw-id.js";
import { listProfiles } from "./user-profile-reads.js";
import {
  ensureCanonicalDelegatedUserProfile,
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  ensureCanonicalUserProfileForTailscaleIdentity,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileDisplayName,
  setCanonicalUserProfileRole,
} from "./user-profile-writes.js";
import { useProfileDatabase } from "./user-profiles-fixture.test-support.js";

const { options, hydrate } = useProfileDatabase("user-profile-openclaw-id-");

it("keys profiles by exact OCID, without email merging, aliases, or inherited roles", async () => {
  const emailOwner = await ensureCanonicalUserProfileForEmail("shared@example.test", options);
  await setCanonicalUserProfileRole(emailOwner.id, "admin", options);
  const first = await ensureIdentity(
    { accountId: "Account-A", name: "First", email: "shared@example.test" },
    options,
  );
  const second = await ensureIdentity(
    { accountId: "Account-B", email: "shared@example.test" },
    options,
  );
  const caseDistinct = await ensureIdentity({ accountId: "account-a" }, options);
  const tailscale = await ensureCanonicalUserProfileForTailscaleIdentity(
    { login: "Account-A@openclaw-id" },
    options,
  );
  expect(new Set([emailOwner.id, first.id, second.id, caseDistinct.id, tailscale.id]).size).toBe(5);
  expect(await ensureIdentity({ accountId: "Account-A" }, options)).toEqual(first);
  await hydrate();
  const roster = await listProfiles(options);
  for (const profile of [first, second, caseDistinct]) {
    expect(roster.find(({ id }) => id === profile.id)).toMatchObject({
      emails: [],
      githubIdentity: null,
    });
    expect(roster.find(({ id }) => id === profile.id)?.role).toBeUndefined();
  }
  expect(await ensureCanonicalUserProfileForEmail("shared@example.test", options)).toMatchObject({
    id: emailOwner.id,
    role: "admin",
  });
});

it("persists bounded display metadata, preserves user edits, and adopts only empty names", async () => {
  const first = await ensureIdentity(
    { accountId: "saved", name: " Provider Name ", email: " Person@Example.test " },
    options,
  );
  expect(first.displayName).toBe("Provider Name");
  await setCanonicalUserProfileDisplayName(first.id, "My Name", options);
  await ensureIdentity(
    { accountId: "saved", name: "Replacement", email: "updated@example.test" },
    options,
  );
  await ensureIdentity({ accountId: "saved" }, options);
  const limited = await ensureIdentity(
    {
      accountId: "bounded",
      name: ` ${"n".repeat(255)}😀tail `,
      email: ` ${"e".repeat(255)}😀@example.test `,
    },
    options,
  );
  expect(limited.displayName).toBe("n".repeat(255));
  await closeOpenClawStateDatabaseAsync();
  expect(await readOpenClawIdUserProfiles(["saved", "bounded"], options)).toEqual({
    saved: { id: first.id, displayName: "My Name", email: "updated@example.test" },
    bounded: { id: limited.id, displayName: "n".repeat(255), email: "e".repeat(255) },
  });
  await setCanonicalUserProfileDisplayName(first.id, null, options);
  expect(
    await ensureIdentity({ accountId: "saved", name: " Adopted ", email: null }, options),
  ).toMatchObject({ id: first.id, displayName: "Adopted" });
  expect(await readOpenClawIdUserProfiles(["saved"], options)).toEqual({
    saved: { id: first.id, displayName: "Adopted", email: null },
  });
});

it("does not create state on reads and preserves explicit profile merges", async () => {
  expect(await readOpenClawIdInviteProfiles(options)).toEqual([]);
  expect(await readOpenClawIdUserProfiles(["unknown"], options)).toEqual({});
  expect(await readOpenClawIdUserProfiles([], options)).toEqual({});
  expect(existsSync(options.path)).toBe(false);
  const source = await ensureIdentity(
    { accountId: "source", name: "Source", email: "source@example.test" },
    options,
  );
  const target = await ensureIdentity({ accountId: "target", name: "Target" }, options);
  await mergeCanonicalUserProfiles(source.id, target.id, options);
  expect(await ensureIdentity({ accountId: "source", name: "Reported" }, options)).toMatchObject({
    id: target.id,
    displayName: "Target",
  });
  expect(await readOpenClawIdUserProfiles(["source", "target", "unknown"], options)).toEqual({
    source: { id: target.id, displayName: "Target", email: "source@example.test" },
    target: { id: target.id, displayName: "Target", email: null },
  });
});

it("links one OCID account to one personal profile, carried by merge and removed by unlink", async () => {
  const person = await ensureCanonicalUserProfileForTailscaleIdentity(
    { login: "josh@example.test", name: "Josh" },
    options,
  );
  const other = await ensureCanonicalUserProfileForEmail("other@example.test", options);
  const owner = await ensureCanonicalGatewayOwnerProfile("Owner", options);
  await ensureCanonicalDelegatedUserProfile(
    { authority: "oce", subject: `oce:v1:${"a".repeat(64)}` },
    options,
  );
  expect((await readOpenClawIdInviteProfiles(options)).map(({ id }) => id).toSorted()).toEqual(
    [person.id, other.id].toSorted(),
  );
  expect(
    await link({ profileId: "deleted-profile", accountId: "acct-missing", email: null }, options),
  ).toEqual({ ok: false, code: "profile_changed" });
  expect(await readOpenClawIdLinkedProfile("acct-josh", options)).toBeNull();

  expect(
    await link({ profileId: person.id, accountId: "acct-josh", email: "josh@id.test" }, options),
  ).toEqual({ ok: true });
  // Idempotent for the same profile; refused for another profile.
  expect(
    await link({ profileId: person.id, accountId: "acct-josh", email: null }, options),
  ).toEqual({ ok: true });
  expect(await link({ profileId: other.id, accountId: "acct-josh", email: null }, options)).toEqual(
    { ok: false, code: "linked_elsewhere" },
  );
  expect(
    await link({ profileId: owner.id, accountId: "acct-owner", email: null }, options),
  ).toEqual({ ok: false, code: "owner_profile" });
  // A member profile created for an account holds it: linking that account elsewhere is refused.
  await ensureIdentity({ accountId: "acct-member" }, options);
  expect(
    await link({ profileId: other.id, accountId: "acct-member", email: null }, options),
  ).toEqual({ ok: false, code: "linked_elsewhere" });

  expect(await readOpenClawIdLinkedProfile("acct-josh", options)).toMatchObject({
    profileId: person.id,
  });
  expect(await readOpenClawIdLinksOfProfile(person.id, options)).toEqual([
    { accountId: "acct-josh", email: "josh@id.test" },
  ]);
  expect((await readOpenClawIdInviteProfiles(options)).map(({ id }) => id)).toEqual([other.id]);
  // Membership-style ensure reuses the linked profile rather than creating another.
  expect((await ensureIdentity({ accountId: "acct-josh" }, options)).id).toBe(person.id);

  // A linked profile takes no second account by linking.
  expect(
    await link({ profileId: person.id, accountId: "acct-other", email: null }, options),
  ).toEqual({ ok: false, code: "profile_linked" });

  // Merging linked profiles keeps every account; status lists them and unlink removes them all.
  await link({ profileId: other.id, accountId: "acct-second", email: "second@id.test" }, options);
  await mergeCanonicalUserProfiles(person.id, other.id, options);
  expect(
    (await readOpenClawIdLinksOfProfile(other.id, options)).map((l) => l.accountId).toSorted(),
  ).toEqual(["acct-josh", "acct-second"]);
  expect(await readOpenClawIdLinkedProfile("acct-josh", options)).toMatchObject({
    profileId: other.id,
  });
  // A link proven for a profile that was merged away meanwhile is not redirected.
  expect(
    await link({ profileId: person.id, accountId: "acct-third", email: null }, options),
  ).toEqual({ ok: false, code: "profile_changed" });
  expect(await unlink({ profileId: other.id }, options)).toEqual({ unlinked: true });
  expect((await readOpenClawIdInviteProfiles(options)).map(({ id }) => id).toSorted()).toEqual(
    [other.id].toSorted(),
  );
  expect(await readOpenClawIdLinkedProfile("acct-josh", options)).toBeNull();
  expect(await unlink({ profileId: other.id }, options)).toEqual({ unlinked: false });
});

it("names a nameless member from the local part of its reported email", async () => {
  const invited = await ensureIdentity(
    { accountId: "invited", email: " Sam.Rivera@Example.test " },
    options,
  );
  expect(invited.displayName).toBe("Sam.Rivera");
  expect(
    (await ensureIdentity({ accountId: "named", name: "Sam", email: "s@example.test" }, options))
      .displayName,
  ).toBe("Sam");
  expect((await ensureIdentity({ accountId: "bare" }, options)).displayName).toBeNull();
  // A profile left nameless is named from its stored email on the member's next sign-in.
  await setCanonicalUserProfileDisplayName(invited.id, null, options);
  expect(await ensureIdentity({ accountId: "invited" }, options)).toMatchObject({
    id: invited.id,
    displayName: "Sam.Rivera",
  });
  await setCanonicalUserProfileDisplayName(invited.id, "Chosen", options);
  expect(
    (await ensureIdentity({ accountId: "invited", email: "other@example.test" }, options))
      .displayName,
  ).toBe("Chosen");
});

it("reads older databases whose user_profile_identities lacks verified_email_json", async () => {
  const source = await ensureCanonicalUserProfileForEmail("source-v42@example.test", options);
  const target = await ensureIdentity(
    { accountId: "legacy-acct", name: "Legacy User", email: "legacy@example.test" },
    options,
  );
  await setCanonicalUserProfileRole(target.id, "member", options);
  await mergeCanonicalUserProfiles(source.id, target.id, options);
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  renameSync(options.path, `${options.path}.seed`);
  copyFileSync(`${options.path}.seed`, options.path);

  const raw = new DatabaseSync(options.path);
  const version = raw.prepare("PRAGMA user_version").get();
  try {
    raw.exec("ALTER TABLE user_profile_identities DROP COLUMN verified_email_json");
    expect(tableHasColumn(raw, "user_profile_identities", "verified_email_json")).toBe(false);
  } finally {
    raw.close();
  }

  expect([...readUserProfileAliasesNative(target.id, options)].toSorted()).toEqual(
    [source.id, target.id].toSorted(),
  );
  expect(await readOpenClawIdLinksOfProfile(target.id, options)).toEqual([
    { accountId: "legacy-acct", email: null },
  ]);
  expect(await readOpenClawIdUserProfiles(["legacy-acct"], options)).toEqual({
    "legacy-acct": { id: target.id, displayName: "Legacy User", email: null },
  });

  await closeOpenClawStateDatabaseAsync();
  const afterReads = new DatabaseSync(options.path, { readOnly: true });
  try {
    expect(afterReads.prepare("PRAGMA user_version").get()).toEqual(version);
    expect(tableHasColumn(afterReads, "user_profile_identities", "verified_email_json")).toBe(
      false,
    );
  } finally {
    afterReads.close();
  }
});
