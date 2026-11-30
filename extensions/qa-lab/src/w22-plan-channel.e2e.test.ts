import fs from "node:fs/promises";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../../test/helpers/openai-responses-sse.ts";
import type { QaSeedScenarioWithSource } from "./scenario-catalog.ts";
import { runQaSuite } from "./suite-launch.runtime.ts";

const root =
  "/Users/obviyus/Developer/.agents/handoffs/pr-workers/local-channel-silent/followup-class/e2e";
const calls: unknown[] = [];
function tool(id: number) {
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name: "progress_card",
    arguments: JSON.stringify({
      plan: [
        { step: "Inspect", status: "completed" },
        { step: "Publish", status: "pending" },
      ],
    }),
  };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: item.arguments,
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `r_${id}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
}
it("delivers the answer before the independent plan follow-up on a run-end Telegram channel", async () => {
  let sequence = 0;
  const counts = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const body = JSON.parse((await buffer(req)).toString());
    const raw = JSON.stringify(body.input ?? []);
    if (!raw.includes("W22_CASE_")) {
      writeOpenAiResponsesText(res, {
        text: "QA proof",
        messageId: `utility_${++sequence}`,
        responseId: `utility_r_${sequence}`,
      });
      return;
    }
    const mode = raw.includes("W22_CASE_TEXT") ? "text" : "silent";
    const n = (counts.get(mode) ?? 0) + 1;
    counts.set(mode, n);
    calls.push({ mode, n, input: body.input });
    const id = ++sequence;
    if (n === 1) writeOpenAiResponsesSse(res, tool(id));
    else
      writeOpenAiResponsesText(res, {
        text: n === 2 ? `W22_ANSWER_${mode}` : mode === "text" ? "W22_FOLLOWUP_TEXT" : "NO_REPLY",
        messageId: `m_${id}`,
        responseId: `r_${id}`,
      });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing mock port");
  try {
    const scenarios: QaSeedScenarioWithSource[] = ["silent", "text"].map((mode) => ({
      id: `w22-plan-${mode}`,
      title: `Answer then ${mode} follow-up`,
      surface: "channels",
      objective: "Preserve the answer at the real channel delivery boundary",
      successCriteria: ["Answer remains delivered; follow-up is separate"],
      sourcePath: "extensions/qa-lab/src/w22-plan-channel.e2e.test.ts",
      execution: {
        kind: "flow",
        channels: ["telegram"],
        flowKind: "steps",
        config: { requiredProviderMode: "mock-openai" },
        flow: {
          steps: [
            {
              name: `run-end ${mode}`,
              actions: [
                { call: "waitForGatewayHealthy", args: [{ ref: "env" }, 60000] },
                { call: "waitForTransportReady", args: [{ ref: "env" }, 60000] },
                {
                  sendInbound: {
                    conversation: {
                      id: mode === "text" ? "-1001234567892" : "-1001234567891",
                      kind: "group",
                    },
                    senderId: "100001",
                    senderName: "QA Operator",
                    text: `@openclaw W22_CASE_${mode.toUpperCase()}`,
                  },
                  saveAs: "inbound",
                },
                {
                  call: "waitForCondition",
                  args: [
                    {
                      lambda: {
                        async: true,
                        expr: `(() => { const m = state.getSnapshot().messages.filter(m => m.direction === 'outbound' && !m.deleted && m.conversation.id === '${mode === "text" ? "-1001234567892" : "-1001234567891"}'); return m.some(m => String(m.text).includes('${mode === "text" ? "W22_FOLLOWUP_TEXT" : "W22_ANSWER_silent"}')) ? m : undefined; })()`,
                      },
                    },
                    60000,
                    100,
                  ],
                  saveAs: "delivered",
                },
                { call: "sleep", args: [1000] },
                {
                  set: "finals",
                  value: {
                    expr: `state.getSnapshot().messages.filter(m => m.direction === 'outbound' && !m.deleted && m.conversation.id === '${mode === "text" ? "-1001234567892" : "-1001234567891"}').map(m => m.text)`,
                  },
                },
                {
                  call: "fs.writeFile",
                  args: [
                    { expr: `path.join(env.outputDir, 'delivered.json')` },
                    { expr: "JSON.stringify(finals, null, 2)" },
                  ],
                },
                {
                  assert: {
                    expr: `JSON.stringify(finals) === JSON.stringify(${JSON.stringify(mode === "text" ? ["W22_ANSWER_text", "W22_FOLLOWUP_TEXT"] : ["W22_ANSWER_silent"])})`,
                    message: { expr: "JSON.stringify(finals)" },
                  },
                },
              ],
              detailsExpr: "JSON.stringify(finals)",
            },
          ],
        },
      },
    }));
    const result = await runQaSuite({
      repoRoot: process.cwd(),
      outputDir: `${root}/a-channel-head`,
      providerMode: "mock-openai",
      channelDriver: "crabline",
      channelId: "telegram",
      concurrency: 1,
      controlUiEnabled: false,
      scenarioDefinitions: scenarios,
      mutateConfig: (cfg) => ({
        ...cfg,
        tools: { ...cfg.tools, codeMode: false, toolSearch: false },
        agents: {
          ...cfg.agents,
          defaults: { ...cfg.agents?.defaults, blockStreamingDefault: "off" },
        },
        channels: {
          ...cfg.channels,
          telegram: { ...cfg.channels?.telegram, streaming: { mode: "off" } },
        },
        models: {
          ...cfg.models,
          providers: {
            ...cfg.models?.providers,
            "mock-openai": {
              ...cfg.models!.providers!["mock-openai"]!,
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
            },
          },
        },
      }),
    });
    expect(result.result.scenarios).toEqual([
      expect.objectContaining({ status: "pass" }),
      expect.objectContaining({ status: "pass" }),
    ]);
    expect(Object.fromEntries(counts)).toEqual({ silent: 3, text: 3 });
  } finally {
    await fs.writeFile(`${root}/a-provider-requests.json`, JSON.stringify(calls, null, 2));
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close((e) => (e ? closed.reject(e) : closed.resolve()));
    await closed.promise;
  }
}, 180000);
