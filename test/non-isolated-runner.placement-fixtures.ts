import path from "node:path";

export function placementAdmissionFixtureFiles(repoRoot: string): Record<string, string> {
  const source = (name: string) => JSON.stringify(path.join(repoRoot, "src", name));
  const shared = `
import path from "node:path";
import { expect, it } from "vitest";
import { installSessionPlacementAdmissionProvider, withSessionPlacementTurnAdmission } from ${source("agents/session-placement-admission.ts")};
import { setRuntimeConfigSnapshot } from ${source("config/runtime-snapshot.ts")};
import { openOpenClawStateDatabase } from ${source("state/openclaw-state-db.ts")};
import { createWorkerSessionPlacementStore } from ${source("gateway/worker-environments/placement-store.ts")};
import { createLauncher } from ${source("gateway/worker-environments/worker-turn-launcher-flow.test-support.ts")};
setRuntimeConfigSnapshot({});
const key = Symbol.for("fixture.placementGateway");
const placements = createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase({
  path: path.join(import.meta.dirname, path.basename(import.meta.filename) + ".sqlite"),
}) });
const install = () => installSessionPlacementAdmissionProvider(createLauncher({ placements }));
const identity = { sessionId: "local-session", sessionKey: "agent:main:local-session", agentId: "main" };
const turn = (runId, task) => withSessionPlacementTurnAdmission({ ...identity, runId }, {
  ...identity, runId, sessionPersistence: "detached", sessionFile: identity.sessionKey,
  workspaceDir: import.meta.dirname, prompt: "fixture", timeoutMs: 1000,
}, task);
const result = { meta: { durationMs: 1 } };
`;
  return {
    "10-placement-a-timeout.test.ts": `${shared}
it("times out before the Gateway releases its placement provider", async () => {
  const uninstall = install();
  const gate = Promise.withResolvers<void>();
  const done = gate.promise.finally(uninstall);
  Reflect.set(globalThis, key, { placements, finish: () => { gate.resolve(); return done; } });
  await done;
}, 50);
`,
    "10-placement-b-successor.test.ts": `${shared}
it("admits standalone and new Gateway turns after the previous fixture times out", async () => {
  const old = Reflect.get(globalThis, key);
  try {
    const claim = { ...identity, runId: "cold", claimId: "cold", owner: { kind: "local" } };
    await expect(old.placements.claimTurn(claim)).rejects.toThrow("OpenClaw state database read admission changed");
    await expect(turn("standalone", async () => result)).resolves.toEqual(result);
    const uninstall = install();
    try {
      await old.finish();
      await turn("replacement", async () => {
        expect((await placements.getAsync(identity.sessionId))?.turnClaim?.runId).toBe("replacement");
        return result;
      });
      expect((await placements.getAsync(identity.sessionId))?.turnClaim).toBeNull();
    } finally {
      uninstall();
    }
  } finally {
    await old.finish();
    Reflect.deleteProperty(globalThis, key);
  }
});
`,
  };
}
