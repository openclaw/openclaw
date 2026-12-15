import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { readRequestText } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesSse, writeOpenAiResponsesText } from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

const trial = process.env.C3_TRIAL ?? "";
const out = process.env.C3_OUT ?? "";
const route = process.env.C3_ROUTE === "gateway" ? "gateway" : "local";
const marker = "REPLAY-PARENT-C3";
const childText = "Child finished: task completed and verified.";

type Call = { name: string; arguments: unknown };
type Turn = { text: string; calls: Call[] };

function loadTurns(file: string): Turn[] {
  const turns: Turn[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const entry = asRecord(JSON.parse(line));
    const message = asRecord(entry.message ?? {});
    if (entry.type !== "message" || message.role !== "assistant") {
      continue;
    }
    const turn: Turn = { text: "", calls: [] };
    for (const raw of Array.isArray(message.content) ? message.content : []) {
      const block = asRecord(raw);
      if (block.type === "text" && typeof block.text === "string") {
        turn.text += block.text;
      } else if (block.type === "toolCall" && typeof block.name === "string") {
        turn.calls.push({ name: block.name, arguments: block.arguments ?? {} });
      }
    }
    turns.push(turn);
  }
  return turns;
}

function writeCalls(response: ServerResponse, calls: Call[]) {
  const items = calls.map((call) => {
    const id = randomUUID();
    return {
      type: "function_call",
      id: `fc_${id}`,
      call_id: `call_${id}`,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
    };
  });
  writeOpenAiResponsesSse(response, [
    ...items.flatMap((item, index) => [
      { type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } },
      { type: "response.output_item.done", output_index: index, item },
    ]),
    {
      type: "response.completed",
      response: {
        id: `resp_${randomUUID()}`,
        status: "completed",
        output: items,
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ]);
}

const reply = (response: ServerResponse, text: string) =>
  writeOpenAiResponsesText(response, {
    text,
    messageId: `msg_${randomUUID()}`,
    responseId: `resp_${randomUUID()}`,
  });

it.runIf(trial)(`C3 stage A replay (${route})`, { timeout: 900_000 }, async () => {
  const turns = loadTurns(trial);
  let next = 0;
  let parentWaiting = false;
  let childRequests = 0;
  const ownerLost = new Set<string>();
  const announced = new Set<string>();
  const model = await startOpenAiResponsesModelServer({
    modelId: "gpt-5.2",
    bindError: "replay provider did not bind",
    onRequest: async (request, response) => {
      const body = asRecord(JSON.parse(await readRequestText(request)));
      if (body.stream === false) {
        reply(response, "Replay");
        return;
      }
      const items = Array.isArray(body.input) ? body.input.map(asRecord) : [];
      const system = JSON.stringify([
        body.instructions,
        items.filter((item) => item.role === "system" || item.role === "developer"),
      ]);
      const input = JSON.stringify(body.input ?? "");
      if (system.includes("spawned you as a subagent")) {
        childRequests++;
        const deadline = Date.now() + 15_000;
        while (!parentWaiting && Date.now() < deadline) {
          await sleep(100);
        }
        await sleep(300);
        reply(response, childText);
        return;
      }
      if (!input.includes(marker)) {
        reply(response, "metadata complete");
        return;
      }
      for (const item of items) {
        const text = JSON.stringify(item);
        if (item.type === "function_call_output" && text.includes("owner lost")) {
          ownerLost.add(String(item.call_id));
        }
        if (item.type !== "function_call_output" && text.includes(childText)) {
          announced.add(createHash("sha256").update(text).digest("hex"));
        }
      }
      const turn = turns[next++];
      if (!turn) {
        parentWaiting = false;
        reply(response, "replay exhausted");
        return;
      }
      parentWaiting = turn.calls.some((call) => call.name === "sessions_yield");
      if (turn.calls.length === 0) {
        reply(response, turn.text || "done");
      } else {
        writeCalls(response, turn.calls);
      }
    },
  });
  const config = createOpenAiResponsesModelConfig({
    baseUrl: model.baseUrl,
    providerId: "openai",
    modelId: "gpt-5.2",
    reasoning: false,
    toolProfile: "full",
  });
  config.plugins = { allow: ["openai", "memory-core"] };
  config.tools = { ...config.tools, exec: { mode: "full" }, codeMode: { enabled: true } };
  const instance = await createOpenClawTestInstance({
    name: `c3-stage-a-${route}`,
    config,
    entrypoint: ["dist/index.js"],
    env: {
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
  });
  try {
    if (route === "gateway") {
      await instance.startGateway();
    }
    const result = await instance.cli(
      [
        "agent",
        "--json",
        "--session-key",
        `agent:main:c3-${randomUUID()}`,
        "-m",
        `${marker}: replay the recorded task.`,
        "--thinking",
        "off",
        "--timeout",
        "300",
        ...(route === "local" ? ["--local"] : []),
      ],
      { timeoutMs: 420_000 },
    );
    await sleep(5_000);
    const log = `${result.stdout}\n${result.stderr}\n${instance.logs()}`;
    const counters = {
      trial: path.basename(trial),
      route,
      exit: result.code,
      replayedTurns: Math.min(next, turns.length),
      recordedTurns: turns.length,
      childRequests,
      ownerLost: ownerLost.size,
      secondRunTakeovers: announced.size,
      takeoverRunIdsInLogs: new Set(log.match(/announce:requester-settle:[^\s,"']+/gu) ?? []).size,
      supersededExit: /superseded by a newer session writer/u.test(result.stdout + result.stderr)
        ? 1
        : 0,
      lostExecWakes: (log.match(/completion delivery failed|stays owed/gu) ?? []).length,
    };
    if (out) {
      fs.appendFileSync(out, `${JSON.stringify(counters)}\n`);
    }
    console.log(`C3COUNTERS ${JSON.stringify(counters)}`);
    expect(counters.replayedTurns).toBeGreaterThan(0);
  } finally {
    await instance.cleanup();
    await model.close();
  }
});
