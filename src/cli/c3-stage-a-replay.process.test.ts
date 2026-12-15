import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const trial = process.env.C3_TRIAL ?? "";
const out = process.env.C3_OUT ?? "";
const marker = "REPLAY-PARENT-C3";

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
    const blocks = Array.isArray(message.content) ? message.content : [];
    const turn: Turn = { text: "", calls: [] };
    for (const raw of blocks) {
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

function reply(response: ServerResponse, text: string) {
  writeOpenAiResponsesText(response, {
    text,
    messageId: `msg_${randomUUID()}`,
    responseId: `resp_${randomUUID()}`,
  });
}

it.runIf(trial)("C3 stage A replay", { timeout: 600_000 }, async () => {
  const turns = loadTurns(trial);
  const root = tempDirs.make("openclaw-c3-replay-");
  const fixture = createCliProcessFixture(root, {
    TMPDIR: root,
    NO_COLOR: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  });
  let next = 0;
  let parentWaiting = false;
  let childRequests = 0;
  const ownerLost = new Set<string>();
  const outputs = new Set<string>();
  const server = await startOpenAiResponsesModelServer({
    modelId: "gpt-5.2",
    bindError: "replay provider did not bind",
    onRequest: async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (body.stream === false) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: `resp_${randomUUID()}`,
            object: "response",
            status: "completed",
            output: [
              {
                type: "message",
                id: `msg_${randomUUID()}`,
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "Replay", annotations: [] }],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
        );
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
        reply(response, "Child finished: task completed and verified.");
        return;
      }
      if (!input.includes(marker)) {
        reply(response, "metadata complete");
        return;
      }
      for (const item of items) {
        if (item.type === "function_call_output" && typeof item.call_id === "string") {
          outputs.add(item.call_id);
          if (JSON.stringify(item.output).includes("owner lost")) {
            ownerLost.add(item.call_id);
          }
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
  try {
    const config = createOpenAiResponsesModelConfig({
      baseUrl: server.baseUrl,
      providerId: "openai",
      modelId: "gpt-5.2",
      reasoning: false,
      toolProfile: "full",
    });
    config.plugins = { allow: ["openai", "memory-core"] };
    config.agents = {
      ...config.agents,
      defaults: { ...config.agents?.defaults, workspace: path.join(root, "workspace") },
      entries: { main: {} },
    };
    config.tools = { ...config.tools, exec: { mode: "full" }, codeMode: { enabled: true } };
    await fixture.writeConfig(config);
    const result = await runCliProcessChild({
      env: fixture.env,
      nodeArgs: [
        "--import",
        path.resolve("scripts/tsx.mjs"),
        fileURLToPath(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
        "agent",
        "--local",
        "--agent",
        "main",
        "--session-id",
        randomUUID(),
        "--message",
        `${marker}: replay the recorded task.`,
        "--thinking",
        "off",
        "--timeout",
        "300",
        "--json",
      ],
    });
    const log = `${result.stdout}\n${result.stderr}`;
    const takeovers = new Set(log.match(/announce:requester-settle:[^\s,"']+/gu) ?? []);
    const counters = {
      trial: path.basename(trial),
      exit: result.code,
      replayedTurns: Math.min(next, turns.length),
      recordedTurns: turns.length,
      childRequests,
      toolOutputs: outputs.size,
      ownerLost: ownerLost.size,
      secondRunTakeovers: takeovers.size,
      supersededExit: /cli_error[\s\S]*superseded by a newer session writer/u.test(log) ? 1 : 0,
      supersededLaneErrors: (log.match(/superseded by a newer session writer/gu) ?? []).length,
      lostExecWakes: (log.match(/completion delivery failed|stays owed/gu) ?? []).length,
    };
    if (out) {
      fs.appendFileSync(out, `${JSON.stringify(counters)}\n`);
      fs.writeFileSync(`${out}.${path.basename(trial)}.stderr`, result.stderr);
    }
    console.log(`C3COUNTERS ${JSON.stringify(counters)}`);
    expect(counters.replayedTurns).toBeGreaterThan(0);
  } finally {
    await server.close();
  }
});
