import { expect, it } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { waitForAgentInputAdmission } from "./agent-database-preparation-context.js";
import { createAgentDatabaseStartupObservation } from "./agent-database-startup-observation.js";

it("retires deferred restart recovery even if the waiting send disconnects", async ({ signal }) => {
  const owner = createAgentDatabaseStartupObservation(new Map(), signal);
  const sessionKey = "agent:main:recovering";
  const started = createDeferred();
  const replay = createDeferred();
  const deferred = new Map<string, () => Promise<void>>();
  deferred.set(sessionKey, async () => {
    started.resolve();
    await replay.promise;
    deferred.delete(sessionKey);
  });
  owner.registerInputRecovery("main", {
    sessions: new Map([[sessionKey, Promise.resolve()]]),
    completion: Promise.resolve(),
    deferred,
  });

  const caller = new AbortController();
  const send = owner.waitForAgentPreparation("main", {
    forInput: true,
    sessionKey,
    signal: caller.signal,
  });
  await started.promise;
  caller.abort();
  await expect(send).rejects.toMatchObject({ name: "AbortError" });
  expect(owner.isAgentInputRecoveryPending("main")).toBe(true);

  replay.resolve();
  await nextEventLoopTurn();
  expect(owner.hasPendingAgents).toBe(false);
  expect(
    waitForAgentInputAdmission("main", { owner, cfg: {}, sessionKey: "agent:main:other" }),
  ).toBeUndefined();
});
