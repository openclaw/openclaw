import { describe, expect, it } from "vitest";
import type { CodexDynamicToolRuntimeResponse } from "./dynamic-tool-response-state.js";
import { resolveCodexToolResultSourceReply } from "./dynamic-tool-source-reply.js";

function resolveYieldTermination(status: string): boolean | undefined {
  const response: CodexDynamicToolRuntimeResponse = { contentItems: [], success: true };
  const result = { content: [], details: { status } };
  resolveCodexToolResultSourceReply({
    canDeliverSourceReply: true,
    toolName: "sessions_yield",
    call: { callId: "call-1", turnId: "turn-1" },
    resultIsError: false,
    rawResult: result,
    result,
    deliveredSourceReply: false,
    executedArgs: {},
    runId: "run-1",
    response,
  });
  return response.terminate;
}

describe("resolveCodexToolResultSourceReply for sessions_yield", () => {
  it("ends the Codex turn only when the yield was accepted", () => {
    expect(resolveYieldTermination("yielded")).toBe(true);
    expect(resolveYieldTermination("acknowledgment_required")).toBeUndefined();
  });
});
