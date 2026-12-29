import { describe, expect, it } from "vitest";
import {
  continueAuthProfileAuthorization,
  replaceAuthProfileAuthorization,
} from "./authorization-lifetime.js";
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
  it.each([
    ["a renewed token", continueAuthProfileAuthorization(login(0), login(1)), "settled"],
    ["a new authorization", replaceAuthProfileAuthorization(login(1)), undefined],
  ])("classifies %s of the same account", (_label, credential, oauthRenewal) => {
    const profiles = { [profileId]: credential };
    const { publication } = prepareAuthProfileStoreMutation({
      existingRaw: {
        version: 1,
        profiles: { [profileId]: login(0) },
        authorizationLifetimes: { [profileId]: "00000000-0000-4000-8000-000000000001" },
      },
      existingState: undefined,
      store: { version: 1, profiles },
      selectionProfiles: profiles,
    });
    expect(publication).toMatchObject({ credentialsChanged: true, profileIds: [profileId] });
    expect(publication.oauthRenewal).toBe(oauthRenewal);
  });
});
