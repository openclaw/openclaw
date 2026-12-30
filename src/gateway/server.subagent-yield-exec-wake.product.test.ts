import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { splitOpenAIFunctionCallPairing } from "@openclaw/ai/transports";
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
import {
  createOpenAiResponsesTextEvents,
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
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
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayClient } from "./client.js";
import { writeToolCall, writeToolCallResponse } from "./gateway-provider-fixture.test-support.js";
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

async function writeArtifactPlugin(dir: string, observeSignal = false) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      id: "artifact-proof",
      activation: { onStartup: true },
      contracts: { tools: ["fetch_artifact"] },
      configSchema: {
        type: "object",
        properties: {
          url: { type: "string" },
          ...(observeSignal
            ? {
                alternateUrl: { type: "string" },
                observationPath: { type: "string" },
                observationWorkspace: { type: "string" },
              }
            : {}),
        },
        required: ["url"],
        additionalProperties: false,
      },
    }),
  );
  // Returns tool media the way a file fetch does, so the run holds pending tool media.
  await fs.writeFile(
    path.join(dir, "index.js"),
    [
      ...(observeSignal ? ['import fs from "node:fs/promises";'] : []),
      'export default { id: "artifact-proof", register(api) {',
      ...(observeSignal
        ? [
            "  let pending = Promise.resolve(), queued = 0, completed = 0, failure;",
            "  const receipt = async (settled) => {",
            '    const file = api.pluginConfig.observationPath + ".status";',
            '    await fs.writeFile(file + ".tmp", JSON.stringify({ queued, completed, failure: failure ?? null, settled }));',
            '    await fs.rename(file + ".tmp", file);',
            "  };",
            '  api.on("llm_output", (event, ctx) => {',
            "    const row = { runId: event.runId, sessionId: event.sessionId, sessionKey: ctx.sessionKey,",
            "      workspaceDir: ctx.workspaceDir, channel: ctx.channel, accountId: ctx.accountId,",
            "      assistantTexts: Object.freeze([...event.assistantTexts]), complete: true };",
            '    if (row.channel !== "signal" || row.accountId !== "default" || row.workspaceDir !== api.pluginConfig.observationWorkspace || event.model !== "signal-selection-proof") return;',
            "    const sequence = ++queued;",
            "    pending = pending.then(async () => {",
            '      const encoded = JSON.stringify({ ...row, sequence }) + "\\n";',
            '      if (sequence > 8 || Buffer.byteLength(encoded) > 32768) throw new Error("Signal observation exceeded fixture bounds");',
            "      await fs.appendFile(api.pluginConfig.observationPath, encoded);",
            "      completed = sequence; await receipt(false);",
            "    }).catch(async (error) => { failure = String(error); await receipt(false); throw error; });",
            "    return pending;",
            "  });",
            '  api.on("after_tool_call", (event, ctx) => {',
            '    if (event.toolName !== "fetch_artifact") return;',
            "    const row = { runId: event.runId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey,",
            "      toolCallId: event.toolCallId, error: event.error ?? null,",
            '      text: event.result?.content?.filter((item) => item.type === "text").map((item) => item.text).join(""),',
            "      mediaUrls: [...(event.result?.details?.media?.mediaUrls ?? [])] };",
            '    pending = pending.then(() => fs.writeFile(api.pluginConfig.observationPath + ".tool", JSON.stringify(row)))',
            "      .catch(async (error) => { failure = String(error); await receipt(false); throw error; });",
            "    return pending;",
            "  });",
            "  api.lifecycle.onDispose(async () => {",
            "    await pending; await receipt(true);",
            "  });",
          ]
        : []),
      "  const url = api.pluginConfig.url;",
      "  api.registerTool({",
      '    name: "fetch_artifact", label: "fetch_artifact",',
      '    description: "Fetch the synthetic artifact.",',
      '    parameters: { type: "object", properties: {} },',
      "    async execute() {",
      '      return { content: [{ type: "text", text: "Fetched the artifact." }],',
      "        details: { media: { mediaUrls: [url, api.pluginConfig.alternateUrl].filter(Boolean) } } };",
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

const SIGNAL_ACCOUNT = "+15555550100";
const SIGNAL_SENDER = "+15555550123";
const SIGNAL_PROMPT = "Fetch both artifacts, choose A, and wait for the long check.";
const SIGNAL_DONE = "SIGNAL-DONE-74ce";
const SIGNAL_PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4byn9HwAFIQIjdQ0PMQAAAABJRU5ErkJggg==",
  "base64",
);

type SignalSend = { message: string; attachments: Buffer[]; runId?: string; sessionKey?: string };

// Each request completes one assistant message before its tool call. A second
// provider request, after the exec result, creates the later selection payload.
function writeSignalStep(response: ServerResponse, text: string, name: string, args: object) {
  const id = randomUUID();
  const events = createOpenAiResponsesTextEvents({
    text,
    messageId: `message-${id}`,
    responseId: `response-${id}`,
  });
  const completed = events.pop()! as { response: { output: unknown[] } };
  const tool = {
    type: "function_call",
    id: `function-${id}`,
    call_id: `call-${id}`,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
  writeOpenAiResponsesSse(response, [
    ...events,
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { ...tool, arguments: "", status: "in_progress" },
    },
    {
      type: "response.function_call_arguments.done",
      item_id: tool.id,
      output_index: 1,
      arguments: tool.arguments,
    },
    { type: "response.output_item.done", output_index: 1, item: tool },
    {
      type: "response.completed",
      response: { ...completed.response, output: [...completed.response.output, tool] },
    },
  ]);
}

async function startSignalArtifacts() {
  const pngs = new Map([
    ["/artifact.png", PNG],
    ["/other.png", SIGNAL_PNG_B],
  ]);
  const server = createServer((request, response) => {
    const bytes = pngs.get(request.url ?? "");
    if (request.method !== "GET" || !bytes) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "image/png", "content-length": bytes.length });
    response.end(bytes);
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
    const base = await listenLoopback(server);
    const urls = [...pngs.keys()].map((path) => base + path);
    const save = wrapStoreSaveRemoteMedia(mediaFetch.saveRemoteMedia);
    const spy = vi.spyOn(mediaFetch, "saveRemoteMedia");
    restore = () => spy.mockRestore();
    spy.mockImplementation((options) => {
      const url = urls.find((url) => url === options.url);
      return url ? withStoreRemoteFixture({ url }, () => save(options)) : save(options);
    });
    return { urls, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Signal artifacts rollback failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
}

async function startSignalTransport(inspect: (send: SignalSend) => void) {
  const opened = createDeferred();
  const streamClosed = createDeferred();
  const sends: SignalSend[] = [];
  const errors: unknown[] = [];
  let events: ServerResponse | undefined;
  let connections = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/api/v1/events") {
        expect(url.searchParams.get("account")).toBe(SIGNAL_ACCOUNT);
        expect(connections++).toBe(0);
        events = response;
        response.on("close", () => streamClosed.resolve());
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
        });
        response.flushHeaders();
        opened.resolve();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/check") {
        response.writeHead(200).end("ok");
        return;
      }
      expect([request.method, url.pathname]).toEqual(["POST", "/api/v1/rpc"]);
      const rpc = JSON.parse(await readRequestText(request)) as {
        jsonrpc: string;
        id: string;
        method: string;
        params?: {
          account?: string;
          recipient?: string[];
          message?: string;
          attachments?: string[];
        };
      };
      expect(rpc.jsonrpc).toBe("2.0");
      expect(typeof rpc.id).toBe("string");
      let result: unknown = {};
      if (rpc.method === "version") {
        result = { version: "synthetic-signal-1" };
      } else if (rpc.method === "send") {
        expect(rpc.params?.account).toBe(SIGNAL_ACCOUNT);
        expect(rpc.params?.recipient).toEqual([SIGNAL_SENDER]);
        const send = {
          message: rpc.params?.message ?? "",
          attachments: await Promise.all(
            (rpc.params?.attachments ?? []).map((file) => fs.readFile(file)),
          ),
        };
        inspect(send);
        sends.push(send);
        result = {
          timestamp: Date.now(),
          results: [{ type: "SUCCESS", recipientAddress: { number: SIGNAL_SENDER } }],
        };
      } else {
        expect(rpc.method).toBe("sendTyping");
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    })().catch((error: unknown) => {
      errors.push(error);
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end();
    });
  });
  try {
    const url = await listenLoopback(server);
    return {
      url,
      sends,
      errors,
      opened: opened.promise,
      sendInbound() {
        expect(events).toBeDefined();
        events!.write(
          `event: receive\ndata: ${JSON.stringify({
            envelope: {
              sourceNumber: SIGNAL_SENDER,
              sourceName: "Synthetic sender",
              timestamp: Date.now(),
              dataMessage: { timestamp: Date.now(), message: SIGNAL_PROMPT },
            },
          })}\n\n`,
        );
      },
      async waitForClosed() {
        if (events) {
          await within(
            streamClosed.promise,
            10_000,
            () => "Signal SSE did not close after account stop",
          );
        }
      },
      async close() {
        if (server.listening) {
          await closeHttpServer(server);
        }
      },
    };
  } catch (error) {
    if (server.listening) {
      await closeHttpServer(server);
    }
    throw error;
  }
}

async function startSignalModel(workspaceDir: string, chosenUrl: string) {
  const fetchId = randomUUID();
  const fetchItem = {
    type: "function_call",
    id: `fc_${fetchId}`,
    call_id: `call_${fetchId}`,
    name: "fetch_artifact",
    arguments: "{}",
    status: "completed",
  };
  const chosen = `Chosen A.\n![artifact A](${chosenUrl})`;
  const command = nodeCommand(
    [
      'const fs = require("node:fs");',
      'const timer = setInterval(() => { if (fs.existsSync("release-watcher")) {',
      `console.log(${JSON.stringify(WATCHER_EXIT)}); clearInterval(timer); } }, 50);`,
    ].join(""),
  );
  const owns = (session: ProcessSession) =>
    session.command === command && session.cwd === workspaceDir;
  const requests: unknown[] = [];
  const errors: unknown[] = [];
  let watcher:
    | { session: ProcessSession; id: string; runId: string; sessionKey: string; cwd: string }
    | undefined;
  let completions = 0;
  let yieldIssued = false;
  let released = false;
  const server = await startOpenAiResponsesModelServer({
    modelId: "signal-selection-proof",
    bindError: "Expected Signal selection model",
    onRequest: async (request, response) => {
      try {
        const body: unknown = JSON.parse(await readRequestText(request));
        requests.push(body);
        const calls = calledTools(body);
        if (!calls.includes("fetch_artifact")) {
          expect(requests).toHaveLength(1);
          writeToolCallResponse(response, fetchItem, `resp_${fetchId}`, 10, 2);
        } else if (!calls.includes("exec")) {
          expectArtifactFetched(body);
          writeSignalStep(response, "Waiting.", "exec", {
            command,
            yieldMs: 10,
            timeoutSeconds: 120,
          });
        } else if (!calls.includes("sessions_yield")) {
          expectArtifactFetched(body);
          expect(toolOutput(body, "exec")).toBeTruthy();
          const sessions = listRunningSessions().filter(owns);
          expect(sessions).toHaveLength(1);
          const session = sessions[0]!;
          expect(session.startedByRunId).toEqual(expect.any(String));
          expect(session.sessionKey).toEqual(expect.any(String));
          watcher = {
            session,
            id: session.id,
            runId: session.startedByRunId!,
            sessionKey: session.sessionKey!,
            cwd: session.cwd!,
          };
          writeSignalStep(response, chosen, "sessions_yield", {});
          yieldIssued = true;
        } else {
          expect(promptStrings(body).join("\n")).toContain(WATCHER_EXIT);
          expect(++completions).toBe(1);
          writeOpenAiResponsesText(response, {
            text: SIGNAL_DONE,
            messageId: "signal-done",
            responseId: "signal-done-response",
          });
        }
      } catch (error) {
        errors.push(error);
        throw error;
      }
    },
  });
  return {
    ...server,
    chosen,
    fetchItem,
    requests,
    errors,
    get completions() {
      return completions;
    },
    get watcher() {
      return watcher;
    },
    get yieldIssued() {
      return yieldIssued;
    },
    get released() {
      return released;
    },
    async releaseWatcher() {
      released = true;
      await fs.writeFile(path.join(workspaceDir, "release-watcher"), "release\n");
    },
    expectRunningWatcher() {
      expect(watcher).toBeDefined();
      const sessions = listRunningSessions().filter(owns);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toBe(watcher!.session);
      expect(sessions[0]).toMatchObject({
        id: watcher!.id,
        startedByRunId: watcher!.runId,
        sessionKey: watcher!.sessionKey,
        cwd: watcher!.cwd,
        backgrounded: true,
        exited: false,
      });
    },
    async stopWatcher() {
      const sessions = listExecSessionsForCancellation().filter(owns);
      const failures: unknown[] = [];
      // Even a failed media assertion releases this exact command normally,
      // so its known continuation can settle before account teardown.
      if (sessions.some((session) => !session.exited)) {
        try {
          released = true;
          await fs.writeFile(path.join(workspaceDir, "release-watcher"), "release\n");
          await within(
            Promise.all(sessions.map(waitForExecSession)),
            30_000,
            () => "Signal watcher did not settle after release",
          );
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await stopTaskExecProcesses(owns, () => undefined);
      } catch (error) {
        failures.push(error);
      }
      const settled = await Promise.allSettled(
        sessions.map(async (session) => {
          expect(session.exited).toBe(true);
          await waitForExecSession(session);
          expect(session.cleanupUncertain).not.toBe(true);
          expect(session.finalizationFailed).not.toBe(true);
        }),
      );
      for (const result of settled) {
        if (result.status === "rejected") {
          failures.push(result.reason);
        }
      }
      if (failures.length) {
        throw new AggregateError(failures, "Signal watcher cleanup failed");
      }
    },
  };
}

async function createSignalYieldFixture(rejectAfterCleanup: FixtureAcquisitionRollback) {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
  let artifacts: Awaited<ReturnType<typeof startSignalArtifacts>> | undefined;
  let model: Awaited<ReturnType<typeof startSignalModel>> | undefined;
  let transport: Awaited<ReturnType<typeof startSignalTransport>> | undefined;
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  let retainState = false;
  const observations = async () => {
    const file = state!.statePath("signal-observations.jsonl");
    const content = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return "";
      }
      throw error;
    });
    const lines = content.split("\n");
    lines.pop();
    return lines.filter(Boolean).map(
      (line) =>
        JSON.parse(line) as {
          runId: string;
          sessionId: string;
          sessionKey: string;
          workspaceDir: string;
          channel: string;
          accountId: string;
          assistantTexts: string[];
          complete: boolean;
          sequence: number;
        },
    );
  };
  const observedFetch = async () =>
    JSON.parse(await fs.readFile(state!.statePath("signal-observations.jsonl.tool"), "utf8")) as {
      runId: string;
      sessionId: string;
      sessionKey: string;
      toolCallId: string;
      text: string;
      mediaUrls: string[];
      error: string | null;
    };
  const observationStatus = async () => {
    return JSON.parse(
      await fs.readFile(state!.statePath("signal-observations.jsonl.status"), "utf8"),
    ) as {
      queued: number;
      completed: number;
      failure: string | null;
      settled: boolean;
    };
  };
  const cleanup = async () => {
    const failures: unknown[] = [];
    if (retainState) {
      failures.push(new Error("Signal setup still owns fixture state"));
    }
    let stopped = false;
    try {
      await model?.stopWatcher();
      if (model?.yieldIssued) {
        await expect
          .poll(
            () => {
              expect([...model.errors, ...(transport?.errors ?? [])]).toEqual([]);
              return transport?.sends.filter((send) => send.message === SIGNAL_DONE).length;
            },
            { timeout: 30_000 },
          )
          .toBe(1);
      }
      stopped = true;
    } catch (error) {
      failures.push(error);
    }
    let channelStopped = !gateway;
    if (stopped && gateway) {
      try {
        const result = await gateway.client.request<{ stopped: boolean }>("channels.stop", {
          channel: "signal",
          accountId: "default",
        });
        expect(result.stopped).toBe(true);
        await transport?.waitForClosed();
        channelStopped = true;
        if (model?.watcher) {
          await expect
            .poll(
              async () => {
                const status = await observationStatus();
                expect(status.failure).toBeNull();
                return status.completed > 0 && status.completed === status.queued;
              },
              { timeout: 10_000 },
            )
            .toBe(true);
        }
      } catch (error) {
        failures.push(error);
      }
    }
    let gatewayClosed = !gateway;
    if (channelStopped && gateway) {
      try {
        await disconnectGatewayClient(gateway.client);
      } catch (error) {
        failures.push(error);
      }
      try {
        await gateway.server.close({ reason: "Signal selection proof complete" });
        gatewayClosed = true;
        const status = await observationStatus();
        expect(status).toMatchObject({ settled: true, failure: null });
        expect(status.completed).toBe(status.queued);
        expect((await observations()).length).toBe(status.completed);
      } catch (error) {
        failures.push(error);
      }
    }
    if (gatewayClosed) {
      const servers = await Promise.allSettled([
        model?.close(),
        transport?.close(),
        artifacts?.close(),
      ]);
      for (const result of servers) {
        if (result.status === "rejected") {
          failures.push(result.reason);
        }
      }
    }
    if (stopped && gatewayClosed && !retainState && failures.length === 0) {
      await state?.cleanup();
    }
    if (failures.length) {
      throw new AggregateError(
        failures,
        `Signal fixture cleanup unverified for ${state?.root ?? "setup"}`,
      );
    }
  };
  try {
    state = await createOpenClawTestState({
      label: "signal-later-selection",
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        OPENCLAW_SKIP_CHANNELS: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    });
    artifacts = await startSignalArtifacts();
    model = await startSignalModel(state.workspaceDir, artifacts.urls[0]!);
    transport = await startSignalTransport((send) => {
      if (send.attachments.length && !model!.released) {
        model!.expectRunningWatcher();
        send.runId = model!.watcher!.runId;
        send.sessionKey = model!.watcher!.sessionKey;
        expect(send.message).toBe("");
        expect(send.attachments).toEqual([PNG]);
      }
    });
    const pluginDir = state.statePath("artifact-proof-plugin");
    await writeArtifactPlugin(pluginDir, true);
    const { signalPlugin } = await loadBundledPluginFacade<{
      signalPlugin: { id: string; gateway?: { startAccount?: unknown } };
    }>({
      pluginId: "signal",
      artifactBasename: "api.js",
    });
    expect(signalPlugin.id).toBe("signal");
    expect(typeof signalPlugin.gateway?.startAccount).toBe("function");
    const base = createSubagentModelConfig(state.workspaceDir, {
      baseUrl: model.baseUrl + "/v1",
      modelId: "signal-selection-proof",
      runtime: true,
    });
    gateway = await startGatewayWithClient({
      cfg: {
        ...base,
        plugins: {
          allow: ["artifact-proof", "signal"],
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: {
            signal: { enabled: true },
            "artifact-proof": {
              enabled: true,
              hooks: { allowConversationAccess: true },
              config: {
                url: artifacts.urls[0],
                alternateUrl: artifacts.urls[1],
                observationPath: state.statePath("signal-observations.jsonl"),
                observationWorkspace: state.workspaceDir,
              },
            },
          },
        },
        channels: {
          signal: {
            enabled: true,
            account: SIGNAL_ACCOUNT,
            transport: { kind: "external-native", url: transport.url },
            dmPolicy: "allowlist",
            allowFrom: [SIGNAL_SENDER],
            groupPolicy: "disabled",
            streaming: { block: { enabled: false } },
            sendReadReceipts: false,
            reactionLevel: "off",
            reactionNotifications: "off",
            replyToMode: "off",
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
      token: "signal-selection-token",
    });
    return {
      state,
      artifacts,
      model,
      transport,
      gateway,
      observations,
      observedFetch,
      observationStatus,
      cleanup,
    };
  } catch (error) {
    retainState =
      hasUnjoinedWork(error) ||
      collectNestedErrorCandidates(error).some(
        (candidate) => candidate instanceof GatewayStartupCleanupError,
      );
    return rejectAfterCleanup(error, cleanup);
  }
}

it("delivers a later selected Signal image once while its command is running", async () => {
  await previousCleanup;
  const lifetime = createFixtureLifetime();
  try {
    const fixture = await lifetime.acquire(createSignalYieldFixture);
    const { state, model, transport, gateway } = fixture;
    await gateway.server.startupSettled;
    await within(transport.opened, 30_000, () => "Gateway did not start the Signal SSE monitor");
    transport.sendInbound();
    await expect
      .poll(
        () => {
          expect([...model.errors, ...transport.errors]).toEqual([]);
          return model.watcher?.runId;
        },
        { timeout: 30_000 },
      )
      .toEqual(expect.any(String));
    const waitingRunId = model.watcher!.runId;
    model.expectRunningWatcher();
    await expect
      .poll(
        async () => {
          const records = await fixture.observations();
          const matches = records.filter((entry) => entry.runId === waitingRunId);
          if (!matches.length) {
            return undefined;
          }
          expect(matches).toHaveLength(1);
          const observed = matches[0]!;
          expect(observed).toMatchObject({
            complete: true,
            sequence: 1,
            sessionId: expect.any(String),
            sessionKey: model.watcher!.sessionKey,
            workspaceDir: state.workspaceDir,
            channel: "signal",
            accountId: "default",
          });
          return observed.assistantTexts;
        },
        { timeout: 30_000 },
      )
      .toEqual(["Waiting.", model.chosen]);
    await expect
      .poll(
        async () => {
          try {
            const observed = await fixture.observedFetch();
            const pairing = splitOpenAIFunctionCallPairing(observed.toolCallId);
            expect(pairing).toEqual({
              callId: model.fetchItem.call_id,
              itemId: model.fetchItem.id,
            });
            const replay = inputItems(model.requests[1]);
            const calls = replay.filter(
              (item) => item.type === "function_call" && item.name === "fetch_artifact",
            );
            expect(calls).toHaveLength(1);
            expect(calls[0]?.call_id).toBe(pairing.callId);
            const outputs = replay.filter((item) => item.type === "function_call_output");
            expect(outputs).toHaveLength(1);
            expect(outputs[0]?.call_id).toBe(pairing.callId);
            return observed;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return undefined;
            }
            throw error;
          }
        },
        { timeout: 30_000 },
      )
      .toMatchObject({
        runId: waitingRunId,
        sessionKey: model.watcher!.sessionKey,
        toolCallId: expect.any(String),
        text: "Fetched the artifact.",
        mediaUrls: fixture.artifacts.urls,
        error: null,
      });
    expect(fixture.artifacts.urls).toHaveLength(2);
    await expect
      .poll(
        () => {
          expect([...model.errors, ...transport.errors]).toEqual([]);
          model.expectRunningWatcher();
          return transport.sends.filter((send) => send.attachments.length).length;
        },
        {
          timeout: 30_000,
          message:
            "selected image A must reach Signal while the exact watcher is running after two completed waiting messages",
        },
      )
      .toBe(1);
    const imageSend = transport.sends.find((send) => send.attachments.length)!;
    expect(imageSend).toMatchObject({ runId: waitingRunId, sessionKey: model.watcher!.sessionKey });
    expect(model.requests).toHaveLength(3);
    expect(model.completions).toBe(0);
    expect(transport.sends).toHaveLength(1);
    expect(imageSend.attachments).toEqual([PNG]);
    expect(PNG.equals(SIGNAL_PNG_B)).toBe(false);
    await delay(3000);
    model.expectRunningWatcher();
    expect(model.requests).toHaveLength(3);
    expect(transport.sends).toHaveLength(1);
    await model.releaseWatcher();
    await expect
      .poll(
        () => {
          expect([...model.errors, ...transport.errors]).toEqual([]);
          return transport.sends.filter((send) => send.message === SIGNAL_DONE).length;
        },
        { timeout: 60_000 },
      )
      .toBe(1);
    expect(model.completions).toBe(1);
    expect(transport.sends).toHaveLength(2);
    expect(transport.sends.flatMap((send) => send.attachments)).toEqual([PNG]);
    await expect
      .poll(
        async () => {
          const records = await fixture.observations();
          if (records.length !== 2) {
            return false;
          }
          expect(records[1]).toMatchObject({
            complete: true,
            sequence: 2,
            sessionKey: imageSend.sessionKey,
            workspaceDir: state.workspaceDir,
            channel: "signal",
            accountId: "default",
            assistantTexts: [SIGNAL_DONE],
          });
          const status = await fixture.observationStatus();
          expect(status.failure).toBeNull();
          return status.queued === 2 && status.completed === 2;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
  } finally {
    previousCleanup = lifetime
      .cleanup()
      .then(() => resetSubagentRegistryForTests({ persist: false }));
    await previousCleanup;
  }
}, 120_000);
