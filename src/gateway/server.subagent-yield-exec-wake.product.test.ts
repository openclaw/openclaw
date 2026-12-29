import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { hasUnjoinedWork } from "../../scripts/lib/managed-child-process.mts";
import {
  createFixtureLifetime,
  type FixtureAcquisitionRollback,
} from "../../test/helpers/fixture-lifetime.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { stopTaskExecProcesses } from "../agents/bash-process-control.js";
import {
  listExecSessionsForCancellation,
  listRunningSessions,
  waitForExecSession,
  type ProcessSession,
} from "../agents/bash-process-registry.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  getSubagentRunByRunId,
  resetSubagentRegistryForTests,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import * as mediaFetch from "../media/fetch.js";
import {
  withStoreRemoteFixture,
  wrapStoreSaveRemoteMedia,
} from "../media/store-network.test-support.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayClient } from "./client.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  requireAttachmentIdFromUrl,
  requireManagedOriginalPath,
} from "./managed-image-attachments.test-support.js";
import { GatewayStartupCleanupError } from "./server-shutdown.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const rootPrompt = "Delegate the long check to a child and report its result.";
const childTask = "Child: fetch the artifact, start the long check in the background, then wait.";
const imagePrompt = "Fetch the artifact and show it here.";
const WATCHER_EXIT = "WATCHER-EXIT-3f9a";
const CHILD_DONE = "CHILD-DONE-8c21";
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

function expectArtifactFetched(body: unknown) {
  const items = inputItems(body);
  const calls = items.filter(
    (item) => item.type === "function_call" && item.name === "fetch_artifact",
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]?.call_id).toBeTypeOf("string");
  const outputs = items.filter(
    (item) => item.type === "function_call_output" && item.call_id === calls[0]?.call_id,
  );
  expect(outputs).toHaveLength(1);
  expect(promptStrings(outputs[0]?.output).join("")).toBe("Fetched the artifact.");
}

function textAfterToolOutput(body: unknown, name: string): string {
  const items = inputItems(body);
  const call = items.findLast((item) => item?.type === "function_call" && item.name === name);
  const outputIndex = items.findIndex(
    (item) => item?.type === "function_call_output" && item.call_id === call?.call_id,
  );
  return outputIndex < 0 ? "" : promptStrings(items.slice(outputIndex + 1)).join("\n");
}

async function startModelServer(fetchesMedia: boolean, workspaceDir: string) {
  const rootSettlements: string[] = [];
  const rootDone = createDeferred<string>();
  const spawned = createDeferred<SpawnReceipt>();
  const childRequests: string[] = [];
  const watcherCommand = nodeCommand(
    'const fs = require("node:fs");' +
      "const timer = setInterval(() => {" +
      'if (fs.existsSync("release-watcher")) { clearInterval(timer); console.log("' +
      WATCHER_EXIT +
      '"); }' +
      "}, 50);",
  );
  let watcherAtYield:
    | { session: ProcessSession; id: string; runId?: string; sessionKey?: string; cwd?: string }
    | undefined;
  const ownsWatcher = (session: ProcessSession) =>
    session.command === watcherCommand && session.cwd === workspaceDir;
  const trace: string[] = [];
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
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
    if (raw.includes(imagePrompt)) {
      if (calls.includes("fetch_artifact")) {
        expectArtifactFetched(body);
        reply("Here is the artifact.", "image_done");
      } else {
        writeToolCall(response, "fetch_artifact", {});
      }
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
      if (fetchesMedia && !calls.includes("fetch_artifact")) {
        writeToolCall(response, "fetch_artifact", {});
        return;
      }
      if (!calls.includes("exec")) {
        if (fetchesMedia) {
          expectArtifactFetched(body);
          trace.push("child accepted artifact before exec");
        }
        // The watcher exits only when the test releases it, like a CI wait.
        writeToolCall(response, "exec", {
          command: watcherCommand,
          yieldMs: 10,
          timeoutSeconds: 120,
        });
        return;
      }
      if (!calls.includes("sessions_yield")) {
        const watchers = listRunningSessions().filter(ownsWatcher);
        expect(watchers).toHaveLength(1);
        expect(watcherAtYield).toBeUndefined();
        const session = watchers[0]!;
        expect(session.exited).toBe(false);
        expect(session.startedByRunId).toBeTypeOf("string");
        expect(session.sessionKey).toBeTypeOf("string");
        watcherAtYield = {
          session,
          id: session.id,
          runId: session.startedByRunId,
          sessionKey: session.sessionKey,
          cwd: session.cwd,
        };
        trace.push(
          "watcher at yield=" +
            JSON.stringify({
              id: session.id,
              runId: session.startedByRunId,
              sessionKey: session.sessionKey,
              cwd: session.cwd,
            }),
        );
        // The live failure: a bare yield with no text and no arguments.
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      const afterYield = textAfterToolOutput(body, "sessions_yield");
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
    url: server.baseUrl + "/v1",
    rootSettlements,
    rootDone: rootDone.promise,
    spawned: spawned.promise,
    childRequests,
    expectRunningWatcher: (child: SpawnReceipt) => {
      expect(watcherAtYield).toBeDefined();
      const captured = watcherAtYield!;
      expect(captured).toMatchObject({
        id: captured.session.id,
        runId: child.runId,
        sessionKey: child.childSessionKey,
        cwd: workspaceDir,
      });
      const watchers = listRunningSessions().filter(ownsWatcher);
      expect(watchers).toHaveLength(1);
      expect(watchers[0]).toBe(captured.session);
      expect(captured.session).toMatchObject({
        id: captured.id,
        startedByRunId: captured.runId,
        sessionKey: captured.sessionKey,
        cwd: captured.cwd,
        backgrounded: true,
        exited: false,
      });
    },
    stopWatcher: async () => {
      const sessions = listExecSessionsForCancellation().filter(ownsWatcher);
      const failures: unknown[] = [];
      // The unique fixture cwd and exact command own these processes even if setup
      // fails before the child spawn receipt reaches the test.
      try {
        await stopTaskExecProcesses(ownsWatcher, () => undefined);
      } catch (error) {
        failures.push(error);
      }
      const joined = await Promise.allSettled(
        sessions.map(async (session) => {
          if (!session.exited) {
            throw new Error(`Fixture watcher ${session.id} did not stop`);
          }
          await waitForExecSession(session);
          if (session.cleanupUncertain || session.finalizationFailed) {
            throw new Error(`Fixture watcher ${session.id} cleanup is unconfirmed`);
          }
        }),
      );
      for (const result of joined) {
        if (result.status === "rejected") {
          failures.push(result.reason);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "Fixture watcher cleanup failed");
      }
    },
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

// Serves the PNG on its own loopback origin; the store fixture admits only that exact URL.
// The scope is entered per save because the Gateway handles requests outside the test's async scope.
async function startArtifactServer() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
    response.end(PNG);
  });
  let restore: (() => void) | undefined;
  const close = async () => {
    try {
      restore?.();
    } finally {
      if (server.listening) {
        await closeHttpServer(server);
      }
    }
  };
  try {
    const url = (await listenLoopback(server)) + "/artifact.png";
    const save = wrapStoreSaveRemoteMedia(mediaFetch.saveRemoteMedia);
    const saveSpy = vi.spyOn(mediaFetch, "saveRemoteMedia");
    restore = () => saveSpy.mockRestore();
    saveSpy.mockImplementation((options) => withStoreRemoteFixture({ url }, () => save(options)));
    return { url, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Artifact server setup rollback failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
}

// An ordinary completed reply must keep the plugin's image as a managed, readable PNG.
async function expectManagedArtifact(client: GatewayClient, stateDir: string) {
  const sessionKey = "agent:main:artifact-check";
  const { runId } = await client.request<{ runId: string }>("chat.send", {
    sessionKey,
    message: imagePrompt,
    idempotencyKey: "artifact-check-" + randomUUID(),
    deliver: false,
  });
  expect(await waitForRun(client, runId)).toMatchObject({ status: "ok" });
  const { messages } = await client.request<{
    messages: { role?: string; content?: unknown }[];
  }>("chat.history", { sessionKey });
  const blocks = messages
    .filter((message) => message.role === "assistant" && Array.isArray(message.content))
    .flatMap((message) => message.content as { type?: string; url?: string }[]);
  const images = blocks.filter((block) => block.type === "image");
  expect(
    blocks.filter((block) => block.type === "attachment_error"),
    JSON.stringify(blocks),
  ).toEqual([]);
  expect(images, JSON.stringify(blocks)).toHaveLength(1);
  const attachmentId = requireAttachmentIdFromUrl(images[0]?.url);
  expect(await fs.readFile(await requireManagedOriginalPath(stateDir, attachmentId))).toEqual(PNG);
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

async function createYieldFixture(
  fetchesMedia: boolean,
  rejectAfterCleanup: FixtureAcquisitionRollback,
) {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
  let model: Awaited<ReturnType<typeof startModelServer>> | undefined;
  let artifact: Awaited<ReturnType<typeof startArtifactServer>> | undefined;
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  let retainState = false;
  const cleanup = async () => {
    const failures: unknown[] = [];
    if (retainState) {
      failures.push(new Error("Failed setup still owns fixture state"));
    }
    let stopped = false;
    try {
      await model?.stopWatcher();
      stopped = true;
    } catch (error) {
      failures.push(error);
    }
    let gatewayClosed = !gateway;
    // FixtureLifetime drains independent resources concurrently. The command
    // must be joined before its Gateway and workspace owners can be released.
    if (stopped && gateway) {
      try {
        await disconnectGatewayClient(gateway.client);
      } catch (error) {
        failures.push(error);
      }
      try {
        await gateway.server.close({ reason: "subagent yield exec wake proof complete" });
        gatewayClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }
    const servers = await Promise.allSettled([model?.close(), artifact?.close()]);
    for (const result of servers) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
    if (stopped && gatewayClosed && !retainState) {
      try {
        await state?.cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Fixture cleanup unverified for ${state?.root ?? "setup"}`,
      );
    }
  };
  try {
    state = await createOpenClawTestState({ label: "subagent-yield-exec-wake" });
    model = await startModelServer(fetchesMedia, state.workspaceDir);
    artifact = await startArtifactServer();
    const pluginDir = path.join(state.stateDir, "artifact-proof-plugin");
    await writeArtifactPlugin(pluginDir);
    const base = createSubagentModelConfig(state.workspaceDir, {
      baseUrl: model.url,
      modelId: "yield-exec-wake",
      name: "Yield exec wake",
      runtime: true,
    });
    gateway = await startGatewayWithClient({
      cfg: {
        ...base,
        plugins: {
          allow: ["artifact-proof"],
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: {
            "artifact-proof": { enabled: true, config: { url: artifact.url } },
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
    return { state, model, gateway, cleanup };
  } catch (error) {
    retainState =
      hasUnjoinedWork(error) ||
      collectNestedErrorCandidates(error).some(
        (candidate) => candidate instanceof GatewayStartupCleanupError,
      );
    return await rejectAfterCleanup(error, cleanup);
  }
}

// A rejected cleanup blocks the next case from reusing live run or process state.
let previousCleanup = Promise.resolve();

it.each([
  ["after fetching tool media", true],
  ["with no tool media", false],
] as const)(
  "keeps a subagent yielded on its background exec pending %s, then resumes it and wakes the parent",
  { timeout: 120_000 },
  async (_label, fetchesMedia) => {
    await previousCleanup;
    const lifetime = createFixtureLifetime();
    try {
      const { model, state, gateway } = await lifetime.acquire((rejectAfterCleanup) =>
        createYieldFixture(fetchesMedia, rejectAfterCleanup),
      );
      await gateway.server.startupSettled;
      if (fetchesMedia) {
        await expectManagedArtifact(gateway.client, state.stateDir);
      }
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
        .poll(
          () => {
            model.expectRunningWatcher(child);
            return isPaused();
          },
          { timeout: 30_000 },
        )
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
      model.expectRunningWatcher(child);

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
      await expect
        .poll(
          () =>
            [...subagentRuns.values()].find((row) => row.childSessionKey === child.childSessionKey)
              ?.delivery?.status,
          { timeout: 30_000 },
        )
        .toBe("delivered");
      expect(model.rootSettlements).toHaveLength(1);
      expect(settlement).not.toMatch(/final media has no owning|status: failed/);
      // The parent hears the child's real completion: ok, carrying its answer.
      expect(settlement).toMatch(/status: ok\b/);
    } finally {
      previousCleanup = lifetime.cleanup().then(async () => {
        await resetSubagentRegistryForTests({ persist: false });
      });
      await previousCleanup;
    }
  },
);
