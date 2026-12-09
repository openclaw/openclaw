import { expect, it } from "vitest";
import {
  captureRequesterOrigin,
  decodeConversationRestrictionFacts,
  decodeRequesterOrigin,
  mergeConversationRestrictionFacts,
  requesterCreatorProfileId,
  resolveRequesterPrincipalKey,
} from "./requester-origin.js";

it.each(["causal-human", null, undefined])(
  "round trips causal attribution without changing selected-user authority (%s)",
  (causal) => {
    const origin = captureRequesterOrigin({
      sessionKey: "agent:main:child",
      operatorProfileId: "selected-user",
      delegatedCreatorProfileId: causal,
    });
    const serialized = JSON.stringify(origin);
    const reopened = decodeRequesterOrigin(JSON.parse(serialized));
    expect(reopened).toEqual(origin);
    expect(requesterCreatorProfileId(reopened)).toBe(
      causal === undefined ? "selected-user" : (causal ?? undefined),
    );
    expect(resolveRequesterPrincipalKey({ requesterOrigin: reopened })).toBe(
      JSON.stringify(["operator", "selected-user"]),
    );
  },
);
it("rejects malformed causal attribution rather than inventing a human", () => {
  expect(
    decodeRequesterOrigin({
      sessionKey: "agent:main:child",
      operatorProfileId: "selected-user",
      delegatedCreatorProfileId: 7,
    }),
  ).toBeUndefined();
  expect(
    requesterCreatorProfileId(captureRequesterOrigin({ sessionKey: "agent:main:system" })),
  ).toBeUndefined();
});

it("retains restriction-only conversation facts without changing the authenticated principal", () => {
  const facts = decodeConversationRestrictionFacts([
    {
      messageProvider: "discord",
      accountId: "work",
      groupId: "thread",
      groupSpace: "guild",
      groupIsThread: true,
      parentGroupId: "parent",
      parentGroupChannel: "#ops",
    },
  ]);
  const origin = captureRequesterOrigin({
    sessionKey: "agent:main:discord:direct:alice",
    operatorProfileId: "alice",
    conversationRestrictions: mergeConversationRestrictionFacts(facts, facts),
  });
  const serialized = JSON.stringify(origin);
  const reopened = decodeRequesterOrigin(JSON.parse(serialized));
  expect(reopened?.conversationRestrictions).toEqual(facts);
  expect(reopened?.conversationRestrictions).toHaveLength(1);
  expect(resolveRequesterPrincipalKey({ requesterOrigin: reopened })).toBe(
    JSON.stringify(["operator", "alice"]),
  );
  expect(Object.isFrozen(facts)).toBe(true);
  expect(Object.isFrozen(facts?.[0])).toBe(true);
});

it("refuses principal fields and malformed selectors in private restriction facts", () => {
  const valid = { messageProvider: "discord", groupId: "channel" };
  for (const facts of [
    [{ ...valid, operatorProfileId: "admin" }],
    [{ ...valid, senderId: "admin" }],
    [{ ...valid, groupIsThread: "true" }],
    [{ ...valid, groupId: "x".repeat(1025) }],
    Array.from({ length: 17 }, () => valid),
  ]) {
    expect(() => decodeConversationRestrictionFacts(facts)).toThrow();
    expect(
      decodeRequesterOrigin({ sessionKey: "agent:main:main", conversationRestrictions: facts }),
    ).toBeUndefined();
  }
});
