import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

function toolOutput(body: string): string {
  const input = (JSON.parse(body) as { input?: Array<{ type?: string; output?: unknown }> }).input;
  const output = input?.findLast((item) => item.type === "function_call_output")?.output;
  return typeof output === "string" ? output : JSON.stringify(output ?? null);
}

it(
  "lets a fresh Control UI owner chat read a paused script automation and its run history",
  { timeout: 120_000 },
  async () => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-owner-read"), async () => {
      let jobId = "";
      let action = "get";
      let calls = 0;
      const outputs: string[] = [];
      const fixture = createChatFixture("cron-owner-read", {
        configure: (config) => ({
          ...config,
          agents: { ...config.agents, ownership: "explicit", entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", codeMode: false, toolSearch: false },
          cron: { enabled: false, triggers: { enabled: false } },
        }),
        respond: async (body, _sessionId, response) => {
          if (body.includes("conversationLabelSource")) {
            return "Automation read";
          }
          calls++;
          if (calls === 1) {
            writeToolCall(response, AUTOMATIONS_TOOL_NAME, { action, jobId });
            return undefined;
          }
          outputs.push(toolOutput(body));
          return "Read done.";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          jobId = (
            await fixture.client.request<{ id: string }>("cron.add", {
              name: "Paused script",
              enabled: false,
              schedule: { kind: "every", everyMs: 86_400_000 },
              sessionTarget: "isolated",
              wakeMode: "next-heartbeat",
              payload: { kind: "command", argv: ["/bin/echo", "diagnostic"], timeoutSeconds: 30 },
            })
          ).id;
          for (action of ["get", "runs"]) {
            calls = 0;
            const { key } = await fixture.client.request<{ key: string }>("sessions.create", {
              agentId: "main",
            });
            await sendChatAndWait(fixture.client, key, "Look at the paused automation.");
          }
          const [get, runs] = outputs;
          expect(JSON.parse(get!)).toMatchObject({ id: jobId, enabled: false });
          expect(JSON.parse(runs!), runs).toMatchObject({ entries: [], total: 0 });
          expect(
            await fixture.client.request<{ enabled: boolean }>("cron.get", { id: jobId }),
          ).toMatchObject({ enabled: false });
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
      );
    });
  },
);
