import { afterEach, it } from "vitest";
import { recordPersistedContextEngineQuarantine } from "../context-engine/quarantine-health.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { installGatewayTestHooks } from "./test-helpers.server.js";

let lateRead = false;
afterEach(() => {
  if (lateRead) {
    lateRead = false;
    captureOpenClawStateWorkerContext();
  }
});
installGatewayTestHooks({ scope: "suite", prepareServer: false });

const quarantine = (engineId: string) =>
  recordPersistedContextEngineQuarantine({
    engineId,
    operation: "resolve",
    reason: "fixture",
    failedAt: new Date(1),
  });

it("leaves a late reader admitted after the case closes its state", async () => {
  await quarantine("state-reset-first");
  lateRead = true;
});

it("creates the next case's state database through a worker binding", async () => {
  await quarantine("state-reset-second");
});
