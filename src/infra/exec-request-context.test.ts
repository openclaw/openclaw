import { expect, it } from "vitest";
import {
  activeExecRequestOwners,
  bindExecRequestSessionTarget,
  captureExecRequestOwners,
  withExecRequestTurn,
} from "./exec-request-context.js";

it("refines only the active request's physical session without replacing its owner", async () => {
  const logical = { runId: "selected", agentId: "work", sessionKey: "agent:work:selected" };
  const target = { ...logical, storePath: "selected/sessions.json", sessionId: "incarnation" };
  const unrelated = { ...target, runId: "other", sessionKey: "agent:work:other" };
  await withExecRequestTurn({ identity: unrelated }, async () => {
    const other = captureExecRequestOwners(unrelated)?.[0];
    await withExecRequestTurn({ identity: logical }, async () => {
      const owner = captureExecRequestOwners(logical)?.[0];
      expect(owner).toBeDefined();
      bindExecRequestSessionTarget(target);
      expect(captureExecRequestOwners(target)?.[0]).toBe(owner);
      expect(activeExecRequestOwners(target, () => true)).toEqual([owner]);
      expect(owner?.identity).toEqual(target);
      expect(() =>
        bindExecRequestSessionTarget({ ...target, storePath: "other/sessions.json" }),
      ).toThrow("physical session changed");
      expect(() => bindExecRequestSessionTarget({ ...target, sessionId: "replacement" })).toThrow(
        "physical session changed",
      );
      expect(other?.identity).toEqual(unrelated);
      expect(activeExecRequestOwners(unrelated, () => true)).toEqual([other]);
    });
  });
});
