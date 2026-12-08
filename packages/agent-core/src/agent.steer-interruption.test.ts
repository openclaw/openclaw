// Agent Core tests cover which steered input ends a run's running tool waits.
import { expect, it } from "vitest";
import { model } from "./agent-loop.test-support.js";
import { Agent } from "./agent.js";
import type { ToolInterruptions } from "./tool-interruption.js";

function runningWait() {
  const agent = new Agent({
    initialState: { model },
    streamFn: async () => {
      throw new Error("no request in this test");
    },
  });
  const interruptions = (agent as unknown as { toolInterruptions: ToolInterruptions })
    .toolInterruptions;
  const call = interruptions.register({ id: "call-verify", name: "exec" }, true);
  call.ready(true);
  return { agent, call };
}

const execResult = {
  role: "user" as const,
  content: [{ type: "text" as const, text: "Exec completed (abc12345, code 0, 1s): done" }],
  timestamp: 0,
  provenance: { kind: "internal_system", sourceTool: "exec", runId: "starting-run" },
};

it("keeps a running wait when the run's own background result arrives", () => {
  const { agent, call } = runningWait();
  agent.steer(execResult);
  expect(call.interrupted).toBe(false);
});

it("ends a running wait when a new message arrives, also after a background result", () => {
  const { agent, call } = runningWait();
  agent.steer(execResult);
  agent.steer({ role: "user", content: [{ type: "text", text: "Stop that." }], timestamp: 0 });
  expect(call.interrupted).toBe(true);
});
