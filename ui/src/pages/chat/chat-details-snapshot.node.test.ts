import { describe, expect, it } from "vitest";
import { resolveDetailsSession } from "./chat-details-snapshot.ts";

describe("Details session hydration", () => {
  const selectedSession = { key: "agent:main:details", kind: "direct" as const };
  const cachedDetails = {
    locale: "en",
    session: {
      createdActor: { type: "human" as const, label: "Saved actor" },
      participantCount: 2,
    },
  };

  it("uses the current header facts instead of stale cached facts during loading", () => {
    const fresh = {
      ...selectedSession,
      createdActor: { type: "human" as const, label: "Current actor" },
      participantCount: 0,
    };
    expect(resolveDetailsSession({ selectedSession: fresh, cachedDetails })).toEqual(fresh);
  });

  it("shows cached facts only while the selected session is still loading", () => {
    expect(resolveDetailsSession({ selectedSession, cachedDetails })).toMatchObject(
      cachedDetails.session,
    );
    expect(resolveDetailsSession({ selectedSession, cachedDetails, sessionFactsReady: true })).toBe(
      selectedSession,
    );
    expect(resolveDetailsSession({ cachedDetails })).toBeUndefined();
  });
});
