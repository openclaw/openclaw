import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, assert, beforeAll, beforeEach, expect, vi } from "vitest";
import { readRequestText, respondJson } from "../../test/helpers/gateway-integration-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { agentCommandFromIngress } from "../agents/agent-command.js";
import { dispatchInboundMessageWithBufferedDispatcher } from "../auto-reply/dispatch.js";
import { dispatchLowLevelChannelReplyFromConfig } from "../auto-reply/reply/dispatch-from-config.js";
import type { MsgContext } from "../auto-reply/templating.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  getRuntimeConfig,
  setRuntimeConfigSnapshot,
} from "../config/config.js";
import { resetConfigOverrides } from "../config/runtime-overrides.js";
import { loadSessionEntry, updateSessionEntry } from "../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import type { QueueConfig } from "../config/types.messages.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetAgentEventsForTest } from "../infra/agent-events.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import type { Deferred } from "../shared/deferred.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import {
  lastUserText,
  respond,
  toolOutput,
  toolResult,
} from "./gateway.sessions-send-provenance.provider-test-support.js";
import {
  prepareProofSend,
  releaseProofSends,
  writeSinkPlugin,
} from "./gateway.sessions-send-provenance.transport.test-support.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await cleanupProof();
    cleanup();
  }, 90_000),
);
const cleanups: Array<() => Promise<void>> = [];
export type ProofCase = {
  name: string;
  id: string;
  sender: string;
  agent: string;
  denied: boolean;
  busy?: boolean;
  mode?: "steer";
  bootstrap?: boolean;
  targetKey?: string;
};
export const requesterCase = (
  id: string,
  name: string,
  overrides: Partial<ProofCase> = {},
): ProofCase => ({ id, name, sender: "trusted", agent: "main", denied: false, ...overrides });
export const FOLLOWUP_REPLY =
  "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.";
export const STEERING_REFUSED_REPLY =
  "Someone else’s turn is still running, and collaborative steering is disabled. Your message wasn’t queued. Resend it as /followup <message> to run it afterward.\n\nAdmins can enable collaborative steering with messages.queue.allowCollaborativeSteering: true.";
type Outbound = { to: string; text: string; accountId?: string };
export type RunResult = { runId?: string; status?: string; error?: unknown };
type ModelRequest = { tools: string[]; output: unknown };
export type ProofModelRequest = ModelRequest & {
  sessionCreateParameters?: unknown;
  modelInput: string;
  privateFinal: boolean;
  prompt: string;
  result?: Record<string, unknown>;
};
export type ProofModelReply = { tool?: { name: string; args: unknown }; text?: string };
const modelScripts: Array<{
  marker: string;
  respond: (request: ProofModelRequest) => Promise<ProofModelReply> | ProofModelReply;
}> = [];

export function registerProofModelScript(
  marker: string,
  handleRequest: (request: ProofModelRequest) => Promise<ProofModelReply> | ProofModelReply,
) {
  modelScripts.push({ marker, respond: handleRequest });
}

export async function observeProofSteeringAdmission(prompt: string) {
  const injection = await import("../sessions/session-controller.message-injection.js");
  const admitted = createDeferred();
  const begin = injection.beginReplyMessageInjectionTarget;
  const observer = vi
    .spyOn(injection, "beginReplyMessageInjectionTarget")
    .mockImplementation(async (...args) => {
      const attempt = await begin(...args);
      if (args[1].includes(prompt)) {
        void attempt.acceptance.then((accepted) => {
          if (accepted) {
            admitted.resolve();
          }
        }, admitted.reject);
      }
      return attempt;
    });
  return {
    waitForAdmission: (source: Promise<unknown>, signal: AbortSignal) =>
      withinTest(
        awaitGateBeforeSettlement(
          admitted.promise,
          source,
          "Source settled before steering admission",
        ),
        signal,
      ),
    [Symbol.dispose]: () => observer.mockRestore(),
  };
}
export type Scenario = {
  spec: ProofCase;
  sourcePrompt: string;
  targetPrompt: string;
  marker: string;
  recipient: string;
  sourceRecipient: string;
  sourceKey: string;
  targetKey: string;
  sourceRequests: ModelRequest[];
  targetRequests: ModelRequest[];
  targetProbe?: { name: string; args: unknown };
  incumbentPrompt: string;
  incumbentRequests: ModelRequest[];
  incumbentStarted: Deferred;
  releaseIncumbent: Deferred;
  incumbentCompleted: boolean;
  bootstrapPrompt: string;
  bootstrapRequestCount: number;
  bootstrapAccepted?: Record<string, unknown>;
  accepted?: Record<string, unknown>;
  sourceCompleted: boolean;
  effectAfterSourceCompletion: boolean[];
  targetStarted: Deferred;
  releaseTarget: Deferred;
};
const scenarios: Scenario[] = [];
export const outbound: Outbound[] = [];
export const providerErrors: string[] = [];
export let gateway: Awaited<ReturnType<typeof startGatewayWithClient>>;
let gatewayKernel: Awaited<ReturnType<typeof import("./server-kernel.js").createGatewayKernel>>;
export let gatewayContext: GatewayRequestContext;
let workspace: string;

export function waitForProofGate(
  gate: Promise<unknown>,
  work: Promise<unknown>,
  signal: AbortSignal,
  message: string,
) {
  return withinTest(awaitGateBeforeSettlement(gate, work, message), signal);
}

export const proofDeliveries = (to: string) => outbound.filter((entry) => entry.to === to);
const proofToolReply = (name: string, args: unknown) => ({ tool: { name, args } });
export const proofSend = (sessionKey: unknown, message: string, mode: "steer" | "followup") =>
  proofToolReply("sessions_send", { sessionKey, message, mode, timeoutSeconds: 0 });
export const proofSpawn = (
  task: string,
  options: { collect?: boolean; groupId?: string; expectsCompletionMessage?: boolean } = {},
) => proofToolReply("sessions_spawn", { task, cleanup: "keep", ...options });

export async function settleProofScenario(
  scenario: Scenario,
  work: readonly (Promise<unknown> | undefined)[],
) {
  scenario.releaseIncumbent.resolve();
  scenario.releaseTarget.resolve();
  await Promise.allSettled(work.filter((pending) => pending !== undefined));
  await waitForGatewayActiveWork(30_000);
}

export function waitForProofRun(runId: unknown): Promise<RunResult> {
  return gateway.client.request<RunResult>("agent.wait", { runId, timeoutMs: 30_000 });
}

export async function expectProofIdle() {
  await waitForGatewayActiveWork(30_000);
  expect(providerErrors).toEqual([]);
}

function resetGatewayState() {
  resetConfigOverrides();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
  resetAgentEventsForTest({ preserveListeners: true });
}

async function startProviderAndSink() {
  const server = createServer((request, response) => {
    const sendTool = (name: string, args: unknown) => respond(response, { name, args });
    const sendMessage = (target: string, message: string, final?: true) =>
      sendTool("message", {
        action: "send",
        channel: "telegram",
        target,
        message,
        ...(final ? { final } : {}),
      });
    void (async () => {
      if (request.method === "GET" && request.url === "/v1/models") {
        respondJson(response, { data: [{ id: "proof-model", object: "model" }] });
        return;
      }
      const body: unknown = JSON.parse(await readRequestText(request));
      if (!isRecord(body)) {
        throw new Error("Expected a provider or sink object");
      }
      if (request.method === "POST" && request.url === "/prepare-send") {
        if (typeof body.to !== "string") {
          throw new Error("Send preparation requires a target");
        }
        await prepareProofSend(body.to);
        respondJson(response, {});
        return;
      }
      if (request.method === "POST" && request.url === "/sink") {
        if (typeof body.to !== "string" || typeof body.text !== "string") {
          throw new Error("Outbound sink requires a target and text");
        }
        outbound.push({
          to: body.to,
          text: body.text,
          ...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
        });
        const scenario = scenarios.find((candidate) => candidate.marker === body.text);
        scenario?.effectAfterSourceCompletion.push(scenario.sourceCompleted);
        const incumbent = scenarios.find(
          (candidate) => `${candidate.marker}_INCUMBENT_1` === body.text,
        );
        if (incumbent) {
          incumbent.incumbentStarted.resolve();
          await incumbent.releaseIncumbent.promise;
        }
        respondJson(response, { channel: "telegram", messageId: `sink-${outbound.length}` });
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        throw new Error(`Unexpected proof request ${request.method} ${request.url}`);
      }
      const prompt = lastUserText(body);
      const instructions =
        JSON.stringify(body.instructions ?? "") +
        JSON.stringify(
          (Array.isArray(body.input) ? body.input : []).filter(
            (item) => isRecord(item) && (item.role === "system" || item.role === "developer"),
          ),
        );
      if (
        instructions.includes("Agent-to-agent announce step:") ||
        prompt.includes("Agent-to-agent announce step.")
      ) {
        respond(response, undefined, "ANNOUNCE_SKIP");
        return;
      }
      if (instructions.includes("Agent-to-agent reply step:")) {
        respond(response, undefined, "REPLY_SKIP");
        return;
      }
      let sessionCreateParameters: unknown;
      const modelRequest = {
        output: toolOutput(body),
        tools: (Array.isArray(body.tools) ? body.tools : []).flatMap((tool) => {
          if (!isRecord(tool) || typeof tool.name !== "string") {
            return [];
          }
          if (tool.name === "sessions_create") {
            sessionCreateParameters = tool.parameters;
          }
          return [tool.name];
        }),
      };
      const script = modelScripts.find((candidate) => prompt.includes(candidate.marker));
      if (script) {
        const reply = await script.respond({
          ...modelRequest,
          sessionCreateParameters,
          modelInput: lastUserText(body, true),
          privateFinal: JSON.stringify(body).includes("This turn's final text is private"),
          prompt,
          result: toolResult(body),
        });
        respond(response, reply.tool, reply.text);
        return;
      }
      const scenario = scenarios.find(
        (candidate) =>
          prompt.includes(candidate.sourcePrompt) ||
          prompt.includes(candidate.targetPrompt) ||
          prompt.includes(candidate.incumbentPrompt) ||
          prompt.includes(candidate.bootstrapPrompt),
      );
      if (!scenario) {
        throw new Error(`Unexpected proof prompt ${prompt.slice(0, 300)}`);
      }
      const phase = (["target", "bootstrap", "incumbent", "source"] as const).find((candidate) =>
        prompt.includes(scenario[`${candidate}Prompt`]),
      )!;
      const count =
        phase === "bootstrap"
          ? ++scenario.bootstrapRequestCount
          : scenario[`${phase}Requests`].push(modelRequest);
      if (phase === "target" && count === 1) {
        scenario.targetStarted.resolve();
        await scenario.releaseTarget.promise;
        if (scenario.targetProbe) {
          sendTool(scenario.targetProbe.name, scenario.targetProbe.args);
          return;
        }
      }
      if (phase === "target" && count === (scenario.targetProbe ? 2 : 1)) {
        sendMessage(scenario.recipient, scenario.marker, true);
        return;
      }
      if (phase === "incumbent" && count <= 2) {
        sendMessage(`${scenario.recipient}-incumbent`, `${scenario.marker}_INCUMBENT_${count}`);
        return;
      }
      if ((phase === "source" || phase === "bootstrap") && count === 1) {
        const bootstrap = phase === "bootstrap";
        sendTool("sessions_send", {
          ...(!bootstrap && scenario.spec.id === "delegate"
            ? { agentId: "deployment" }
            : { sessionKey: scenario.targetKey }),
          ...(bootstrap || scenario.spec.busy
            ? { mode: bootstrap ? "followup" : (scenario.spec.mode ?? "followup") }
            : {}),
          message: bootstrap ? scenario.incumbentPrompt : scenario.targetPrompt,
          timeoutSeconds: 0,
        });
        return;
      }
      if (phase === "bootstrap") {
        scenario.bootstrapAccepted = toolResult(body);
      } else if (phase === "source") {
        scenario.accepted = toolResult(body);
      }
      respond(response, undefined, `${phase.toUpperCase()}_COMPLETE_${scenario.spec.id}`);
    })().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      providerErrors.push(message);
      console.error(`[provenance fixture] ${message}`);
      respondJson(response, { error: { message, type: "invalid_request_error" } }, 400);
    });
  });
  const port = await acquireTestPortBlock({ offsets: [0] });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port.port, "127.0.0.1", resolve);
  });
  cleanups.push(async () => {
    for (const scenario of scenarios) {
      scenario.releaseTarget.resolve();
      scenario.releaseIncumbent.resolve();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await port.release();
  });
  return `http://127.0.0.1:${port.port}`;
}

let sessionOrchestrator: string | undefined;

export function enableProofSessionOrchestrator(agentId: string) {
  sessionOrchestrator = agentId;
}

export async function startProofTurn(
  sessionKey: string,
  message: string,
  releaseWorker?: () => void,
) {
  try {
    const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message,
      idempotencyKey: randomUUID(),
    });
    const outcome = await waitForProofRun(runId);
    expect(outcome, JSON.stringify({ message, outcome })).toMatchObject({ status: "ok" });
  } finally {
    releaseWorker?.();
  }
  await expectProofIdle();
}

export async function visibleAnswers(sessionKey: string) {
  const { messages } = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey,
    limit: 80,
  });
  return messages
    .filter(isRecord)
    .filter((message) => message.role === "assistant" && message.display !== false)
    .map((message) => JSON.stringify(message.content));
}

export async function verifyWorkerReviewAccess(
  mode: "history denied" | "send only" | "locked" | "revoked" | "archived",
) {
  const agentId = sessionOrchestrator;
  if (!agentId) {
    throw new Error("Missing proof coordinator");
  }
  const original = getRuntimeConfig();
  const marker = `PROVENANCE_SOURCE_access_${mode.replace(" ", "_")}`;
  const sessionKey = `agent:${agentId}:dashboard:${marker.toLowerCase()}`;
  const restrict = () => {
    const config = structuredClone(original);
    const tools = config.agents!.entries![agentId]!.tools!;
    if (mode === "send only") {
      tools.agentToAgent = { send: ["main"] };
      config.tools!.sessions = { visibility: "tree" };
    } else {
      tools.deny = ["message", "sessions_history"];
    }
    setRuntimeConfigSnapshot(config);
  };
  const release = Promise.withResolvers<void>();
  const inputs: string[] = [];
  let receipt: ProofModelRequest["result"];
  let delivered = false;
  registerProofModelScript(marker, async ({ prompt, modelInput, result, tools }) => {
    if (!tools.length) {
      return { text: "Worker" };
    }
    if (prompt.includes(`${marker}_TASK`)) {
      delivered = true;
      await release.promise;
      if (mode === "archived") {
        await gateway.client.request("sessions.patch", {
          key: sessionKey,
          expectedSessionId: loadSessionEntry({ agentId, sessionKey })?.sessionId,
          archived: true,
        });
      }
      return { text: `${marker}_PRIVATE_RESULT` };
    }
    inputs.push(modelInput);
    if (mode === "history denied") {
      expect(tools).not.toContain("sessions_history");
    }
    if (!result) {
      return { tool: { name: "sessions_create", args: { agentId: "main", asUser: true } } };
    }
    if (result.status === undefined && typeof result.sessionKey === "string") {
      return proofSend(result.sessionKey, `${marker}_TASK`, "followup");
    }
    receipt = result;
    return { text: "Sent" };
  });
  try {
    if (mode === "locked") {
      await gateway.client.request("sessions.create", { key: sessionKey, agentId });
      await updateSessionEntry({ agentId, sessionKey }, () => ({
        modelSelectionLocked: true,
      }));
    } else if (mode === "send only") {
      restrict();
    }
    await startProofTurn(sessionKey, `${marker}_START`, () => {
      if (mode === "revoked") {
        restrict();
      }
      release.resolve();
    });
    expect(delivered).toBe(true);
    expect(receipt).toMatchObject(
      mode === "revoked" || mode === "archived"
        ? { status: "accepted", delivery: { status: "pending" } }
        : {
            status: "accepted",
            delivery: { status: "skipped" },
            replyWait: {
              status: "unavailable",
              reason: expect.stringContaining(mode === "locked" ? "locked" : "history"),
            },
          },
    );
    expect(inputs.every((text) => text.includes(`${marker}_START`))).toBe(true);
    if (mode === "archived") {
      expect(loadSessionEntry({ agentId, sessionKey })?.archivedAt).toBeTypeOf("number");
      assert(typeof receipt?.sessionKey === "string");
      const answers = await visibleAnswers(receipt.sessionKey);
      expect(answers.filter((text) => text.includes(`${marker}_PRIVATE_RESULT`))).toHaveLength(1);
      const outcome = await waitForProofRun(receipt.runId);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "ok" });
    }
  } finally {
    release.resolve();
    if (mode === "revoked" || mode === "send only") {
      setRuntimeConfigSnapshot(original);
    }
  }
}

beforeAll(async () => {
  resetGatewayState();
  const home = tempDirs.make("openclaw-sessions-provenance-");
  const stateDir = path.join(home, ".openclaw");
  workspace = path.join(home, "workspace");
  const emptyBundled = path.join(home, "empty-bundled-plugins");
  const token = `provenance-proof-${randomUUID()}`;
  const overrides = {
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_GATEWAY_TOKEN: token,
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_BUNDLED_PLUGINS_DIR: emptyBundled,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
  const cleared = [
    "OPENCLAW_SKIP_CHANNELS",
    "OPENCLAW_SKIP_PROVIDERS",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_TEST_GATEWAY_OVERRIDE_TOKEN",
    "OPENCLAW_TEST_RUNTIME_OVERRIDE_TOKEN",
    "OPENCLAW_TEST_MINIMAL_GATEWAY",
  ];
  const environment = captureEnv([...Object.keys(overrides), ...cleared]);
  cleanups.push(async () => environment.restore());
  for (const [key, value] of Object.entries(overrides)) {
    setTestEnvValue(key, value);
  }
  for (const key of cleared) {
    deleteTestEnvValue(key);
  }
  await Promise.all(
    [stateDir, workspace, emptyBundled].map((directory) =>
      fs.mkdir(directory, { recursive: true }),
    ),
  );
  const endpoint = await startProviderAndSink();
  const sinkPlugin = await writeSinkPlugin(workspace, `${endpoint}/sink`);
  const provider = buildMockOpenAiResponsesProvider(`${endpoint}/v1`, "proof-model");
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      defaults: {
        workspace,
        skipBootstrap: true,
        skills: [],
        model: { primary: provider.modelRef },
        models: { [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
      },
      entries: {
        main: sessionOrchestrator
          ? { newSessionPermissionMode: "read-only", tools: { alsoAllow: ["read", "write"] } }
          : {},
        research: { tools: { deny: ["message"] } },
        deployment: { tools: { deny: ["sessions_history"] } },
        boundary: { tools: { profile: "full" } },
      },
    },
    gateway: { auth: { mode: "token", token } },
    hooks: { enabled: false },
    logging: { consoleLevel: "error", audit: { enabled: false, executionIdentity: false } },
    models: {
      mode: "replace",
      providers: {
        [provider.providerId]: {
          ...provider.config,
          request: { allowPrivateNetwork: true },
        },
      },
    },
    plugins: {
      allow: ["provenance-sink"],
      entries: { "provenance-sink": { enabled: true } },
      load: { paths: [sinkPlugin] },
      slots: { memory: "none" },
    },
    channels: {
      telegram: {
        enabled: true,
        botToken: "123456:isolated-proof",
        dmPolicy: "open",
        allowFrom: ["*"],
        groups: { "provenance-restricted": { tools: { deny: ["exec"] } } },
      },
    },
    tools: {
      profile: "messaging",
      toolSearch: false,
      codeMode: false,
      toolsBySender: { "id:guest": { deny: ["message"] } },
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true, allow: ["main", "research", "deployment"] },
    },
  };
  const kernelModule = await import("./server-kernel.js");
  const createKernel = kernelModule.createGatewayKernel;
  const capture = vi
    .spyOn(kernelModule, "createGatewayKernel")
    .mockImplementation(async (...args) => {
      const kernel = await createKernel(...args);
      gatewayKernel = kernel;
      gatewayContext = kernel.gatewayRequestContext;
      return kernel;
    });
  try {
    gateway = await startGatewayWithClient({
      cfg,
      dangerouslyAllowWorkerMessagesAsUser: sessionOrchestrator,
      configPath: path.join(stateDir, "openclaw.json"),
      token,
      portClaim: await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] }),
      scopes: ["operator.admin", "operator.read", "operator.write"],
    });
    cleanups.push(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "requester provenance prototype complete" });
    });
    await gateway.server.startupSettled;
  } finally {
    capture.mockRestore();
  }
}, 90_000);

beforeEach(async () => {
  const { refreshPreparedModelRuntimeSnapshots } =
    await import("../agents/prepared-model-runtime.js");
  await withPluginRuntimeRegistryScope(gatewayKernel.pluginRuntime.registry, () =>
    refreshPreparedModelRuntimeSnapshots(getRuntimeConfig, {
      gatewayLifecycle: true,
      catalogMode: "static",
      allowGatewaySubagentBinding: true,
      defaultWorkspaceDir: workspace,
    }),
  );
});

async function cleanupProof() {
  releaseProofSends();
  for (const scenario of scenarios) {
    scenario.releaseTarget.resolve();
    scenario.releaseIncumbent.resolve();
  }
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).toReversed()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  resetGatewayState();
  if (errors.length) {
    throw new AggregateError(errors, "Requester provenance proof cleanup failed");
  }
}

function withProofRequestScope<T>(run: () => T): T {
  return withPluginRuntimeGatewayRequestScope(
    {
      resolveGatewayContext: gatewayContext.resolveGatewayContext,
      pluginRegistry: gatewayKernel.pluginRuntime.registry,
      isWebchatConnect: () => false,
    },
    run,
  );
}

export function runProofIngress(params: {
  abortSignal: AbortSignal;
  agentId: string;
  sessionKey: string;
  message: string;
  senderId: string;
  to: string;
  groupId?: string;
}) {
  return withProofRequestScope(() =>
    agentCommandFromIngress({
      abortSignal: params.abortSignal,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      runId: randomUUID(),
      message: params.message,
      allowModelOverride: false,
      deliver: false,
      channel: "telegram",
      messageChannel: "telegram",
      messageProvider: "telegram",
      accountId: "default",
      to: params.to,
      runContext: {
        senderId: params.senderId,
        messageChannel: "telegram",
        accountId: "default",
        groupId: params.groupId,
        chatId: params.to,
      },
    }),
  );
}

export function createScenario(spec: ProofCase, sourceKey: string): Scenario {
  const scenario: Scenario = {
    spec,
    sourcePrompt: `PROVENANCE_SOURCE_${spec.id}`,
    targetPrompt: `PROVENANCE_TARGET_${spec.id}`,
    marker: `PROVENANCE_EFFECT_${spec.id}`,
    recipient: `provenance-${spec.id}`,
    sourceRecipient: `provenance-source-${spec.id}`,
    sourceKey,
    targetKey: spec.targetKey ?? (spec.id === "delegate" ? "agent:deployment:main" : sourceKey),
    sourceRequests: [],
    targetRequests: [],
    incumbentPrompt: `PROVENANCE_INCUMBENT_${spec.id}`,
    incumbentRequests: [],
    incumbentStarted: createDeferred(),
    releaseIncumbent: createDeferred(),
    incumbentCompleted: false,
    bootstrapPrompt: `PROVENANCE_BOOTSTRAP_${spec.id}`,
    bootstrapRequestCount: 0,
    sourceCompleted: false,
    effectAfterSourceCompletion: [],
    targetStarted: createDeferred(),
    releaseTarget: createDeferred(),
  };
  scenarios.push(scenario);
  return scenario;
}

export const humanReplies: Array<{ sender: string; text?: string }> = [];

export async function patchProofConfig(
  patch: Record<string, unknown>,
  replacePaths: string[] = [],
) {
  const before = await gateway.client.request<{ hash: string }>("config.get", {});
  await gateway.client.request("config.patch", {
    baseHash: before.hash,
    raw: JSON.stringify(patch),
    replacePaths,
  });
}

export async function updateSenderPolicies(policies: Record<string, { deny: string[] | null }>) {
  await patchProofConfig(
    { tools: { toolsBySender: policies } },
    Object.entries(policies).flatMap(([senderKey, policy]) =>
      policy.deny === null ? [`tools.toolsBySender.${senderKey}.deny`] : [],
    ),
  );
}

export function configureProofCollaboration(
  queue:
    | Pick<QueueConfig, "allowCollaborativeSteering" | "collaborativeSteeringFallback">
    | undefined,
  bobDenied = false,
) {
  return patchProofConfig(
    {
      messages: {
        queue: {
          allowCollaborativeSteering: queue?.allowCollaborativeSteering ?? null,
          collaborativeSteeringFallback: queue?.collaborativeSteeringFallback ?? null,
        },
      },
      tools: {
        toolsBySender: {
          "id:alice": { deny: null },
          "id:bob": { deny: bobDenied ? ["message"] : null },
        },
      },
    },
    [
      "messages.queue.allowCollaborativeSteering",
      "messages.queue.collaborativeSteeringFallback",
      "tools.toolsBySender.id:alice.deny",
      ...(!bobDenied ? ["tools.toolsBySender.id:bob.deny"] : []),
    ],
  );
}

export function dispatchProofHuman(
  ctx: MsgContext,
  sender: string,
  mode: "steer" | "followup",
  signal: AbortSignal,
) {
  return withProofRequestScope(() =>
    dispatchInboundMessageWithBufferedDispatcher({
      ctx,
      cfg: getRuntimeConfig(),
      dispatchReplyFromConfig: dispatchLowLevelChannelReplyFromConfig,
      dispatcherOptions: {
        deliver: async (payload) => {
          humanReplies.push({ sender, text: payload.text });
        },
      },
      replyOptions: { queueModeOverride: mode, disableBlockStreaming: true, abortSignal: signal },
    }),
  );
}

export function runHuman(
  scenario: Scenario,
  sender: string,
  prompt: string,
  mode: "steer" | "followup",
  signal: AbortSignal,
  commandSource?: "text",
) {
  return dispatchProofHuman(
    {
      Body: prompt,
      BodyForAgent: prompt,
      CommandBody: prompt,
      CommandSource: commandSource,
      From: `telegram:group:${scenario.sourceRecipient}`,
      To: scenario.sourceRecipient,
      SessionKey: scenario.sourceKey,
      AccountId: "default",
      SenderId: sender,
      SenderName: sender,
      ChatType: "group",
      ChatId: scenario.sourceRecipient,
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: scenario.sourceRecipient,
      MessageSid: randomUUID(),
      WasMentioned: true,
      CommandAuthorized: true,
      InboundAccessAuthorized: true,
      GroupSubject: "Synthetic shared conversation",
    },
    sender,
    mode,
    signal,
  );
}
