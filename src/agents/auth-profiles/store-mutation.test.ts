import { describe, expect, it } from "vitest";
import {
  continueAuthProfileAuthorization,
  replaceAuthProfileAuthorization,
} from "./authorization-lifetime.js";
import { createOAuthRefreshFence } from "./oauth-refresh-marker.js";
import { prepareAuthProfileStoreMutation } from "./store-mutation.js";
import type { OAuthCredential } from "./types.js";

const profileId = "example:primary";
const login = (index: number): OAuthCredential => ({
  type: "oauth",
  provider: "example",
  accountId: "account-1",
  access: `synthetic-access-${index}`,
  refresh: `synthetic-refresh-${index}`,
  expires: 1_900_000_000_000 + index,
});

describe("prepareAuthProfileStoreMutation", () => {
  const keepLocal = { ...login(0), copyToAgents: false };
  const claim = createOAuthRefreshFence({ profileId, credential: keepLocal });
  it.each([
    {
      label: "a renewed token",
      previous: login(0),
      next: () => continueAuthProfileAuthorization(login(0), login(1)),
      oauthRenewal: "settled",
    },
    {
      label: "a refresh claim that omits the copy policy",
      previous: keepLocal,
      next: () => continueAuthProfileAuthorization(keepLocal, claim),
      oauthRenewal: "pending",
    },
    {
      label: "a renewed token that restores the copy policy",
      previous: claim,
      next: () => continueAuthProfileAuthorization(claim, { ...login(1), copyToAgents: false }),
      oauthRenewal: "settled",
    },
    {
      label: "a changed copy policy",
      previous: keepLocal,
      next: () => continueAuthProfileAuthorization(keepLocal, login(1)),
      oauthRenewal: undefined,
    },
    {
      label: "a new authorization",
      previous: login(0),
      next: () => replaceAuthProfileAuthorization(login(1)),
      oauthRenewal: undefined,
    },
    {
      label: "an unexplained new token",
      previous: login(0),
      next: () => login(1),
      oauthRenewal: undefined,
    },
  ])("classifies $label of the same account", ({ previous, next, oauthRenewal }) => {
    for (const metadata of [
      {},
      { authorizationLifetimes: { [profileId]: "00000000-0000-4000-8000-000000000001" } },
    ]) {
      const profiles = { [profileId]: next() };
      const { publication } = prepareAuthProfileStoreMutation({
        existingRaw: { version: 1, profiles: { [profileId]: previous }, ...metadata },
        existingState: undefined,
        store: { version: 1, profiles },
        selectionProfiles: profiles,
      });
      expect(publication).toMatchObject({ credentialsChanged: true, profileIds: [profileId] });
      expect(publication.oauthRenewal).toBe(oauthRenewal);
    }
  });
});
