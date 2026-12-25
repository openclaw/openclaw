import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GatewayOperatorAccessDeniedError } from "./operator-access-policy.js";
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

it("refuses an automation once the access policy revokes its owner without configured roles", async () => {
  await withOpenClawTestState({ scenario: "empty" }, async () => {
    const { id: profileId } = ensureProfileForEmail("policy-schedule@example.test");
    const owner = ensureGatewayOwnerProfile("Local owner");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    let revoked = false;
    const signal = new AbortController().signal;
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ id: "access" }));
    registry.gatewayAccessPolicies.push({
      pluginId: "access",
      source: "fixture",
      policy: {
        authorize: () => {
          if (revoked) {
            throw new GatewayOperatorAccessDeniedError("grant-revoked");
          }
          return { grantId: "grant", signal, assertCurrent() {} };
        },
      },
    });
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(registry, null, "default");
    try {
      const admit = (id: string, config: OpenClawConfig = {}) =>
        admitScheduledRequesterGrant(config, "main", { kind: "profile", profileId: id });
      expect((await admit(profileId))?.grant.owner).toBe(true);
      revoked = true;
      await expect(admit(profileId)).rejects.toThrow(GatewayOperatorAccessDeniedError);
      expect((await admit(owner.id))?.grant.owner).toBe(true);
      const identityScopes = { "other@example.test": ["operator.read" as const] };
      expect((await admit(owner.id, { gateway: { auth: { identityScopes } } }))?.grant.owner).toBe(
        true,
      );
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  });
});
