import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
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
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const parentTask = "PARENT-FOLLOWUP-PROBE";
const childTask = "CHILD-FOLLOWUP-PROBE";
const childResult = "CHILD-RESULT-731";

type ModelRequest = { body: Record<string, unknown>; input: string };
type Script = {
  child: (request: ModelRequest, response: ServerResponse) => Promise<void> | void;
  parent: (request: ModelRequest, response: ServerResponse) => Promise<void> | void;
};

function toolCall(response: ServerResponse, name: string, args: Record<string, unknown>) {
  const id = randomUUID();
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ]);
}

function codeCall(response: ServerResponse, code: string) {
  toolCall(response, "exec", { code, awaitResults: true });
}

function yieldCall(response: ServerResponse) {
  toolCall(response, "sessions_yield", { message: "Waiting for the child result." });
}

function reply(response: ServerResponse, text: string) {
  writeOpenAiResponsesText(response, {
    text,
    messageId: `msg_${randomUUID()}`,
    responseId: `resp_${randomUUID()}`,
  });
}

function lastToolOutput(body: Record<string, unknown>): string {
  return Array.isArray(body.input)
    ? JSON.stringify(
        body.input.filter((entry) => asRecord(entry).type === "function_call_output").slice(-1),
      )
    : "";
}

const spawnChild = `const [spawn]=await catalog.search("sessions_spawn");text(await spawn({task:${JSON.stringify(`${childTask}: reply with 731.`)},runtime:"subagent"}));`;

async function waitForFile(file: string, timeoutMs = 240_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const content = await fs.readFile(file, "utf8").catch(() => "");
    if (content || Date.now() > deadline) {
      return content;
    }
    await sleep(50);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runLocalAgent(
  root: string,
  script: Script,
  options: { runTimeout: string; timeoutMs: number; interact?: (child: ChildProcess) => Promise<void> },
) {
  const fixture = createCliProcessFixture(root, {
    TMPDIR: root,
    NO_COLOR: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  });
  const server = await startOpenAiResponsesModelServer({
    modelId: "gpt-5.2",
    bindError: "follow-up exec probe provider did not bind",
    onRequest: async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const input = JSON.stringify(body.input ?? "");
      if (body.stream === false || (!input.includes(parentTask) && !input.includes(childTask))) {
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
                  content: [{ type: "output_text", text: "Follow-up probe", annotations: [] }],
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            }),
          );
        } else {
          reply(response, "metadata complete");
        }
        return;
      }
      if (input.includes(childTask) && !input.includes(parentTask)) {
        await script.child({ body, input }, response);
        return;
      }
      await script.parent({ body, input }, response);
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
    return await runCliProcessChild({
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
        parentTask,
        "--thinking",
        "off",
        "--timeout",
        options.runTimeout,
        "--json",
      ],
      timeoutMs: options.timeoutMs,
      interact: options.interact,
    });
  } finally {
    await server.close();
  }
}

const probeCase = process.env.C3_CASE ?? "";

it.runIf(probeCase)("gate 2 probe", { timeout: 420_000 }, async () => {
  const root = tempDirs.make("openclaw-c3-gate2-");
  const pidFile = path.join(root, "nested.pids");
  const sleeper = nodeCommand(
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + process.ppid); setTimeout(() => {}, 120000);`,
  );
  let parentRequests = 0;
  let childRequests = 0;
  let pids: number[] = [];
  let stalledResponse: ServerResponse | undefined;
  const release = createDeferredCore();
  const summary: Record<string, unknown> = { case: probeCase };
  try {
    const result = await runLocalAgent(
      root,
      {
        child: (request, response) => {
          childRequests++;
          if (childRequests === 1) {
            codeCall(
              response,
              `text(await exec({command:${JSON.stringify(sleeper)},yieldMs:1,timeoutSeconds:300}));`,
            );
          } else {
            reply(response, childResult);
          }
        },
        parent: async (_request, response) => {
          parentRequests++;
          if (parentRequests === 1) {
            codeCall(response, spawnChild);
          } else if (parentRequests === 2) {
            stalledResponse = response;
            await Promise.race([
              new Promise((resolve) => response.on("close", resolve)),
              release.promise,
            ]);
          } else {
            reply(response, "parent complete");
          }
        },
      },
      {
        runTimeout: probeCase === "timeout" ? "30" : "300",
        timeoutMs: 360_000,
        interact: async (child) => {
          child.stdin?.end();
          const exited = new Promise((resolve) => child.once("exit", resolve));
          pids = (await waitForFile(pidFile)).split(" ").map(Number).filter((pid) => pid > 0);
          summary.sleeperStartedMs = pids.length > 0 ? Date.now() : 0;
          const triggered = Date.now();
          if (probeCase === "sigint") {
            child.kill("SIGINT");
          }
          const grace = probeCase === "timeout" ? 90_000 : 60_000;
          const outcome = await Promise.race([exited.then(() => "exited"), sleep(grace).then(() => "alive")]);
          summary.cliExitedOnItsOwn = outcome === "exited";
          summary.cliExitSecondsAfterTrigger = Math.round((Date.now() - triggered) / 1000);
          if (outcome === "alive") {
            child.kill("SIGKILL");
            await exited;
          }
          release.resolve();
          stalledResponse?.destroy();
        },
      },
    );
    await sleep(3_000);
    summary.code = result.code;
    summary.signal = result.signal;
    summary.recordedPids = pids.length;
    summary.survivors = pids.filter(isAlive).length;
    summary.leftRunningNotice = result.stderr.includes("Left running after this run");
    console.log(`C3GATE2 ${JSON.stringify(summary)}`);
    expect(pids.length).toBeGreaterThan(0);
  } finally {
    release.resolve();
    stalledResponse?.destroy();
    for (const pid of pids) {
      if (isAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }
  }
});
