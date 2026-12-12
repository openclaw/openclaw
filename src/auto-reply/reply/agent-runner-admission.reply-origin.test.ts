import { expect, it } from "vitest";
import { readRunReplyOrigin } from "./agent-runner-admission.js";

it("records the chat conversation a run's reply goes to", () => {
  expect(
    readRunReplyOrigin({
      OriginatingChannel: "slack",
      AccountId: "work",
      OriginatingTo: "user:U1",
    }),
  ).toEqual({ replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" } });
});

it("records none for a Control UI turn", () => {
  expect(readRunReplyOrigin({ OriginatingChannel: "webchat", Surface: "webchat" })).toEqual({});
  expect(readRunReplyOrigin({ Surface: "webchat" })).toEqual({});
});
