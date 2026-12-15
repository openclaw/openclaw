import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { writeToolCall } from "../../src/gateway/gateway-provider-fixture.test-support.js";
import { readRequestText } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it(
  "collects a subagent in the same run on both routes: spawn, yield, exec, answer",
  { timeout: 300_000 },
  async () => {
    const parentPrompt = "RUN_COLLECTS_PARENT";
    const childTask = "RUN_COLLECTS_CHILD";
    const childAnswer = "RUN_COLLECTS_CHILD_517";
    const yieldOutputs: string[] = [];
    const execOutputs: string[] = [];
    let announcedTurns = 0;
    const model = await startOpenAiResponsesModelServer({
      modelId: "run-collects",
      bindError: "synthetic model did not bind",
      onRequest: async (request, response) => {
        const body = await readRequestText(request);
        const parsed = JSON.parse(body) as {
          input?: Array<Record<string, unknown>>;
          tools?: Array<{ name?: string }>;
        };
        const items = parsed.input ?? [];
        const input = JSON.stringify(items);
        const tools = (parsed.tools ?? []).map((tool) => tool.name);
        const reply = (text: string) =>
          writeOpenAiResponsesText(response, {
            text,
            messageId: `message_${randomUUID()}`,
            responseId: `response_${randomUUID()}`,
          });
        const call = (name: string, args: Record<string, unknown>) =>
          tools.includes(name)
            ? writeToolCall(response, name, args)
            : writeToolCall(response, "dispatch_action", { id: name, args });
        if (tools.length === 0 || isCompletionCheckRequest(body)) {
          reply("NO_REPLY");
          return;
        }
        if (input.includes(childTask) && !input.includes(parentPrompt)) {
          await delay(2_000);
          reply(childAnswer);
          return;
        }
        if (
          items.some(
            (item) =>
              item.type !== "function_call_output" && JSON.stringify(item).includes(childAnswer),
          )
        ) {
          announcedTurns += 1;
        }
        const settled = items.find(
          (item) =>
            item.type === "function_call_output" &&
            JSON.stringify(item).includes("settled_in_turn"),
        );
        if (!input.includes(childTask)) {
          call("sessions_spawn", { task: childTask, label: "collect-child", mode: "run" });
        } else if (!settled) {
          call("sessions_yield", {});
        } else if (!items.some((item) => item.type === "function_call" && item.name === "exec")) {
          yieldOutputs.push(JSON.stringify(settled));
          call("exec", { command: "echo AFTER_YIELD_OK" });
        } else {
          execOutputs.push(
            JSON.stringify(items.findLast((item) => item.type === "function_call_output")),
          );
          reply("RUN_COLLECTS_FINAL");
        }
      },
    });
    const config = createOpenAiResponsesModelConfig({
      baseUrl: model.baseUrl,
      providerId: "run-collects",
      modelId: "run-collects",
      reasoning: false,
      toolProfile: "full",
    });
    config.tools = {
      ...config.tools,
      allow: ["sessions_spawn", "sessions_yield", "exec"],
      exec: { mode: "full" },
    };
    const instance = await createOpenClawTestInstance({
      name: "agent-run-collects",
      config,
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    });
    const turn = (sessionKey: string) => [
      "agent",
      "--json",
      "--session-key",
      sessionKey,
      "-m",
      parentPrompt,
    ];
    try {
      const local = await instance.cli([...turn("agent:main:collect-local"), "--local"], {
        timeoutMs: 120_000,
      });
      await instance.startGateway();
      const gateway = await instance.cli(turn("agent:main:collect-gateway"), {
        timeoutMs: 120_000,
      });
      for (const result of [local, gateway]) {
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(result.stdout, result.stdout + result.stderr).not.toContain("followUpPayloads");
      }
      expect(JSON.parse(local.stdout).payloads).toMatchObject([{ text: "RUN_COLLECTS_FINAL" }]);
      expect(JSON.parse(gateway.stdout).result.payloads).toMatchObject([
        { text: "RUN_COLLECTS_FINAL" },
      ]);
      expect(yieldOutputs).toHaveLength(2);
      for (const output of yieldOutputs) {
        expect(output).toContain(childAnswer);
      }
      expect(execOutputs).toHaveLength(2);
      for (const output of execOutputs) {
        expect(output).toContain("AFTER_YIELD_OK");
        expect(output).not.toMatch(/\\"status\\":\\"error\\"/u);
      }
      await delay(3_000);
      expect(announcedTurns).toBe(0);
      expect(instance.logs()).not.toContain("announce:requester-settle");
    } finally {
      await instance.cleanup();
      await model.close();
    }
  },
);
