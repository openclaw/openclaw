import { randomUUID } from "node:crypto";
import { copyFile, rename } from "node:fs/promises";
import { expect, it } from "vitest";
import { listSecretStoreEntries, readSecretStoreValue } from "../secrets/store/secret-store.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { readUserGitHubConnectionAsync } from "./user-github-connections.js";
import {
  prepareGitHubPreviewConnection,
  type GitHubPreviewConnection,
} from "./user-github-preview-connections.js";
import {
  ensureCanonicalUserProfileForEmail,
  mergeCanonicalUserProfiles,
} from "./user-profile-writes.js";
import { useProfileState } from "./user-profiles-fixture.test-support.js";

useProfileState();

function grant(label: string): GitHubPreviewConnection {
  return {
    clientId: "Iv23syntheticPreviewApp",
    generation: randomUUID(),
    accountId: 42,
    login: "preview-user",
    accessToken: `synthetic-preview-access-${label}`,
    refreshToken: `synthetic-preview-refresh-${label}`,
    accessExpiresAtMs: 1_900_000_000_000,
    refreshExpiresAtMs: 1_910_000_000_000,
  };
}

it("persists only the winning generation and retires prepared grants on settled writes", async () => {
  const { id: owner } = await ensureCanonicalUserProfileForEmail("viewer@example.test");
  const empty = await prepareGitHubPreviewConnection(owner);
  expect(empty.read()).toBeUndefined();
  const initial = grant("initial");
  expect(await empty.write(undefined, initial)).toBe(true);
  expect(() => empty.read()).toThrow("GitHub preview connection changed");

  const prepared = await prepareGitHubPreviewConnection(owner);
  expect(prepared.read()).toEqual(initial);
  expect(prepared.sourceIdentity).toBe(empty.sourceIdentity);
  const [first, second] = [grant("first"), grant("second")];
  const [firstWon, secondWon] = await Promise.all([
    prepared.write(initial.generation, first),
    prepared.write(initial.generation, second),
  ]);
  expect([firstWon, secondWon].filter(Boolean)).toHaveLength(1);
  expect(() => prepared.read()).toThrow("GitHub preview connection changed");
  const winner = firstWon ? first : second;
  const beforeRefresh = await prepareGitHubPreviewConnection(owner);
  expect(beforeRefresh.read()).toEqual(winner);
  const refreshed = { ...grant("refreshed"), generation: winner.generation };
  expect(await beforeRefresh.write(winner.generation, refreshed)).toBe(true);
  expect(() => beforeRefresh.read()).toThrow("GitHub preview connection changed");

  await closeOpenClawStateDatabaseAsync();
  const reopened = await prepareGitHubPreviewConnection(owner);
  expect(reopened.read()).toEqual(refreshed);
  expect(await reopened.write(initial.generation, undefined)).toBe(false);
  expect(reopened.read()).toEqual(refreshed);
  expect(await reopened.write(winner.generation, undefined)).toBe(true);
  expect(() => reopened.read()).toThrow("GitHub preview connection changed");
  expect(await reopened.write(winner.generation, grant("late"))).toBe(false);
  expect((await prepareGitHubPreviewConnection(owner)).read()).toBeUndefined();
});

it("does not settle a prepared consent or refresh into a replacement database", async () => {
  const { id: consentOwner } = await ensureCanonicalUserProfileForEmail("consent@example.test");
  const { id: refreshOwner } = await ensureCanonicalUserProfileForEmail("refresh@example.test");
  const initial = grant("original");
  const emptyRefresh = await prepareGitHubPreviewConnection(refreshOwner);
  expect(await emptyRefresh.write(undefined, initial)).toBe(true);
  const consent = await prepareGitHubPreviewConnection(consentOwner);
  const refresh = await prepareGitHubPreviewConnection(refreshOwner);
  expect(consent.read()).toBeUndefined();
  expect(refresh.read()).toEqual(initial);
  expect(consent.sourceIdentity).toBe(refresh.sourceIdentity);

  await closeOpenClawStateDatabaseAsync();
  const path = resolveOpenClawStateSqlitePath();
  const archived = `${path}.archived`;
  await rename(path, archived);
  await copyFile(archived, path);

  const replacementConsent = await prepareGitHubPreviewConnection(consentOwner);
  const replacementRefresh = await prepareGitHubPreviewConnection(refreshOwner);
  expect(replacementConsent.sourceIdentity).not.toBe(consent.sourceIdentity);
  expect(replacementConsent.sourceIdentity).toBe(replacementRefresh.sourceIdentity);
  expect(replacementConsent.read()).toBeUndefined();
  expect(replacementRefresh.read()).toEqual(initial);
  await expect(consent.write(undefined, grant("late-consent"))).rejects.toThrow(/admission/i);
  await expect(
    refresh.write(initial.generation, { ...grant("late-refresh"), generation: initial.generation }),
  ).rejects.toThrow(/admission/i);
  expect((await prepareGitHubPreviewConnection(consentOwner)).read()).toBeUndefined();
  expect((await prepareGitHubPreviewConnection(refreshOwner)).read()).toEqual(initial);
});

it("keeps preview grants private and retires the source without changing the target grant", async () => {
  const { id: source } = await ensureCanonicalUserProfileForEmail("source@example.test");
  const { id: target } = await ensureCanonicalUserProfileForEmail("target@example.test");
  const sourceGrant = grant("source");
  const targetGrant = grant("target");
  expect(await (await prepareGitHubPreviewConnection(source)).write(undefined, sourceGrant)).toBe(
    true,
  );
  expect(await (await prepareGitHubPreviewConnection(target)).write(undefined, targetGrant)).toBe(
    true,
  );
  expect(await readUserGitHubConnectionAsync(source)).toBeUndefined();
  const scope = { kind: "team" } as const;
  expect(await listSecretStoreEntries({ scope })).toEqual([]);
  expect(await readSecretStoreValue({ scope, name: "github-preview-connection" })).toMatchObject({
    ok: false,
    error: { code: "SECRET_STORE_INVALID_NAME" },
  });

  const sourceRead = await prepareGitHubPreviewConnection(source);
  const targetRead = await prepareGitHubPreviewConnection(target);
  await mergeCanonicalUserProfiles(source, target);
  expect(() => sourceRead.read()).toThrow("GitHub preview connection changed");
  expect(targetRead.read()).toEqual(targetGrant);
  await expect(prepareGitHubPreviewConnection(source)).rejects.toThrow("owner changed");
  expect(await sourceRead.write(undefined, grant("retired"))).toBe(false);
  expect((await prepareGitHubPreviewConnection(target)).read()).toEqual(targetGrant);
  expect(
    openOpenClawStateDatabase()
      .db.prepare(
        "SELECT 1 FROM secret_store_entries WHERE scope_kind = 'identity' AND scope_id = ? AND name = 'github-preview-connection'",
      )
      .get(source),
  ).toBeUndefined();
});
