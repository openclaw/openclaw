import { describe, expect, it, vi } from "vitest";
import * as protocol from "../../../packages/gateway-protocol/src/schema/session-participant.js";
import {
  participantIdentityNamespace,
  readParticipantIdentity,
} from "./session-participant-identity.js";

const invalidIdentity = "Session participant identity is invalid; run openclaw doctor --fix.";

describe("stored participant identity decoding", () => {
  it("decodes canonical profile and agent columns without rechecking the namespace union", () => {
    using check = vi.spyOn(protocol, "isSessionParticipantIdentity");
    for (const type of ["profile", "agent"] as const) {
      const identity = { type, id: " actor " };
      const namespace = participantIdentityNamespace(identity);
      expect(readParticipantIdentity(namespace, identity.id)).toEqual(identity);
    }
    expect(check).not.toHaveBeenCalled();
    for (const type of ["profile", "agent"] as const) {
      expect(() => readParticipantIdentity(JSON.stringify({ type }), "")).toThrow(invalidIdentity);
      expect(() => readParticipantIdentity(JSON.stringify({ type, extra: true }), "actor")).toThrow(
        invalidIdentity,
      );
    }
  });

  it("takes the actor id from its stored column without normalizing it", () => {
    expect(readParticipantIdentity('{"type":"profile","id":"ignored"}', " actor ")).toEqual({
      type: "profile",
      id: " actor ",
    });
  });

  it.each(["null", '{"type":"profile","__proto__":{}}'])(
    "rejects an invalid namespace with the existing repair guidance: %s",
    (namespace) => {
      expect(() => readParticipantIdentity(namespace, "actor-1")).toThrowError(
        new Error(invalidIdentity),
      );
    },
  );
});
