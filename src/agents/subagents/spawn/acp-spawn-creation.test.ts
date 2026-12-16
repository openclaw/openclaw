import { expect, it } from "vitest";
import { prepareAcpSpawnCreation } from "./acp-spawn-creation.js";

const prepare = (privateSession?: true) =>
  prepareAcpSpawnCreation({
    cfg: {},
    parentEntry: {
      sessionId: "parent",
      updatedAt: 1,
      ...(privateSession ? { privateSession } : {}),
    },
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:private:parent",
    expectedParentSessionId: "parent",
  });

it("seals an ACP child spawned from a private session as private", () => {
  expect(prepare(true).parentPatch.privateSession).toBe(true);
});

it("leaves an ACP child of a normal session unsealed", () => {
  expect(prepare().parentPatch).not.toHaveProperty("privateSession");
});
