import { expect, it } from "vitest";
import { subagentResultTurn } from "../../subagent-result-fixture.js";
import { respond, userInputs } from "./server.fixtures.test-support.js";
import {
  createMockServerTestHarness,
  outputItems,
  outputText,
  outputToolArgsFromItem,
  outputToolCall,
  outputToolCallId,
} from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();

it.each(["kickoff", "resumed"])(
  "preserves fanout synthesis in the %s native session when history quotes its kickoff",
  async (sessionId) => {
    const server = await startMockServer();
    const prompt =
      "Subagent fanout synthesis check: delegate two bounded subagents sequentially; each should reply exactly `ok`.";
    const tools = [{ type: "function", name: "sessions_spawn" }];
    const client_metadata = { session_id: "kickoff" };
    const first = await respond(server, prompt, { tools, client_metadata });
    const firstCall = outputToolCall(first, "sessions_spawn");
    expect(outputToolArgsFromItem(firstCall)).toMatchObject({
      label: "qa-fanout-alpha",
    });
    const second = await respond(
      server,
      userInputs(prompt, firstCall, {
        type: "function_call_output",
        call_id: outputToolCallId(firstCall, "fanout-alpha"),
        output:
          '{"status":"accepted","childSessionKey":"agent:qa:subagent:alpha","note":"ALPHA-OK"}',
      }),
      { tools, client_metadata },
    );
    const secondCall = outputToolCall(second, "sessions_spawn");
    expect(outputToolArgsFromItem(secondCall)).toMatchObject({
      label: "qa-fanout-beta",
    });
    const pending = userInputs(prompt, secondCall, {
      type: "function_call_output",
      call_id: outputToolCallId(secondCall, "fanout-beta"),
      output: '{"status":"accepted"}',
    });
    const yieldOptions = { tools: [{ type: "function", name: "sessions_yield" }], client_metadata };
    const yieldCall = outputToolCall(
      await respond(server, pending, yieldOptions),
      "sessions_yield",
    );
    const afterYield = await respond(
      server,
      [
        ...pending,
        yieldCall,
        {
          type: "function_call_output",
          call_id: outputToolCallId(yieldCall, "fanout-yield"),
          output: '{"status":"nothing_pending"}',
        },
      ],
      yieldOptions,
    );
    expect(outputItems(afterYield)).not.toContainEqual(
      expect.objectContaining({ type: "function_call" }),
    );
    expect(outputText(afterYield)).toBe("");

    const marker = "Reply with exact marker: `NEW-MARKER`";
    const markerBeforeResults = await respond(server, userInputs(prompt, marker), {
      tools: [{ type: "function", name: "sessions_yield" }],
      client_metadata,
    });
    expect(outputItems(markerBeforeResults)).not.toContainEqual(
      expect.objectContaining({ type: "function_call" }),
    );
    expect(outputText(markerBeforeResults)).toBe("NEW-MARKER");

    const wake = await respond(
      server,
      `<conversation_context>\n[user]\n${prompt}\n[assistant]\nThe child marker will arrive in its result.\n</conversation_context>\n\nCurrent user request:\n${subagentResultTurn({ title: "qa-fanout-alpha", result: "ALPHA-OK" }, { title: "qa-fanout-beta", result: "BETA-OK" })}`,
      { tools: [], client_metadata: { session_id: sessionId } },
    );
    expect(outputItems(wake)).not.toContainEqual(
      expect.objectContaining({ type: "function_call" }),
    );
    expect(outputText(wake)).toBe("subagent-1: ok\nsubagent-2: ok");
    const markerAfterResults = await respond(server, userInputs(prompt, marker), {
      tools,
      client_metadata: { session_id: sessionId },
    });
    expect(outputItems(markerAfterResults)).not.toContainEqual(
      expect.objectContaining({ type: "function_call" }),
    );
    expect(outputText(markerAfterResults)).toBe("NEW-MARKER");
  },
);
