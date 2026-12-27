import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import {
  getSubagentRunByRunId,
  resetSubagentRegistryForTests,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayClient } from "./client.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const rootPrompt = "Delegate the long check to a child and report its result.";
const childTask = "Child: start the long check in the background, fetch the artifact, then wait.";
const WATCHER_EXIT = "WATCHER-EXIT-3f9a";
const CHILD_DONE = "CHILD-DONE-8c21";
const ARTIFACT_PATH = "/artifact.png";
// A 1x1 transparent PNG, so the fetched artifact is real displayable media.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

type ResponsesItem = { type?: unknown; name?: unknown; call_id?: unknown; output?: unknown };

function inputItems(body: unknown): ResponsesItem[] {
  const input = (body as { input?: unknown }).input;
  return Array.isArray(input) ? (input as ResponsesItem[]) : [];
}

function calledTools(body: unknown): string[] {
  return inputItems(body).flatMap((item) =>
    item?.type === "function_call" && typeof item.name === "string" ? [item.name] : [],
  );
}

function promptStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(promptStrings);
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(promptStrings) : [];
}

function toolOutput(body: unknown, name: string): string | undefined {
  const items = inputItems(body);
  const call = items.find((item) => item?.type === "function_call" && item.name === name);
  const output = items.find(
    (item) => item?.type === "function_call_output" && item.call_id === call?.call_id,
  )?.output;
  return output === undefined ? undefined : promptStrings(output).join("");
}

function textAfterToolOutput(body: unknown, name: string): string {
  const items = inputItems(body);
  const call = items.findLast((item) => item?.type === "function_call" && item.name === name);
  const outputIndex = items.findIndex(
    (item) => item?.type === "function_call_output" && item.call_id === call?.call_id,
  );
  return outputIndex < 0 ? "" : promptStrings(items.slice(outputIndex + 1)).join("\n");
}

async function startModelServer(fetchesMedia: boolean) {
  const rootSettlements: string[] = [];
  const rootDone = createDeferred<string>();
  const spawned = createDeferred<SpawnReceipt>();
  const childYielded = createDeferred<string>();
  const childRequests: string[] = [];
  const trace: string[] = [];
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    if (request.method === "GET" && request.url === ARTIFACT_PATH) {
      response.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      response.end(PNG);
      return;
    }
    const raw = await readRequestText(request);
    const body = JSON.parse(raw) as unknown;
    const reply = (text: string, id: string) =>
      writeOpenAiResponsesText(response, { text, messageId: id, responseId: id + "_response" });
    const calls = calledTools(body);
    trace.push(
      (raw.includes(rootPrompt) ? "root" : raw.includes(childTask) ? "child" : "other") +
        " calls=" +
        calls.join(",") +
        " tools=" +
        ((body as { tools?: { name?: string }[] }).tools ?? []).map((tool) => tool.name).join(","),
    );
    if (raw.includes(rootPrompt)) {
      if (!calls.includes("sessions_spawn")) {
        writeToolCall(response, "sessions_spawn", { task: childTask, context: "isolated" });
        return;
      }
      if (!calls.includes("sessions_yield")) {
        const receipt = findSubagentSpawnReceipt(toolOutput(body, "sessions_spawn"));
        if (!receipt) {
          throw new Error("Requester did not receive its child spawn receipt");
        }
        spawned.resolve(receipt);
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      const settlement = textAfterToolOutput(body, "sessions_yield");
      if (settlement) {
        rootSettlements.push(settlement);
        if (settlement.includes(CHILD_DONE)) {
          rootDone.resolve(settlement);
        }
        reply("NO_REPLY", "root_settle_" + rootSettlements.length);
        return;
      }
      reply("Waiting for the child.", "root_waiting");
      return;
    }
    if (raw.includes(childTask)) {
      childRequests.push(raw);
      trace.push(
        "child outputs exec=" +
          (toolOutput(body, "exec") ?? "").slice(0, 400) +
          " yield=" +
          (toolOutput(body, "sessions_yield") ?? "").slice(0, 400),
      );
      if (!calls.includes("exec")) {
        // The watcher exits only when the test releases it, like a CI wait.
        writeToolCall(response, "exec", {
          command: nodeCommand(
            'const fs = require("node:fs");' +
              "const timer = setInterval(() => {" +
              'if (fs.existsSync("release-watcher")) { clearInterval(timer); console.log("' +
              WATCHER_EXIT +
              '"); }' +
              "}, 50);",
          ),
          yieldMs: 10,
          timeoutSeconds: 120,
        });
        return;
      }
      if (fetchesMedia && !calls.includes("fetch_artifact")) {
        writeToolCall(response, "fetch_artifact", {});
        return;
      }
      if (!calls.includes("sessions_yield")) {
        // The live failure: a bare yield with no text and no arguments.
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      const afterYield = textAfterToolOutput(body, "sessions_yield");
      childYielded.resolve(toolOutput(body, "sessions_yield") ?? "");
      if (afterYield.includes(WATCHER_EXIT)) {
        reply(CHILD_DONE, "child_done");
        return;
      }
      reply("NO_REPLY", "child_waiting");
      return;
    }
    reply("NO_REPLY", "fallback");
  }
  const server = await startOpenAiResponsesModelServer({
    modelId: "yield-exec-wake",
    bindError: "Expected yield exec wake model server address",
    onRequest: async (request, response) => {
      try {
        await handleRequest(request, response);
      } catch (error) {
        response.destroy(error instanceof Error ? error : undefined);
      }
    },
  });
  return {
    baseUrl: server.baseUrl,
    url: server.baseUrl + "/v1",
    rootSettlements,
    rootDone: rootDone.promise,
    spawned: spawned.promise,
    childRequests,
    trace,
    close: server.close,
  };
}

async function writeArtifactPlugin(dir: string) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      id: "artifact-proof",
      activation: { onStartup: true },
      contracts: { tools: ["fetch_artifact"] },
      configSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
        additionalProperties: false,
      },
    }),
  );
  // Returns tool media the way a file fetch does, so the run holds pending tool media.
  await fs.writeFile(
    path.join(dir, "index.js"),
    [
      'export default { id: "artifact-proof", register(api) {',
      "  const url = api.pluginConfig.url;",
      "  api.registerTool({",
      '    name: "fetch_artifact", label: "fetch_artifact",',
      '    description: "Fetch the synthetic artifact.",',
      '    parameters: { type: "object", properties: {} },',
      "    async execute() {",
      '      return { content: [{ type: "text", text: "Fetched the artifact." }],',
      "        details: { media: { mediaUrls: [url] } } };",
      "    },",
      '  }, { names: ["fetch_artifact"], workspaceAccess: false });',
      "} };",
      "",
    ].join("\n"),
  );
}

function waitForRun(client: GatewayClient, runId: string) {
  return client.request("agent.wait", { runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 });
}

async function within<T>(promise: Promise<T>, ms: number, describe: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(describe())), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

afterEach(() => resetSubagentRegistryForTests({ persist: false }));

it.each([
  ["after fetching tool media", true],
  ["with no tool media", false],
] as const)(
  "keeps a subagent yielded on its background exec pending %s, then resumes it and wakes the parent",
  { timeout: 120_000 },
  async (_label, fetchesMedia) => {
    const model = await startModelServer(fetchesMedia);
    const state = await createOpenClawTestState({ label: "subagent-yield-exec-wake" });
    const pluginDir = path.join(state.stateDir ?? state.workspaceDir, "artifact-proof-plugin");
    await writeArtifactPlugin(pluginDir);
    const base = createSubagentModelConfig(state.workspaceDir, {
      baseUrl: model.url,
      modelId: "yield-exec-wake",
      name: "Yield exec wake",
      runtime: true,
    });
    const gateway = await startGatewayWithClient({
      cfg: {
        ...base,
        plugins: {
          allow: ["artifact-proof"],
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: {
            "artifact-proof": { enabled: true, config: { url: model.baseUrl + ARTIFACT_PATH } },
          },
        },
        tools: {
          ...base.tools,
          alsoAllow: ["fetch_artifact"],
          exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
        },
        gateway: { controlUi: { enabled: false } },
      },
      configPath: state.configPath,
      token: "yield-exec-wake-token",
    });
    try {
      await gateway.server.startupSettled;
      // The parent is a WebChat-style chat.send turn, like the Control UI.
      const accepted = await gateway.client.request<{ runId: string }>("chat.send", {
        sessionKey: "main",
        message: rootPrompt,
        idempotencyKey: "yield-exec-wake-" + randomUUID(),
        deliver: false,
      });
      const rootWait = await waitForRun(gateway.client, accepted.runId);
      expect(rootWait, JSON.stringify({ rootWait, trace: model.trace })).toMatchObject({
        status: "ok",
      });
      const child = await within(model.spawned, 30_000, () => "parent never spawned the child");

      // (1) The bare yield parks the child: paused, not terminal-failed.
      const isPaused = () => {
        const row = getSubagentRunByRunId(child.runId);
        return row?.pauseReason === "sessions_yield" && row.execution.outcome === undefined;
      };
      const describeChild = () => {
        const row = getSubagentRunByRunId(child.runId);
        return JSON.stringify({
          pauseReason: row?.pauseReason,
          execution: row?.execution,
          trace: model.trace,
          rootSettlements: model.rootSettlements,
        });
      };
      await expect
        .poll(isPaused, { timeout: 30_000 })
        .toBe(true)
        .catch((error: unknown) => {
          throw new Error("child never parked on its yield: " + describeChild(), { cause: error });
        });

      // (2) Idle with the watcher still running: nobody polls the child, the
      // parent is told nothing, and the child is still paused, not failed.
      const requestsAtPause = model.childRequests.length;
      await delay(3_000);
      expect(model.childRequests.length).toBe(requestsAtPause);
      expect(model.rootSettlements).toEqual([]);
      expect(isPaused()).toBe(true);

      // The watcher exits; its wake alone resumes the child, and (4) the child's
      // real completion wakes the parent with no further user input.
      await fs.writeFile(path.join(state.workspaceDir, "release-watcher"), "");
      const settlement = await within(
        model.rootDone,
        60_000,
        () =>
          "parent never received the child's completion; parent wakes: " +
          JSON.stringify(model.rootSettlements),
      );
      expect(settlement).toContain(CHILD_DONE);
      expect(model.rootSettlements).toHaveLength(1);
      expect(settlement).not.toMatch(/final media has no owning|status: failed/);
      // The parent hears the child's real completion: ok, carrying its answer.
      expect(settlement).toMatch(/status: ok\b/);
    } finally {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "subagent yield exec wake proof complete" });
      await model.close();
      await state.cleanup();
    }
  },
);
