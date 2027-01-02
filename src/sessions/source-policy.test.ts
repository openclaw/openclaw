import { expect, it } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import { captureSourcePolicy, restoreSourcePolicy } from "./source-policy.js";

const SESSION_KEY = "agent:main:dashboard:alice";

const prepareProfiles = useUserProfileCatalogForTest();

const signedIn = (
  profileId: string,
  facts: Partial<AdmittedRunOperatorAuthority> = {},
): AdmittedRunOperatorAuthority => ({
  profileId,
  canonicalIdentity: { profileId },
  scopes: ["operator.write"],
  grant: {
    owner: false,
    automations: "none",
    skillAuthoring: false,
    questionReplace: false,
    commands: "none",
  },
  ...facts,
});

const saved = (messageProvider: string) =>
  structuredClone(
    captureSourcePolicy(
      { settings: { permissionMode: "guarded" } },
      { messageProvider, senderId: "alice-profile", senderName: "Alice" },
    ),
  );

it("restores who sent a message through the web or an app", () => {
  expect(restoreSourcePolicy(saved("webchat"), undefined, SESSION_KEY)).toMatchObject({
    settings: { permissionMode: "guarded" },
    sender: { messageProvider: "webchat", senderId: "alice-profile", senderName: "Alice" },
  });
});

it("does not restore a channel sender whose sign-in is gone", () => {
  expect(restoreSourcePolicy(saved("telegram"), undefined, SESSION_KEY).sender).toBeUndefined();
});

it("allows no tools when the saved limits cannot be read", () => {
  expect(restoreSourcePolicy({ toolsAllow: 1 }, undefined, SESSION_KEY).toolsAllow).toEqual([]);
});

it("allows no tools when nobody signed in and no limits were saved", () => {
  expect(restoreSourcePolicy(undefined, undefined, SESSION_KEY, true).toolsAllow).toEqual([]);
});

it("names the signed-in person when nothing was saved, and only then", () =>
  withOpenClawTestState({}, async () => {
    const { id } = ensureProfileForEmail("bob@example.com");
    await prepareProfiles();
    const bob = signedIn(id);
    const sender = { channelId: "telegram", accountId: "default", senderId: "42" };

    expect(restoreSourcePolicy(undefined, bob, SESSION_KEY)).toEqual({
      toolsAllow: undefined,
      settings: undefined,
      sender: { messageProvider: "webchat", chatType: "direct", senderId: id, senderName: "bob" },
    });
    expect(restoreSourcePolicy(saved("webchat"), bob, SESSION_KEY).sender).toMatchObject({
      senderId: "alice-profile",
    });
    for (const damaged of [null, { toolsAllow: 1 }]) {
      expect(restoreSourcePolicy(damaged, bob, SESSION_KEY)).toMatchObject({
        toolsAllow: [],
        sender: undefined,
      });
    }
    expect(restoreSourcePolicy({ toolsAllow: [] }, bob, SESSION_KEY)).toMatchObject({
      toolsAllow: [],
      sender: undefined,
    });
    expect(
      restoreSourcePolicy(undefined, signedIn(id, { channelOwner: sender }), SESSION_KEY).sender,
    ).toMatchObject({ messageProvider: "telegram", senderId: "42" });
    for (const nobody of [undefined, signedIn(GATEWAY_OWNER_PROFILE_ID)]) {
      expect(restoreSourcePolicy(undefined, nobody, SESSION_KEY).sender).toBeUndefined();
    }
  }));
