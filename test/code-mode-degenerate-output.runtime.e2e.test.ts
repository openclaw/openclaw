import { expect, it } from "vitest";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { loadOrCreateDeviceIdentity } from "../src/infra/device-identity.js";
import { connectProofClient } from "./helpers/gateway-integration-fixtures.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const MARKER = "CODE_MODE_WHITESPACE_RECOVERED";
const PROMPT = "Run the synthetic Code Mode tool and reply with its result.";
type InputItem = { type?: string; role?: string; call_id?: string; output?: string };

const loopingLine = "The work is settled; check it again.\n";

it.for([
  { kind: "blank", optIn: false, repeatRunaway: false },
  { kind: "blank", optIn: false, repeatRunaway: true },
  { kind: "repetition", optIn: false, repeatRunaway: false },
  { kind: "repetition", optIn: true, repeatRunaway: false },
  { kind: "repetition", optIn: true, repeatRunaway: true },
] as const)(
  "recovers after settled work (kind=$kind optIn=$optIn repeat=$repeatRunaway)",
  { timeout: 60_000 },
  async ({ kind, optIn, repeatRunaway }, { signal }) => {
    const shouldContinue = kind === "blank" || optIn;
    const inputs: InputItem[][] = [];
    const toolEvents: unknown[] = [];
    let followUp = false;
    const provider = createTrackedProvider(
      (raw, response, request) => {
        expect(request.url).toBe("/v1/responses");
        const body = JSON.parse(raw) as { input: InputItem[]; stream?: boolean; model: string };
        expect(body.stream).toBe(true);
        expect(body.model).toBe("gpt-5.4");
        expect(body).not.toHaveProperty("repetitionRecovery");
        const step = inputs.push(body.input);
        if (followUp) {
          writeOpenAiResponsesText(response, {
            text: "Follow-up complete.",
            messageId: "msg_followup",
            responseId: "resp_followup",
          });
          return;
        }
        if (kind === "repetition" && step > 1 && (step === 2 || repeatRunaway)) {
          expect(step).toBeLessThanOrEqual(3);
          writeOpenAiResponsesText(response, {
            text: loopingLine.repeat(1_024),
            messageId: `msg_loop_${step}`,
            responseId: `resp_loop_${step}`,
          });
          return;
        }
        if (step === 3 && !repeatRunaway) {
          writeOpenAiResponsesText(response, {
            text: MARKER,
            messageId: "msg_recovered",
            responseId: "resp_recovered",
          });
          return;
        }
        expect(step).toBeLessThanOrEqual(3);
        const item = {
          type: "function_call",
          id: step === 1 ? "fc_completed" : "fc_runaway",
          call_id: step === 1 ? "call_completed" : "call_runaway",
          name: "exec",
          arguments: "",
          status: "in_progress",
        };
        const commentary = step === 2;
        const position = { item_id: item.id, output_index: commentary ? 1 : 0 };
        const added = {
          type: "response.output_item.added",
          output_index: position.output_index,
          item,
        };
        if (step > 1) {
          // Cross the guard threshold over two deltas. There is no completed call to execute.
          writeOpenAiResponsesSse(response, [
            ...(commentary ? commentaryEvents() : []),
            added,
            {
              type: "response.function_call_arguments.delta",
              ...position,
              delta: '{"code":"' + " ".repeat(512),
            },
            { type: "response.function_call_arguments.delta", ...position, delta: " ".repeat(512) },
          ]);
          return;
        }
        const args = JSON.stringify({
          title: "Return the proof value",
          code: [
            'try { text(await automations({ action: "update", jobId: "synthetic-missing-job", enabled: false })); } catch (error) { text(String(error)); }',
            'text(await write({ path: "recovery-write.txt", content: "42" }));',
            "return 42;",
          ].join("\n"),
        });
        const completed = { ...item, arguments: args, status: "completed" };
        writeOpenAiResponsesSse(response, [
          added,
          { type: "response.function_call_arguments.delta", ...position, delta: args },
          { type: "response.function_call_arguments.done", ...position, arguments: args },
          { type: "response.output_item.done", output_index: 0, item: completed },
          {
            type: "response.completed",
            response: {
              id: "resp_completed",
              status: "completed",
              output: [completed],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]);
      },
      { signal },
    );
    let gateway: OpenClawTestInstance | undefined;
    let client: Awaited<ReturnType<typeof connectProofClient>> | undefined;
    await runQaGatewayFixture(
      async () => {
        const baseUrl = await provider.listen();
        const mock = buildMockOpenAiResponsesProvider(baseUrl);
        gateway = await createOpenClawTestInstance({
          name: "code-mode-degenerate-output",
          signal,
          config: {
            agents: {
              defaults: {
                workspace: "~/workspace",
                skipBootstrap: true,
                model: { primary: mock.modelRef },
                models: {
                  [mock.modelRef]: {
                    params: {
                      transport: "sse",
                      openaiWsWarmup: false,
                      ...(optIn ? { repetitionRecovery: "continue-once" } : {}),
                    },
                  },
                },
              },
            },
            models: { mode: "replace", providers: { [mock.providerId]: mock.config } },
            tools: { profile: "full", codeMode: { enabled: true, timeoutMs: 10_000 } },
          },
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_AGENT_RUNTIME: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        });
        await gateway.startGateway();
        client = await connectProofClient(gateway, {
          deviceIdentity: loadOrCreateDeviceIdentity({
            path: gateway.state.path("runaway-client", "client", "credentials.sqlite"),
          }),
          signal,
          caps: ["tool-events"],
          onEvent: (event) => {
            if (
              event.event === "agent" &&
              (event.payload as { stream?: string })?.stream === "tool"
            ) {
              toolEvents.push((event.payload as { data?: unknown }).data);
            }
          },
        });
        const sessionKey = "agent:main:code-mode-degenerate-output";
        const started = await client.request<{ runId: string; status: string }>("chat.send", {
          sessionKey,
          message: PROMPT,
          deliver: false,
          idempotencyKey: "code-mode-degenerate-output-run",
        });
        expect(started.status).toBe("started");
        const waited = await client.request<{
          status: string;
          error?: string;
          terminalReply?: { text?: string };
        }>("agent.wait", { runId: started.runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 });
        const tools = inputs.map((input) =>
          input.filter(
            (item) => item.type === "function_call" || item.type === "function_call_output",
          ),
        );
        // The failed baseline already reaches the next model request with one successful tool.
        expect(tools[1]?.map((item) => item.call_id)).toEqual(["call_completed", "call_completed"]);
        expect(tools[1]?.[1]?.output).toMatch(/\n42$/);
        if (!shouldContinue || repeatRunaway) {
          expect(waited.status).toBe("error");
          expect(waited.error).toContain(
            kind === "blank" ? "The model returned only blank output" : "Repetitive output stopped",
          );
        } else {
          expect(waited.terminalReply?.text).toBe(MARKER);
          expect(waited.status).toBe("ok");
          const history = await client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey,
          });
          expect(JSON.stringify(history.messages)).toContain(MARKER);
        }
        expect(inputs).toHaveLength(shouldContinue ? 3 : 2);
        const reminder =
          "Your previous response was stopped for repetition. Return to the user’s outstanding request. Use recorded results; do not repeat completed actions or the repeated passage. Take the next useful step, or give the final answer if finished.";
        expect(inputs.map((input) => JSON.stringify(input).split(reminder).length - 1)).toEqual(
          shouldContinue ? [0, 0, kind === "repetition" ? 1 : 0] : [0, 0],
        );
        if (shouldContinue) {
          expect(tools[2]).toEqual(tools[1]);
          const replay = JSON.stringify(inputs[2]);
          expect(replay).not.toContain("call_runaway");
          if (kind === "repetition") {
            expect(replay).toContain("[Repetitive output stopped]");
            expect(replay).not.toContain(loopingLine.trim());
            expect(replay).toContain("Continue the current task from the existing transcript");
          }
        }
        if (kind === "repetition" && optIn && !repeatRunaway) {
          followUp = true;
          const next = await client.request<{ runId: string }>("chat.send", {
            sessionKey,
            message: "Thanks. Confirm the task is complete.",
            deliver: false,
            idempotencyKey: "repetition-followup",
          });
          const done = await client.request<{ status: string }>(
            "agent.wait",
            { runId: next.runId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          );
          expect(done.status).toBe("ok");
          expect(inputs).toHaveLength(4);
          expect(JSON.stringify(inputs[3])).not.toContain(reminder);
        }
        const starts = toolEvents.filter((data) => (data as { phase?: string })?.phase === "start");
        expect(starts).toHaveLength(3);
        expect(starts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: "exec",
              toolCallId: expect.stringContaining("call_completed"),
            }),
            expect.objectContaining({ name: "automations" }),
            expect.objectContaining({ name: "write" }),
          ]),
        );
        const results = toolEvents.filter(
          (data) => (data as { phase?: string })?.phase === "result",
        );
        expect(results).toHaveLength(3);
        expect(results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: "exec",
              toolCallId: expect.stringContaining("call_completed"),
              isError: false,
              result: expect.objectContaining({
                details: expect.objectContaining({ status: "completed", value: 42 }),
              }),
            }),
            expect.objectContaining({ name: "automations", isError: true }),
            expect.objectContaining({ name: "write", isError: false }),
          ]),
        );
      },
      () => client?.stopAndWait(),
      () => gateway?.cleanup(),
      () => provider.close(),
    );
  },
);

function commentaryEvents() {
  const text = "I will check one more detail.";
  const item = {
    type: "message",
    id: "msg_progress",
    role: "assistant",
    phase: "commentary",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const position = { output_index: 0, content_index: 0, item_id: item.id };
  return [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    { type: "response.output_text.delta", ...position, delta: text },
    { type: "response.output_text.done", ...position, text },
    { type: "response.output_item.done", output_index: 0, item },
  ];
}
