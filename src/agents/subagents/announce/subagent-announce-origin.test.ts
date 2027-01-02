import { describe, expect, it } from "vitest";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import {
  resolveAnnounceOrigin,
  resolveGeneratedMediaSessionDeliveryRoute,
  resolveSubagentCompletionOrigin,
} from "./subagent-announce-origin.js";

it("uses the session's stored chat when the requester origin holds a session key (#203484)", () => {
  const chat = { channel: "telegram", to: "telegram:12345" };
  const entry = { delivery: normalizeSessionDeliveryState({ context: chat }) };
  expect(resolveAnnounceOrigin(entry, { channel: "telegram", to: "agent:main:build" })).toEqual(
    chat,
  );
});

describe("a session key stored as the target", () => {
  const stored = { channel: "telegram", to: "agent:main:build", threadId: "7" };
  const completion = {
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:build",
    expectsCompletionMessage: true,
  };

  it("is dropped for a helper's result", async () => {
    expect(
      await resolveSubagentCompletionOrigin({ ...completion, requesterOrigin: stored }),
    ).toEqual({ channel: "telegram" });
  });

  it("is dropped for generated media", () => {
    expect(
      resolveGeneratedMediaSessionDeliveryRoute({
        sessionKey: "agent:main:build",
        directOrigin: stored,
        requesterSessionOrigin: stored,
        completionDirectOrigin: stored,
      }),
    ).toMatchObject({
      route: { channel: "webchat", to: "agent:main:build" },
      deliveryContext: { channel: "telegram" },
    });
  });

  it("stays on an internal route", async () => {
    const requesterOrigin = { channel: "webchat", to: "agent:main:build" };
    expect(await resolveSubagentCompletionOrigin({ ...completion, requesterOrigin })).toEqual(
      requesterOrigin,
    );
  });
});
