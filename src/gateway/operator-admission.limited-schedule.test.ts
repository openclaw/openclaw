import { expect, it } from "vitest";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";

it("keeps a limited person's automation below owner rights without configured roles", async () => {
  await withOpenClawTestState({ scenario: "empty" }, async () => {
    const { id: profileId } = ensureProfileForEmail("limited-schedule@example.test");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const requester = { kind: "profile", profileId } as const;

    const owner = await admitScheduledRequesterGrant({}, "main", requester);
    expect(owner?.grant.owner).toBe(true);
    expect(owner?.ceiling).toBeUndefined();

    const limited = await admitScheduledRequesterGrant({}, "main", {
      ...requester,
      scopeLimit: ["operator.cron"],
    });
    expect(limited?.grant).toMatchObject({ owner: false, automations: "self", commands: "none" });
    expect(limited?.ceiling).toMatchObject({ profileId, scopes: ["operator.cron"] });
  });
});
