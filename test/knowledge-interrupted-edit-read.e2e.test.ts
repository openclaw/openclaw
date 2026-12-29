import { realpathSync, utimesSync } from "node:fs";
import { expect, it } from "vitest";
import { interruptedEdit } from "../extensions/knowledge/test-api.js";
import { createTrackedProvider } from "../src/gateway/test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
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

type InputItem = { type?: string; call_id?: string; output?: unknown };

it(
  "finds saved knowledge after a restart changed the vault's device number under a waiting edit",
  { timeout: 240_000 },
  async ({ signal }) => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const outputs = new Map<string, string>();
    const provider = createTrackedProvider(
      (raw, response) => {
        const { input } = JSON.parse(raw) as { input: InputItem[] };
        const results = input.filter((item) => item.type === "function_call_output");
        for (const item of results) {
          outputs.set(item.call_id!, JSON.stringify(item.output));
        }
        const step = results.length;
        const call = calls[step];
        if (!call) {
          writeOpenAiResponsesText(response, {
            text: "Done.",
            messageId: "msg_done",
            responseId: "resp_done",
          });
          return;
        }
        const args = JSON.stringify(call.args);
        const item = {
          type: "function_call",
          id: `fc_${step}`,
          call_id: `call_${step}`,
          name: call.name,
          arguments: args,
          status: "completed",
        };
        const position = { item_id: item.id, output_index: 0 };
        writeOpenAiResponsesSse(response, [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, arguments: "", status: "in_progress" },
          },
          { type: "response.function_call_arguments.delta", ...position, delta: args },
          { type: "response.function_call_arguments.done", ...position, arguments: args },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: `resp_${step}`,
              status: "completed",
              output: [item],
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
        const mock = buildMockOpenAiResponsesProvider(await provider.listen());
        gateway = await createOpenClawTestInstance({
          name: "knowledge-interrupted-edit",
          signal,
          config: {
            agents: {
              defaults: {
                workspace: "~/workspace",
                skipBootstrap: true,
                model: { primary: mock.modelRef },
                models: {
                  [mock.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
                },
              },
            },
            models: { mode: "replace", providers: { [mock.providerId]: mock.config } },
            plugins: {
              allow: ["knowledge"],
              slots: { memory: "knowledge" },
              entries: { knowledge: { enabled: true } },
            },
            tools: { profile: "full", codeMode: { enabled: false } },
          },
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_AGENT_RUNTIME: undefined,
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        });
        const pending = await interruptedEdit({ stateDir: realpathSync(gateway.stateDir) });
        calls.push(
          { name: "knowledge_lookup", args: { query: "Publication test" } },
          { name: "knowledge_record", args: { id: pending.id } },
          { name: "knowledge_resume", args: { requestId: pending.review.request } },
        );
        const chat = async (message: string) => {
          await gateway!.startGateway();
          client = await connectProofClient(gateway!, { signal });
          const { runId } = await client.request<{ runId: string }>("chat.send", {
            sessionKey: "agent:main:main",
            message,
            deliver: false,
            idempotencyKey: message,
          });
          const done = await client.request<{ status: string }>(
            "agent.wait",
            { runId, timeoutMs: 90_000 },
            { timeoutMs: 95_000 },
          );
          expect(done.status).toBe("ok");
        };
        await chat("Look up the publication test page, then finish the waiting edit.");
        expect(outputs.get("call_0")).toContain(pending.id);
        const saved = outputs.get("call_1");
        expect(saved).toContain(pending.body.trim());
        expect(saved).not.toContain("Revised after review.");
        expect(outputs.get("call_2")).toContain("Stale publisher root identity");

        await client!.stopAndWait();
        client = undefined;
        await gateway.stopGateway();
        utimesSync(pending.file, 1, 1);
        calls.push(
          { name: "knowledge_lookup", args: { query: "Publication test" } },
          { name: "knowledge_lookup", args: { query: "Publication test" } },
        );
        await chat("Look it up twice more after the restart.");
        expect([outputs.get("call_3"), outputs.get("call_4")]).toEqual([
          expect.stringContaining(pending.id),
          expect.stringContaining(pending.id),
        ]);
        expect(
          pending.writer.mutation(pending.access, pending.review.request, {
            includeFiles: false,
          }).receipt?.state,
        ).toBe("accepted");
      },
      () => client?.stopAndWait(),
      () => gateway?.cleanup(),
      () => provider.close(),
    );
  },
);
