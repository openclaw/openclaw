import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { afterAll, expect, it } from "vitest";
import { isPidAlive } from "../../../../src/shared/pid-alive.js";
import {
  startOpenAiResponsesModelServer,
  type OpenAiResponsesModelServer,
} from "../../../helpers/openai-responses-model-fixture.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../../helpers/openai-responses-sse.js";
import { createDeferred } from "../../../helpers/promise.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const TARGET_SESSION = "agent:qa:reports";
const DRIVER_SESSION = "agent:qa:main";
const PLUGIN_ID = "qa-exec-cleanup-plugin";
const TURN_A_MESSAGE = "PLUGIN_TURN Start the held background command A now, then finish.";
const TURN_B_MESSAGE = "TASK_TURN Start the held background command B now, then finish.";

type InputItem = {
  type?: string;
  role?: string;
  content?: unknown;
};

function readText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => readText((part as { text?: unknown }).text)).join("");
  }
  return "";
}

function writeToolCall(response: ServerResponse, name: string, id: string, args: unknown) {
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
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

async function readPidFile(file: string, timeoutMs = 30_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await fs.readFile(file, "utf8").catch(() => undefined);
    const pid = text ? Number(text.trim()) : Number.NaN;
    if (Number.isInteger(pid)) {
      return pid;
    }
    if (Date.now() > deadline) {
      throw new Error(`pid file ${file} never appeared`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
}

const waitFor = async <T>(
  description: string,
  check: () => Promise<T>,
  timeoutMs = 30_000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) {
      return result;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
};

it(
  "keeps a requesterless plugin turn's background command alive across a mixed session",
  { timeout: 300_000 },
  async ({ signal }) => {
    const home = tempDirs.make("openclaw-exec-cleanup-");
    const stateDir = path.join(home, ".openclaw");
    const workspaceDir = path.join(home, "workspace");
    const pluginRoot = path.join(home, PLUGIN_ID);
    const holdDir = path.join(home, "holds");
    const latchA = path.join(holdDir, "latchA");
    const latchB = path.join(holdDir, "latchB");
    const pidAFile = path.join(holdDir, "pidA");
    const pidBFile = path.join(holdDir, "pidB");
    const runsLog = path.join(home, "runs.log");
    await Promise.all(
      [stateDir, workspaceDir, pluginRoot, holdDir].map((dir) =>
        fs.mkdir(dir, { recursive: true }),
      ),
    );
    await Promise.all([fs.writeFile(latchA, ""), fs.writeFile(latchB, "")]);
    const commandA = `echo $$ > '${pidAFile}'; while [ -f '${latchA}' ]; do sleep 0.1; done; echo A_DONE_MARKER`;
    const commandB = `echo $$ > '${pidBFile}'; while [ -f '${latchB}' ]; do sleep 0.1; done; echo B_DONE_MARKER`;
    await fs.writeFile(
      path.join(pluginRoot, "package.json"),
      JSON.stringify({
        name: PLUGIN_ID,
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      }),
    );
    await fs.writeFile(
      path.join(pluginRoot, "openclaw.plugin.json"),
      JSON.stringify({
        id: PLUGIN_ID,
        activation: { onStartup: true },
        configSchema: { type: "object", additionalProperties: false, properties: {} },
      }),
    );
    await fs.writeFile(
      path.join(pluginRoot, "index.cjs"),
      `module.exports = {
  id: ${JSON.stringify(PLUGIN_ID)},
  register(api) {
    const fs = require("node:fs");
    const log = (entry) => fs.appendFileSync(${JSON.stringify(runsLog)}, JSON.stringify(entry) + "\\n");
    api.on("before_dispatch", async (event) => {
      const content = String(event.content ?? "");
      if (content.includes("QA-EXEC-CLEANUP independent")) {
        const result = await api.runtime.subagent.run({
          sessionKey: ${JSON.stringify(TARGET_SESSION)},
          message: ${JSON.stringify(TURN_A_MESSAGE)},
          deliver: false,
        });
        log({ kind: "independent", runId: result.runId, at: Date.now() });
        return { handled: true, text: "QA-SPAWNED-INDEPENDENT " + result.runId };
      }
      if (content.includes("QA-EXEC-CLEANUP task")) {
        const result = await api.runtime.subagent.run({
          sessionKey: ${JSON.stringify(TARGET_SESSION)},
          message: ${JSON.stringify(TURN_B_MESSAGE)},
          deliver: false,
          completionDelivery: "current-requester",
        });
        log({ kind: "task", runId: result.runId, at: Date.now() });
        return { handled: true, text: "QA-SPAWNED-TASK " + result.runId };
      }
      return undefined;
    });
  },
};`,
    );
    // Model requests observed for the target session, used to assert the wake.
    const observedRequests: Array<{ input: InputItem[]; at: number }> = [];
    const failure = createDeferred<Error>();
    const provider: OpenAiResponsesModelServer = await startOpenAiResponsesModelServer({
      modelId: "qa-exec-cleanup",
      bindError: "provider bind failed",
      onRequest: async (request, response) => {
        try {
          const body = JSON.parse(await readBody(request)) as {
            instructions?: string;
            input: InputItem[];
          };
          if ((body.instructions ?? "").includes("session title")) {
            writeOpenAiResponsesText(response, {
              text: "Reports",
              messageId: "t",
              responseId: "t",
            });
            return;
          }
          const input = body.input ?? [];
          const lastUserIndex = input.findLastIndex(
            (item) => item.role === "user" && item.type !== "function_call_output",
          );
          const lastUserText = readText(input[lastUserIndex]?.content);
          const sinceUser = input.slice(lastUserIndex + 1);
          const hasToolOutput = sinceUser.some((item) => item.type === "function_call_output");
          if (lastUserText.includes("PLUGIN_TURN")) {
            if (!hasToolOutput) {
              writeToolCall(response, "exec", "turn-a", { command: commandA, background: true });
              return;
            }
            writeOpenAiResponsesText(response, {
              text: "A_TURN_DONE",
              messageId: "a",
              responseId: "a",
            });
            return;
          }
          if (lastUserText.includes("TASK_TURN")) {
            if (!hasToolOutput) {
              writeToolCall(response, "exec", "turn-b", { command: commandB, background: true });
              return;
            }
            writeOpenAiResponsesText(response, {
              text: "B_TASK_DONE",
              messageId: "b",
              responseId: "b",
            });
            return;
          }
          observedRequests.push({ input, at: Date.now() });
          writeOpenAiResponsesText(response, {
            text: "CHECK_DONE",
            messageId: "c",
            responseId: "c",
          });
        } catch (error) {
          failure.resolve(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
      },
    });
    const { createQaGatewayChild } = await import("../../../../extensions/qa-lab/api.js");
    const owner = createQaGatewayChild();
    let gateway: Awaited<ReturnType<typeof owner.start>> | undefined;
    const cleanup = async () => {
      await stopQaGatewayFixture(owner).catch(() => {});
      await provider?.close().catch(() => {});
    };
    try {
      gateway = await owner.start({
        repoRoot: process.cwd(),
        providerBaseUrl: `${provider.baseUrl}/v1`,
        primaryModel: "mock-openai/qa-exec-cleanup",
        alternateModel: "mock-openai/qa-exec-cleanup",
        transportBaseUrl: "http://127.0.0.1",
        controlUiEnabled: false,
        mutateConfig: (cfg) => ({
          ...cfg,
          tools: {
            ...cfg.tools,
            exec: { host: "gateway", security: "full", ask: "off" },
          },
          plugins: {
            ...cfg.plugins,
            allow: [...(cfg.plugins?.allow ?? []), PLUGIN_ID],
            load: { paths: [pluginRoot] },
            entries: {
              ...cfg.plugins?.entries,
              [PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
            },
          },
        }),
      });
      const call = (method: string, params: Record<string, unknown>, timeoutMs = 60_000) =>
        gateway!.call(method, params, { timeoutMs }) as Promise<Record<string, unknown>>;
      const sendChat = async (sessionKey: string, message: string) =>
        call("chat.send", {
          sessionKey,
          message,
          deliver: false,
          idempotencyKey: randomUUID(),
        });
      const readRuns = async () =>
        (await fs.readFile(runsLog, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { kind: string; runId: string; at: number });
      // Warm up the target session so the plugin turns continue an existing
      // non-Dashboard conversation.
      const warmup = await sendChat(TARGET_SESSION, "Warm up the reports session.");
      await call("agent.wait", { runId: warmup.runId, timeoutMs: 60_000 });
      // 1. A requesterless plugin turn starts a held background command (A).
      await sendChat(DRIVER_SESSION, "QA-EXEC-CLEANUP independent please");
      const runsAfterIndependent = await waitFor("independent plugin run spawn", async () => {
        const runs = await readRuns();
        return runs.some((run) => run.kind === "independent");
      }).then(() => readRuns());
      const runA = runsAfterIndependent.find((run) => run.kind === "independent")!;
      await call("agent.wait", { runId: runA.runId, timeoutMs: 90_000 });
      const pidA = await readPidFile(pidAFile);
      // The requesterless plugin turn has ended; its background command must
      // survive it and stay armed for the exit wake.
      await new Promise((resolve) => {
        setTimeout(resolve, 3_000);
      });
      expect(`pidA ${pidA} alive after requesterless plugin turn: ${isPidAlive(pidA)}`).toContain(
        "alive after requesterless plugin turn: true",
      );
      // 2. A requester-bound plugin task starts a held command (B) in the same
      // session; only its own command may stop when the task ends.
      await sendChat(DRIVER_SESSION, "QA-EXEC-CLEANUP task please");
      const runsAfterTask = await waitFor("requester-bound task spawn", async () => {
        const runs = await readRuns();
        return runs.some((run) => run.kind === "task");
      }).then(() => readRuns());
      const runB = runsAfterTask.find((run) => run.kind === "task")!;
      await call("agent.wait", { runId: runB.runId, timeoutMs: 90_000 });
      const pidB = await readPidFile(pidBFile);
      await new Promise((resolve) => {
        setTimeout(resolve, 3_000);
      });
      const bAlive = isPidAlive(pidB);
      const aAlive = isPidAlive(pidA);
      const mixed = `after requester-bound task ended: task pid ${pidB} alive=${bAlive}, independent pid ${pidA} alive=${aAlive}`;
      // The task-owned command is stopped by the task-end cleanup...
      expect(mixed).toContain(`task pid ${pidB} alive=false`);
      // ...while the requesterless plugin turn's command keeps running.
      expect(mixed).toContain(`independent pid ${pidA} alive=true`);
      // 3. The requester notice path: in this fixture the requester-bound
      // task's completion announce goes through the cleanup-failure path
      // (the takeover turn that created the requester context has already
      // ended, so no requester controller input is available — the same
      // outbound announce failure the linked gateway review observed). The
      // notice content itself is covered by the lifecycle suite's
      // describeEndedSubagentCommands assertions.
      // 4. Releasing A lets it exit normally and wakes the session exactly
      // once. The exit wake starts its own follow-up turn automatically - no
      // manual message is sent - so observe the automatic turn's input and
      // count the delivery occurrences in it.
      // Record the observation mark before the release so a wake delivered
      // while the PID-exit poll runs cannot be missed.
      const releaseMark = observedRequests.length;
      await fs.rm(latchA);
      await waitFor("command A exit", async () => !isPidAlive(pidA));
      await waitFor(
        "automatic completion wake turn",
        async () => {
          const found = observedRequests
            .slice(releaseMark)
            .find((entry) => JSON.stringify(entry.input).includes("Exec completed"));
          return found ?? (undefined as never);
        },
        60_000,
      );
      // Leave a window for a duplicate automatic delivery to show up, then count
      // the delivered events by their timestamps: exactly one completion wake.
      await new Promise((resolve) => {
        setTimeout(resolve, 8_000);
      });
      // Count the completion deliveries admitted as new inputs (the last user
      // message of each request): replayed transcript history sits before it,
      // so this counts deliveries, not repeated formatted text.
      let deliveryCount = 0;
      let lastDeliveryText = "";
      for (const entry of observedRequests.slice(releaseMark)) {
        const lastUser = entry.input.toReversed().find((item) => item.role === "user");
        const messageText = Array.isArray(lastUser?.content)
          ? lastUser!.content
              .map((part) => (part as { text?: unknown }).text)
              .filter((value): value is string => typeof value === "string")
              .join("")
          : "";
        const deliveries = [...messageText.matchAll(/Exec completed \([^)]*\):\nA_DONE_MARKER/g)];
        deliveryCount += deliveries.length;
        if (deliveries.length > 0) {
          lastDeliveryText = deliveries[0]![0]!;
        }
      }
      expect(deliveryCount, JSON.stringify(observedRequests.slice(releaseMark))).toBe(1);
      expect(lastDeliveryText).toContain("code 0");
      await fs.rm(latchB, { force: true });
    } catch (error) {
      if (gateway) {
        process.stderr.write(
          `\n===== gateway logs =====\n${gateway.logs().slice(-30_000)}\n===== end gateway logs =====\n`,
        );
      }
      await cleanup();
      throw error;
    } finally {
      await cleanup();
    }
    await Promise.race([
      failure.promise.then((error) => {
        throw error;
      }),
      Promise.resolve(),
    ]);
    if (signal.aborted) {
      throw new Error("test aborted");
    }
  },
);
