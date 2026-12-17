import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { expect, it, type TestContext } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../../../../src/infra/device-identity.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS, waitFor } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";
import {
  closeWireServer,
  connectWireClient,
  createPairedNodeWorkerHost,
  createPublishedWireWorkspace,
  createWireWorkspaceSettlementWaiter,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

type SteerTarget = { runEpoch: number; runId: string; steerIdentity: string };

// Relays the paired worker's Gateway connection and records each steer the Gateway sent and the
// receipts the worker returned, so a test acts only after the worker itself queued an input.
async function observeWorkerSteering(gatewayUrl: string) {
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const peers = new Set<{ upstream: WebSocket; downstream: WebSocket }>();
  const steers: Array<SteerTarget & { text: string }> = [];
  const receipts: Array<SteerTarget & { state: string }> = [];
  // Per run and epoch: the worker's own live events, and each model call it asked the Gateway for.
  const liveRuns: Array<Omit<SteerTarget, "steerIdentity">> = [];
  const inferenceStarts: Array<Omit<SteerTarget, "steerIdentity">> = [];
  // Close codes of the Gateway side of each worker connection.
  const gatewayCloses: number[] = [];
  // A slow link: the Gateway's answers to receipts reach the worker this much later.
  const receiptAckDelayMs = Number(process.env.WORKER_STEER_RECEIPT_ACK_DELAY_MS ?? 0);
  const receiptRequests = new Set<string>();
  // When each receipt left the worker and was answered, the terminal arrived and a socket closed.
  const timeline: Array<{ at: number; what: string }> = [];
  const note = (what: string) => timeline.push({ at: Date.now(), what });
  const parse = (data: RawData) => {
    try {
      return JSON.parse(rawDataToString(data)) as {
        type?: string;
        id?: string;
        event?: string;
        method?: string;
        payload?: SteerTarget & { text?: string };
        params?: SteerTarget & {
          state?: string;
          event?: { kind?: string; payload?: { phase?: string } };
        };
      };
    } catch {
      return undefined;
    }
  };
  sockets.on("connection", (downstream, request) => {
    const upstream = new WebSocket(new URL(request.url ?? "/", gatewayUrl));
    const peer = { upstream, downstream };
    peers.add(peer);
    const pending: RawData[] = [];
    downstream.on("message", (data) => {
      const frame = parse(data);
      if (frame?.type === "req" && frame.method === "worker.turn.steer.receipt" && frame.params) {
        const { runEpoch, runId, steerIdentity, state } = frame.params;
        receipts.push({ runEpoch, runId, steerIdentity, state: String(state) });
        note(`receipt:${String(state)}`);
        if (frame.id) {
          receiptRequests.add(frame.id);
        }
      }
      if (
        frame?.type === "req" &&
        frame.method === "worker.live-event" &&
        frame.params?.event?.kind === "lifecycle" &&
        frame.params.event.payload?.phase === "finishing"
      ) {
        note("terminal");
      }
      if (
        frame?.type === "req" &&
        (frame.method === "worker.live-event" || frame.method === "worker.inference.start") &&
        frame.params
      ) {
        const { runEpoch, runId } = frame.params;
        (frame.method === "worker.live-event" ? liveRuns : inferenceStarts).push({
          runEpoch,
          runId,
        });
      }
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(data);
      } else {
        pending.push(data);
      }
    });
    upstream.on("open", () => {
      for (const data of pending.splice(0)) {
        upstream.send(data);
      }
    });
    upstream.on("message", (data) => {
      const frame = parse(data);
      if (frame?.type === "event" && frame.event === "worker.turn.steer" && frame.payload) {
        const { runEpoch, runId, steerIdentity, text } = frame.payload;
        steers.push({ runEpoch, runId, steerIdentity, text: String(text) });
      }
      if (frame?.type === "res" && frame.id && receiptRequests.delete(frame.id)) {
        note("receipt-answer");
        if (receiptAckDelayMs > 0) {
          setTimeout(() => {
            if (downstream.readyState === WebSocket.OPEN) {
              downstream.send(data);
            }
          }, receiptAckDelayMs);
          return;
        }
      }
      if (downstream.readyState === WebSocket.OPEN) {
        downstream.send(data);
      }
    });
    const close = () => {
      peers.delete(peer);
      upstream.terminate();
      downstream.terminate();
    };
    upstream.on("error", close);
    downstream.on("error", close);
    upstream.on("close", (code) => {
      gatewayCloses.push(code);
      note(`gateway-close:${code}`);
      close();
    });
    downstream.on("close", close);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("worker steering observer did not bind");
  }
  return {
    url: `ws://127.0.0.1:${address.port}`,
    /** The worker's queued receipt for the one steer of this run that carries the value. */
    queued(value: string, runId: string) {
      const sent = steers.filter((steer) => steer.runId === runId && steer.text.includes(value));
      if (sent.length !== 1) {
        return undefined;
      }
      const [steer] = sent;
      return receipts.find(
        (receipt) =>
          receipt.state === "queued" &&
          receipt.runId === steer!.runId &&
          receipt.runEpoch === steer!.runEpoch &&
          receipt.steerIdentity === steer!.steerIdentity,
      );
    },
    receiptStates: () => receipts.map((receipt) => receipt.state),
    /** Each receipt of this run for the steer that carried the value, as `state` strings. */
    receiptsFor(value: string, runId: string) {
      const sent = steers.filter((steer) => steer.runId === runId && steer.text.includes(value));
      return receipts
        .filter((receipt) =>
          sent.some(
            (steer) =>
              receipt.runId === steer.runId &&
              receipt.runEpoch === steer.runEpoch &&
              receipt.steerIdentity === steer.steerIdentity,
          ),
        )
        .map((receipt) => receipt.state);
    },
    gatewayCloses: () => [...gatewayCloses],
    /** Events since `from`, in milliseconds, for timing a Stop. */
    timeline: (from: number) => timeline.map(({ at, what }) => `${at - from}:${what}`),
    /** The epochs in which the worker ran this run, and its model calls made through the Gateway. */
    run(runId: string) {
      const epochs = [
        ...new Set(liveRuns.filter((run) => run.runId === runId).map((run) => run.runEpoch)),
      ];
      return {
        epochs,
        gatewayInference: inferenceStarts.filter(
          (start) => start.runId === runId && epochs.includes(start.runEpoch),
        ).length,
      };
    },
    async close() {
      for (const peer of peers) {
        peer.upstream.terminate();
        peer.downstream.terminate();
      }
      sockets.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

const [providerId, modelId] = MODEL_REF.split("/");
type ChatRequest = { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> };
type HistoryMessage = { role?: string; content?: unknown };
type History = {
  messages?: HistoryMessage[];
  pendingInputs?: {
    total?: number;
    items?: Array<{
      id: string;
      runId?: string;
      state: string;
      queued?: boolean;
      message?: { content?: unknown };
    }>;
  };
};
type Described = {
  session: {
    sessionId?: string;
    execCwd?: string;
    spawnedCwd?: string;
    placement?: { workspaceBaseManifestRef?: string };
  };
};
const text = (content: unknown) =>
  typeof content === "string" ? content : JSON.stringify(content);
const WORK_PROMPT = "WORKER-STEER-WORK: keep checking until you are told what to do.";
// Tool boundaries keep the run active until the model sees the steer, as in the local proof.
const MAX_WORK_STEPS = 120;
const RESULT_FILE = "steer-result.txt";

// auto: a mid-run send under queue mode "steer". queued: the queued row's Steer button,
// clicked twice. stop / stop-auto: Stop after an observed queued or automatic steer acceptance.
// A steer ends an exec wait at once (docs/concepts/queue-steering.md), so Stop holds the first
// model response instead: acceptance, Stop and its ACK all happen before the run can continue.
// send: an admission-only sessions_send from another session returns while the worker's tool
// is still held. pair: two automatic steers during the held first model response reach the next
// request together. cancel: one automatic steer, then Stop for that steer's own run, both during
// the held first model response. burst: twenty automatic steers queued on the worker during the
// held first model response, then Stop, so the worker reports every one unused at once.
// profile: a managed worktree on the native profile, which selects the inference route. folder:
// an existing paired-device folder pinned to its device, as the Control UI creates it; a device
// folder uses Gateway inference. local: the same turn on the Gateway, for parity.
// WORKER_STEER_UI_DIR drives the same flows through the served Control UI and keeps screenshots.
const UI_DIR = process.env.WORKER_STEER_UI_DIR;
const SCENARIOS = [
  ["gateway", "auto", "profile"],
  ["worker", "auto", "profile"],
  ["gateway", "auto", "folder"],
  ["gateway", "queued", "folder"],
  ["worker", "queued", "profile"],
  ["gateway", "queued", "local"],
  ["gateway", "auto", "local"],
  ["gateway", "stop", "folder"],
  ["worker", "stop", "profile"],
  ["gateway", "stop", "local"],
  ["gateway", "stop-auto", "folder"],
  ["worker", "stop-auto", "profile"],
  ["gateway", "stop-auto", "local"],
  ["gateway", "send", "folder"],
  ["worker", "send", "profile"],
  ["gateway", "send", "local"],
  ["gateway", "pair", "folder"],
  ["worker", "pair", "profile"],
  ["gateway", "pair", "local"],
  ["gateway", "cancel", "folder"],
  ["worker", "cancel", "profile"],
  ["gateway", "cancel", "local"],
  ["gateway", "burst", "folder"],
  ["worker", "burst", "profile"],
  ["gateway", "burst", "local"],
] as const;
// The default follow-up queue cap: as many corrections as one session may queue.
const BURST_SIZE = 20;
type Scenario = (typeof SCENARIOS)[number];
const SCENARIO_FILTER = process.env.WORKER_STEER_SCENARIOS?.split(",");
const RUN_SCENARIOS = SCENARIOS.filter(
  ([inference, scenario, placement]) =>
    (!UI_DIR ||
      (inference === "gateway" &&
        placement !== "profile" &&
        (scenario === "auto" || scenario === "queued" || scenario.startsWith("stop")))) &&
    (!SCENARIO_FILTER || SCENARIO_FILTER.includes(scenario)),
);
const REQUESTER_PROMPT = "WORKER-STEER-REQUESTER: tell the busy session what to do.";

// History reads that race a run boundary are retryable; the UI retries them the same way.
async function readHistory(
  client: { request<T>(method: string, params: unknown): Promise<T> },
  sessionKey: string,
): Promise<History> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.request<History>("chat.history", { sessionKey });
    } catch (error) {
      const retryable = (error as { retryable?: boolean; retryAfterMs?: number }).retryable;
      if (!retryable || attempt >= 20) {
        throw error;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, (error as { retryAfterMs?: number }).retryAfterMs ?? 250);
      });
    }
  }
}

type UiCall = {
  method: string;
  params: unknown;
  result?: unknown;
  ackAt?: number;
  requestsAtAck?: number;
};
const UI_METHODS = new Set(["chat.send", "chat.steerNow", "chat.abort", "sessions.abort"]);

async function openControlUi(
  gateway: {
    baseUrl: string;
    runCli(args: readonly string[]): Promise<string>;
  },
  mark: (event: string) => void,
  requestCount: () => number,
) {
  const [{ chromium }, pairing, readiness, urls, executable] = await Promise.all([
    import("playwright"),
    import("../../../../ui/src/test-helpers/control-ui-browser-pairing.ts"),
    import("../../../../ui/src/test-helpers/control-ui-e2e-readiness.ts"),
    import("../../../../ui/src/test-helpers/control-ui-e2e-session-urls.ts"),
    import("../../../../ui/src/test-helpers/playwright-chromium.ts"),
  ]);
  const browser = await chromium.launch({
    executablePath: executable.resolvePlaywrightChromiumExecutablePath(chromium.executablePath()),
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US" });
  // The browser's own requests and their results, read from its Gateway socket.
  const steerNow: unknown[] = [];
  const calls = new Map<string, UiCall>();
  const frame = (payload: string | Buffer) => {
    try {
      return JSON.parse(String(payload)) as {
        id?: string;
        method?: string;
        params?: unknown;
        ok?: boolean;
        payload?: unknown;
        error?: unknown;
      };
    } catch {
      return undefined;
    }
  };
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const sent = frame(payload);
      if (sent?.id && sent.method && UI_METHODS.has(sent.method)) {
        mark(`ui ${sent.method} sent`);
        calls.set(sent.id, { method: sent.method, params: sent.params });
      }
    });
    socket.on("framereceived", ({ payload }) => {
      const received = frame(payload);
      const call = received?.id ? calls.get(received.id) : undefined;
      if (call && call.ackAt === undefined) {
        call.ackAt = Date.now();
        call.requestsAtAck = requestCount();
        mark(`ui ${call.method} ack`);
        call.result = received!.ok ? received!.payload : { error: received!.error };
        if (call.method === "chat.steerNow") {
          steerNow.push(call.result);
        }
      }
    });
  });
  await pairing.pairControlUiPage(page, (args) => gateway.runCli(args));
  const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
  return {
    browser,
    page,
    pane,
    steerNow,
    acked: (method: string) =>
      [...calls.values()].filter((call) => call.method === method && call.ackAt !== undefined),
    composer: pane.getByRole("textbox", { name: "Chat composer", exact: true }),
    stop: pane.getByRole("button", { name: "Stop", exact: true }),
    steer: pane.getByRole("button", { name: "Steer queued message", exact: true }),
    async open(key: string) {
      await page.goto(urls.controlUiSessionUrl(gateway.baseUrl, key));
      await readiness.waitForControlUiGatewayReady(page);
    },
    async send(message: string) {
      await this.composer.fill(message);
      await this.composer.press("Enter");
    },
    shot: (name: string) => page.screenshot({ path: path.join(UI_DIR!, `${name}.png`) }),
  };
}

it.skipIf(process.platform === "win32").for(RUN_SCENARIOS)(
  "steers a mid-run message into the active turn (%s inference, %s, %s)",
  { timeout: PROOF_TIMEOUT_MS + 180_000 },
  async ([inference, scenario, placement]: Scenario, context: TestContext) => {
    const gatewayOwner = createQaGatewayChild();
    const nonce = `STEER-${randomUUID()}`;
    const steerMessage = `Also write ${nonce} to ${RESULT_FILE}.`;
    const secondNonce = `SECOND-${randomUUID()}`;
    const isStop = scenario === "stop" || scenario === "stop-auto";
    const isBurst = scenario === "burst";
    const burstValues = Array.from({ length: isBurst ? BURST_SIZE : 0 }, (_, index) => {
      return `BURST-${index}-${randomUUID()}`;
    });
    const carriesBurst = (request: ChatRequest) =>
      burstValues.filter((value) =>
        request.messages.some(
          (message) => message.role === "user" && text(message.content).includes(value),
        ),
      ).length;
    const autoSteer =
      scenario === "auto" ||
      scenario === "stop-auto" ||
      scenario === "pair" ||
      scenario === "cancel" ||
      isBurst;
    const queuedSteer = scenario === "queued" || scenario === "stop";
    // send holds the first tool, Stop the first model response, until the test releases it.
    const gated = scenario === "send";
    const holdFirstResponse = isStop || isBurst || scenario === "pair" || scenario === "cancel";
    let firstResponseHeld = false;
    const t0 = Date.now();
    // Ordered milliseconds since start: clicks, ACKs, provider initiation and arrival.
    const timeline: Array<[number, string]> = [];
    const mark = (event: string) => {
      timeline.push([Date.now() - t0, event]);
    };
    const initiations: number[] = [];
    // The run that consumed each tagged model response, keyed by its 1-based request number.
    const consumedBy = new Map<number, string>();
    const RESPONSE_TAG = /@r(\d+)\b/u;
    let gateReleased = false;
    let openGate = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const releaseGate = () => {
      if (!gateReleased) {
        gateReleased = true;
        mark("gate released");
        openGate();
      }
    };
    let targetKey = "";
    let sendResult: string | undefined;
    let requestsAtSendReturn: number | undefined;
    const requests: ChatRequest[] = [];
    const runStarts: string[] = [];
    // Runs started when each model request arrived: the work run until a follow-up starts.
    const requestRunStarts: number[] = [];
    let toolStarted = false;
    let workSteps = 0;
    let steerWriteSent = false;
    let providerOrigin = "";
    const providerErrors: unknown[] = [];
    // Diagnostics carry counts and states only, never message, tool or log content.
    context.onTestFailed(() => {
      process.stderr.write(
        `[worker-steer] ${JSON.stringify({ inference, scenario, placement, toolStarted, requests: requests.length, runStarts: runStarts.length, providerErrors: providerErrors.length, timeline })}\n`,
      );
    });
    const nonceCount = (request: ChatRequest) =>
      request.messages
        .filter((message) => message.role === "user")
        .reduce((count, message) => count + text(message.content).split(nonce).length - 1, 0);
    const toolCall = (id: string, command: string, name = "exec", args?: unknown) => ({
      role: "assistant" as const,
      tool_calls: [
        {
          index: 0,
          id,
          type: "function" as const,
          function: {
            name,
            arguments: JSON.stringify(args ?? { command, yieldMs: PROOF_TIMEOUT_MS }),
          },
        },
      ],
    });
    const provider = createNativeProvider(
      async (request, response, body) => {
        if (request.url === "/tool-entered") {
          toolStarted = true;
          mark("tool entered");
          response.end("ok");
          return;
        }
        if (request.url === "/tool-gate") {
          await gate;
          response.end("ok");
          return;
        }
        const parsed = JSON.parse(body) as ChatRequest;
        if (
          parsed.messages.some(
            (message) =>
              message.role === "user" && text(message.content).includes(REQUESTER_PROMPT),
          )
        ) {
          // The other session's turn: one admission-only send, then release the held worker tool.
          const results = parsed.messages.filter((message) => message.role === "tool");
          if (results.length === 0) {
            mark("requester sessions_send call");
            writeNativeCompletion(
              response,
              "requester-1",
              modelId!,
              toolCall("send-0", "", "sessions_send", {
                sessionKey: targetKey,
                message: steerMessage,
                timeoutSeconds: 0,
                mode: "steer",
              }),
              "tool_calls",
            );
          } else {
            sendResult = text(results.at(-1)!.content);
            requestsAtSendReturn = requests.length;
            mark("requester sessions_send returned");
            releaseGate();
            writeNativeCompletion(response, "requester-2", modelId!, "Requester done.");
          }
          return;
        }
        requests.push(parsed);
        requestRunStarts.push(runStarts.length);
        mark(`provider request ${requests.length} arrived nonce=${nonceCount(parsed)}`);
        const id = `steer-${requests.length}`;
        const toolIds = parsed.messages.flatMap((message) =>
          message.role === "tool" && message.tool_call_id ? [message.tool_call_id] : [],
        );
        if (toolIds.length === 0 && holdFirstResponse && requests.length === 1) {
          firstResponseHeld = true;
          mark("first model response held");
          await gate;
          if (!response.destroyed) {
            writeNativeCompletion(
              response,
              id,
              modelId!,
              toolCall("work-0", "sleep 0.3"),
              "tool_calls",
            );
          }
        } else if (isBurst) {
          // The follow-up turns answer once; the stopped run never gets here.
          writeNativeCompletion(response, id, modelId!, "BURST-SEEN");
        } else if (isStop && nonceCount(parsed) > 0) {
          // Tagged, so the run that consumes this response names who received the correction.
          writeNativeCompletion(response, id, modelId!, `SAW ${nonce} @r${requests.length}`);
        } else if (toolIds.length === 0) {
          // The first tool reports its own entry, so the steer is sent mid-tool.
          const entered = `fetch(${JSON.stringify(`${providerOrigin}/tool-entered`)}).then((r) => r.text())`;
          // Stop and send hold this tool until the test releases it.
          const held = `.then(() => fetch(${JSON.stringify(`${providerOrigin}/tool-gate`)})).then((r) => r.text())`;
          const check = gated
            ? `${JSON.stringify(process.execPath)} -e '${entered}${held}'`
            : `${JSON.stringify(process.execPath)} -e '${entered}' && sleep 0.3`;
          writeNativeCompletion(response, id, modelId!, toolCall("work-0", check), "tool_calls");
        } else if (steerWriteSent) {
          // Local runs may rewrite tool-call ids; the write was the steer's only effect.
          writeNativeCompletion(response, id, modelId!, `SAW ${nonce}`);
        } else if (nonceCount(parsed) > 0) {
          // The steer changes the workspace, so its effect survives into the result.
          const write = `printf '%s\\n' ${JSON.stringify(nonce)} > ${RESULT_FILE}`;
          steerWriteSent = true;
          writeNativeCompletion(
            response,
            id,
            modelId!,
            toolCall("steer-write", write),
            "tool_calls",
          );
        } else if (++workSteps < (scenario === "cancel" ? 4 : MAX_WORK_STEPS)) {
          writeNativeCompletion(
            response,
            id,
            modelId!,
            toolCall(`work-${workSteps}`, `sleep 0.3 # step ${workSteps}`),
            "tool_calls",
          );
        } else {
          writeNativeCompletion(response, id, modelId!, "NO-STEER");
        }
      },
      (error, response) => {
        providerErrors.push(error);
        response.destroy();
      },
    );
    provider.prependListener("request", (request) => {
      if (!request.url?.startsWith("/tool-")) {
        initiations.push(Date.now());
        mark("provider request initiated");
      }
    });
    const settlement = createWireWorkspaceSettlementWaiter();
    let published: Awaited<ReturnType<typeof createPublishedWireWorkspace>> | undefined;
    let node: PairedNodeWorkerHost | undefined;
    let steering: Awaited<ReturnType<typeof observeWorkerSteering>> | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    let reloaded: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    let ui: Awaited<ReturnType<typeof openControlUi>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir, signal }) => {
        const root = createTempDir("worker-steer-");
        const providerBaseUrl = await listenNativeProvider(provider);
        providerOrigin = new URL(providerBaseUrl).origin;
        published = await createPublishedWireWorkspace(root, [
          { path: "AGENTS.md", content: "# Rules\n- Be brief.\n" },
        ]);
        const identity = loadOrCreateDeviceIdentity({
          env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "node-state") },
        });
        const providerConfig = {
          [providerId!]: {
            apiKey: "synthetic-worker-steer-key",
            api: "openai-completions" as const,
            baseUrl: providerBaseUrl,
            models: [nativeModel(modelId!, { maxTokens: 128 })],
          },
        };
        const nodeConfig: OpenClawConfig = { models: { providers: providerConfig } };
        const gateway = await startPairedNodeWorkerGateway({
          owner: gatewayOwner,
          providerBaseUrl: "http://127.0.0.1:1",
          nativeWorkerDeviceId: identity.deviceId,
          fullAccess: true,
          controlUiEnabled: Boolean(UI_DIR),
          command: {
            executablePath: process.execPath,
            argsPrefix: [path.resolve("dist/index.js")],
            tempParentDir: root,
          },
          mutateConfig: (config) => ({
            ...config,
            models: {
              ...config.models,
              providers: { ...config.models?.providers, ...providerConfig },
            },
            messages: {
              ...config.messages,
              queue: {
                ...config.messages?.queue,
                mode: autoSteer ? "steer" : "followup",
                ...(scenario === "pair" || scenario === "cancel" || isBurst
                  ? { debounceMs: 0 }
                  : {}),
              },
            },
            ...(scenario === "send"
              ? {
                  tools: {
                    ...config.tools,
                    sessions: { ...config.tools?.sessions, visibility: "all" },
                  },
                }
              : {}),
            cloudWorkers: {
              ...config.cloudWorkers,
              profiles: {
                native: {
                  provider: "device",
                  settings: { device: identity.deviceId, inference },
                },
              },
            },
          }),
        });
        operator = await connectWireClient({
          gateway,
          role: "operator",
          identity: null,
          onEvent(event) {
            settlement.onEvent(event);
            if (event.event !== "agent") {
              return;
            }
            const payload = event.payload as {
              runId: string;
              stream?: string;
              data?: { phase?: string; text?: unknown };
            };
            const tag =
              payload.stream === "assistant" && typeof payload.data?.text === "string"
                ? RESPONSE_TAG.exec(payload.data.text)
                : null;
            if (tag && !consumedBy.has(Number(tag[1]))) {
              consumedBy.set(Number(tag[1]), payload.runId);
            }
            if (
              payload.stream === "lifecycle" &&
              payload.data?.phase === "start" &&
              !payload.runId.startsWith("worker-steer-requester-")
            ) {
              runStarts.push(payload.runId);
              mark(`run start ${runStarts.length}`);
            }
          },
        });
        await operator.request("sessions.subscribe", {});
        const folder = path.join(root, "existing-folder");
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, "AGENTS.md"), "# Rules\n- Be brief.\n");
        steering = await observeWorkerSteering(gateway.wsUrl);
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          nodeConfig,
          deviceFolders: [folder],
          workerGatewayUrl: steering.url,
        });
        const name = `worker-steer-${inference}-${scenario}-${placement}`;
        const key = `agent:qa:${name}`;
        targetKey = key;
        await operator.request(
          "sessions.create",
          placement === "folder"
            ? { key, agentId: "qa", deviceFolder: { deviceId: identity.deviceId, path: folder } }
            : {
                key,
                agentId: "qa",
                worktree: true,
                worktreeName: name,
                worktreeBaseRef: "main",
                cwd: published.source,
              },
        );
        if (placement !== "local") {
          await operator.request(
            "sessions.dispatch",
            placement === "folder"
              ? { key, deviceId: identity.deviceId }
              : { key, profileId: "native" },
            { timeoutMs: PROOF_TIMEOUT_MS },
          );
        }
        await operator.request("sessions.messages.subscribe", { key });
        const describe = () => operator!.request<Described>("sessions.describe", { key });
        const baseManifestRef = (await describe()).session.placement?.workspaceBaseManifestRef;
        const waitRun = async (runId: string) => {
          let result: { status: string };
          do {
            result = await operator!.request<{ status: string }>(
              "agent.wait",
              { runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5000 },
            );
          } while (result.status === "pending");
          return result;
        };

        let workRunId = `worker-steer-work-${name}`;
        let sent: unknown;
        if (UI_DIR) {
          ui = await openControlUi(gateway, mark, () => requests.length);
          await ui.open(key);
          await ui.send(WORK_PROMPT);
          workRunId = await waitFor("work run start", () => runStarts[0]);
        } else {
          await operator.request("chat.send", {
            sessionKey: key,
            message: WORK_PROMPT,
            deliver: false,
            idempotencyKey: workRunId,
          });
        }
        // The nonce exists only after the first tool started; no earlier request can hold it.
        await waitFor("running worker tool", () =>
          (holdFirstResponse ? firstResponseHeld : toolStarted) ? true : undefined,
        );
        const requestsBeforeSteer = requests.length;
        let requesterFinished: unknown;
        let secondSent: unknown;
        // A paired input is accepted once the worker queued it for this run, not at the send ACK.
        const workerQueued = async (value: string) => {
          await waitFor("worker queued receipt", () => steering!.queued(value, workRunId));
          mark("worker queued receipt");
        };
        let cancelAck: unknown;
        if (scenario === "send") {
          // Another session messages the busy worker; its tool is held until that send returns.
          const requesterKey = `agent:qa:${name}-requester`;
          const requesterRunId = `worker-steer-requester-${name}`;
          await operator.request("sessions.create", { key: requesterKey, agentId: "qa" });
          await operator.request("chat.send", {
            sessionKey: requesterKey,
            message: REQUESTER_PROMPT,
            deliver: false,
            idempotencyKey: requesterRunId,
          });
          requesterFinished = await waitRun(requesterRunId);
        } else if (isBurst) {
          for (const [index, value] of burstValues.entries()) {
            await operator.request("chat.send", {
              sessionKey: key,
              message: `Also note ${value}.`,
              deliver: false,
              idempotencyKey: `worker-steer-burst-${index}-${name}`,
            });
          }
          mark("burst sends acked");
          if (placement !== "local") {
            for (const value of burstValues) {
              await workerQueued(value);
            }
          } else {
            // Local control: no worker receipt exists; let every send reach the run first.
            await new Promise((resolve) => {
              setTimeout(resolve, 1500);
            });
          }
        } else if (ui) {
          await ui.send(steerMessage);
          if (autoSteer) {
            // The automatic steer is accepted once the browser's own send is acknowledged.
            const [ack] = await waitFor("steer send ack", () => {
              const acked = ui!.acked("chat.send");
              return acked.length > 1 ? acked.slice(1) : undefined;
            });
            sent = ack!.result;
          }
        } else {
          mark("steer send");
          sent = await operator.request("chat.send", {
            sessionKey: key,
            message: steerMessage,
            deliver: false,
            idempotencyKey: `worker-steer-input-${name}`,
          });
          mark("steer send ack");
          if (scenario === "pair") {
            secondSent = await operator.request("chat.send", {
              sessionKey: key,
              message: `Also note ${secondNonce}.`,
              deliver: false,
              idempotencyKey: `worker-steer-second-${name}`,
            });
            mark("second steer send ack");
          }
          if ((scenario === "pair" || scenario === "cancel") && placement !== "local") {
            await workerQueued(nonce);
            if (scenario === "pair") {
              await workerQueued(secondNonce);
            }
          } else if (scenario === "pair" || scenario === "cancel") {
            // Local control: no worker receipt exists; let both sends reach the run before acting.
            await new Promise((resolve) => {
              setTimeout(resolve, 1500);
            });
            mark("admission settle elapsed");
          }
          if (scenario === "cancel") {
            cancelAck = await operator.request("chat.abort", {
              sessionKey: key,
              runId: `worker-steer-input-${name}`,
            });
            mark("steer cancel ack");
          }
          if (scenario === "pair" || scenario === "cancel") {
            releaseGate();
          }
        }
        let steered: unknown[] = [];
        if (queuedSteer) {
          // The row offers Steer only once the input waits in the queue, as the UI requires.
          const queued = await waitFor("queued steer row", async () => {
            const history = await readHistory(operator!, key);
            return history.pendingInputs?.items?.find(
              (item) =>
                text(item.message?.content).includes(nonce) &&
                item.state === "queued" &&
                item.queued,
            );
          });
          const sessionId = (await describe()).session.sessionId;
          // Double click: both requests name the same queued input.
          const click = () =>
            operator!.request("chat.steerNow", {
              sessionKey: key,
              sessionId,
              runId: queued.runId,
              retryQueued: true,
            });
          // queued: a double click; stop: one click whose acceptance is observed before Stop.
          if (ui) {
            await ui.steer.waitFor();
            await ui.shot(`${name}-1-queued`);
            await ui.steer.click({ clickCount: scenario === "queued" ? 2 : 1 });
            // Acceptance is observed from the browser's own Steer result before any Stop.
            await waitFor("steer result", () => (ui!.steerNow.length > 0 ? true : undefined));
            steered = [...ui.steerNow];
            expect.soft(steered).toEqual(steered.map(() => ({ status: "accepted" })));
          } else {
            mark("steer click");
            steered = await Promise.all(scenario === "queued" ? [click(), click()] : [click()]);
            mark("steer click ack");
            expect.soft(steered).toEqual(steered.map(() => ({ status: "accepted" })));
          }
        }
        if (isStop && placement !== "local") {
          await workerQueued(nonce);
        }
        let requestsAtStop = 0;
        let ackAt = Number.POSITIVE_INFINITY;
        // Sampled with the ACK itself, so every request is either before it or after it.
        let requestsAtAck = requests.length;
        let abortAck: unknown;
        let abortRunId: unknown;
        let stopByRunId: boolean | undefined;
        if (isStop || isBurst) {
          // Nothing between acceptance and Stop: no screenshot, history read or polling.
          requestsAtStop = requests.length;
          mark("stop click");
          if (ui) {
            await ui.stop.click();
            // Stop uses the session-owned route when the session is abortable, still by run ID.
            const call = await waitFor(
              "abort ack",
              () => ui!.acked("sessions.abort")[0] ?? ui!.acked("chat.abort")[0],
            );
            ackAt = call.ackAt!;
            requestsAtAck = call.requestsAtAck!;
            abortAck = call.result;
            // A session-key Stop names the run it ended in its ack.
            abortRunId =
              (call.params as { runId?: string } | undefined)?.runId ??
              (call.result as { abortedRunId?: string } | undefined)?.abortedRunId;
            stopByRunId = (call.params as { runId?: string } | undefined)?.runId !== undefined;
          } else {
            abortRunId = workRunId;
            abortAck = await operator
              .request("chat.abort", { sessionKey: key, runId: workRunId })
              .then((ack) => {
                ackAt = Date.now();
                requestsAtAck = requests.length;
                return ack;
              });
            mark("abort ack");
          }
        } else {
          requestsAtAck = requests.length;
        }
        const midRun = await readHistory(operator, key);
        await ui?.shot(`${name}-2-${isStop ? "stopped" : "steered"}`);
        const finished = await waitRun(workRunId);
        await node.waitForWorkersIdle();
        let readmittedOutcome: { status: string } | undefined;
        if (isStop) {
          // A run that survived Stop would now get its tool call and continue; give it the chance.
          releaseGate();
          // A proven-unused steer starts the next turn; read history once that turn settles.
          const readmitted = await waitFor("readmitted run start", () => runStarts[1]);
          mark("readmitted run");
          readmittedOutcome = await waitRun(readmitted);
          await node.waitForWorkersIdle();
        }
        if (isBurst) {
          releaseGate();
          // Every unused correction falls back once; wait until none is pending and each landed.
          await waitFor("burst follow-ups", () => runStarts[1]);
          const deadline = Date.now() + 120_000;
          for (;;) {
            const current = await readHistory(operator, key);
            const users = (current.messages ?? [])
              .filter((message) => message.role === "user")
              .map((message) => text(message.content));
            if (
              (current.pendingInputs?.total ?? 0) === 0 &&
              burstValues.every((value) => users.some((entry) => entry.includes(value)))
            ) {
              break;
            }
            if (Date.now() > deadline) {
              mark("burst follow-ups incomplete");
              break;
            }
            await new Promise((resolve) => {
              setTimeout(resolve, 250);
            });
          }
          await node.waitForWorkersIdle();
        }
        let uiNonceBubbles: number | undefined;
        if (ui) {
          await ui.shot(`${name}-3-finished`);
          // Reload: the browser rebuilds the session from the Gateway, not its live state.
          await ui.page.reload();
          await ui.open(key);
          await ui.pane.getByText(WORK_PROMPT).first().waitFor();
          uiNonceBubbles = await ui.pane.locator(".chat-group.user", { hasText: nonce }).count();
          await ui.shot(`${name}-4-reloaded`);
        }

        // Reload: a new client reads the persisted session, not this client's live state.
        reloaded = await connectWireClient({ gateway, role: "operator", identity: null });
        const history = await readHistory(reloaded, key);
        const users = (history.messages ?? [])
          .filter((message) => message.role === "user")
          .map((message) => text(message.content));
        const assistants = (history.messages ?? [])
          .filter((message) => message.role === "assistant")
          .map((message) => text(message.content));
        const firstSteered = requests.findIndex((request) => nonceCount(request) > 0);
        const pendingStates = (pending: History["pendingInputs"]) => ({
          total: pending?.total,
          states: pending?.items?.map((item) => item.state),
        });
        const resultWorkspace = async () => {
          if (placement === "folder") {
            return folder;
          }
          if (placement === "profile") {
            // A cancelled or stopped correction writes nothing, so its workspace need not change.
            await settlement.wait(
              operator!,
              key,
              signal,
              scenario === "cancel" || isStop || isBurst ? undefined : baseManifestRef,
            );
          }
          const described = (await describe()).session;
          return (described.execCwd ?? described.spawnedCwd)!;
        };
        const resultFile = path.join(await resultWorkspace(), RESULT_FILE);
        const runLabel = (index: number) => {
          const run = consumedBy.get(index + 1);
          if (run === undefined) {
            return null;
          }
          return run === workRunId ? "work" : run === runStarts[1] ? "follow-up" : "other";
        };
        // The route each run actually took, the follow-up included: whether the worker ran it, and
        // whether each of its model requests went through the Gateway.
        const routes = (isStop ? [workRunId, runStarts[1]] : [workRunId]).map((runId, index) => {
          const { epochs, gatewayInference } = steering!.run(runId ?? "");
          const modelRequests = requestRunStarts.filter((started) =>
            index === 0 ? started <= 1 : started === index + 1,
          ).length;
          return {
            run: index === 0 ? "work" : "follow-up",
            route:
              epochs.length === 0
                ? "local"
                : gatewayInference === 0
                  ? "worker"
                  : gatewayInference === modelRequests
                    ? "gateway"
                    : "mixed",
            epochs: epochs.length,
            gatewayInference,
            modelRequests,
          };
        });
        process.stderr.write(
          `[worker-steer:${inference}:${scenario}:${placement}] ${JSON.stringify({
            finished: (finished as { status?: string }).status,
            sent: (sent as { status?: string } | undefined)?.status,
            steered,
            midRunPending: pendingStates(midRun.pendingInputs),
            runStarts: runStarts.length,
            userSteerCopies: users.filter((entry) => entry.includes(nonce)).length,
            sawSteer: assistants.filter((entry) => entry.includes(`SAW ${nonce}`)).length,
            noSteer: assistants.some((entry) => entry.includes("NO-STEER")),
            pending: pendingStates(history.pendingInputs),
            nonceByRequest: requests.map(nonceCount),
            requestsAtStop: isStop ? requestsAtStop : undefined,
            requestsAtAck: isStop ? requestsAtAck : undefined,
            initiatedAfterAck: initiations.filter((at) => at > ackAt).length,
            requestRuns: requests.map((_, index) => runLabel(index)),
            // What each attributed request starts from: roles and counts, never content.
            runInputs: requests.flatMap((request, index) => {
              if (consumedBy.get(index + 1) === undefined) {
                return [];
              }
              const userMessages = request.messages.filter((message) => message.role === "user");
              return [
                {
                  run: runLabel(index),
                  lastRole: request.messages.at(-1)?.role,
                  users: userMessages.length,
                  lastUserHasNonce: text(userMessages.at(-1)?.content).includes(nonce),
                },
              ];
            }),
            abortAck,
            abortTargeted: isStop ? abortRunId === workRunId : undefined,
            stopByRunId,
            workerReceipts: steering?.receiptStates(),
            routes,
            requester: (requesterFinished as { status?: string } | undefined)?.status,
            sendResult: sendResult
              ? {
                  accepted: sendResult.includes("accepted"),
                  steered: sendResult.includes("steered"),
                }
              : undefined,
            requestsAtSendReturn,
            steerRowState: history.pendingInputs?.items?.find((item) =>
              text(item.message?.content).includes(nonce),
            )?.state,
            resultWritten: fs.existsSync(resultFile),
            timeline,
            firstSteered,
            uiNonceBubbles,
          })}\n`,
        );
        // The route each run actually took, from the worker's own connection, not its label: each
        // run made model requests, and only Gateway inference asked the Gateway for them.
        expect(
          routes.map(({ run, route, modelRequests }) => ({
            run,
            route,
            requested: modelRequests > 0,
          })),
          "selected inference route per run",
        ).toEqual(
          routes.map(({ run }) => ({
            run,
            route: placement === "local" ? "local" : inference,
            requested: true,
          })),
        );
        expect(requests.length, "model requests reached the provider").toBeGreaterThan(0);
        if (isBurst) {
          const copies = burstValues.map(
            (value) => users.filter((entry) => entry.includes(value)).length,
          );
          const receiptsByValue = burstValues.map((value) =>
            steering!.receiptsFor(value, workRunId),
          );
          process.stderr.write(
            `[worker-steer:burst:${placement}] ${JSON.stringify({
              finished: (finished as { status?: string }).status,
              runStarts: runStarts.length,
              copies,
              receipts: receiptsByValue.map((states) => states.join("+")),
              gatewayCloses: steering!.gatewayCloses(),
              sinceStopAck: steering!.timeline(ackAt),
              pending: pendingStates(history.pendingInputs),
              burstBeforeAck: requests.slice(0, requestsAtAck).map(carriesBurst),
              burstAfterAck: requests.slice(requestsAtAck).map(carriesBurst),
            })}\n`,
          );
          expect(abortRunId, "Stop targets the running turn").toBe(workRunId);
          expect(finished, "stopped run outcome").not.toMatchObject({ status: "ok" });
          // The worker reports every unused correction at once; the Gateway keeps its connection.
          expect(steering!.gatewayCloses(), "Gateway closed the worker connection").not.toContain(
            1008,
          );
          expect(receiptsByValue, "each correction queued, then reported unused, once").toEqual(
            burstValues.map(() => (placement === "local" ? [] : ["queued", "withdrawn"])),
          );
          // The stopped run never saw them; each falls back exactly once.
          expect(requests.slice(0, requestsAtAck).map(carriesBurst)).toEqual(
            requests.slice(0, requestsAtAck).map(() => 0),
          );
          expect(copies, "committed copies of each correction after reload").toEqual(
            burstValues.map(() => 1),
          );
          expect(pendingStates(history.pendingInputs), "pending corrections").toEqual({
            total: 0,
            states: [],
          });
          return;
        }
        expect(
          requests
            .slice(0, requestsBeforeSteer)
            .map(nonceCount)
            .every((n) => n === 0),
        ).toBe(true);
        if (scenario === "pair" || scenario === "cancel") {
          const after = requests.slice(requestsBeforeSteer);
          const carries = (request: ChatRequest, value: string) =>
            request.messages.some(
              (message) => message.role === "user" && text(message.content).includes(value),
            );
          process.stderr.write(
            `[worker-steer:${scenario}:${placement}] ${JSON.stringify({
              sent: (sent as { status?: string } | undefined)?.status,
              secondSent: (secondSent as { status?: string } | undefined)?.status,
              cancelAck,
              firstAfter: after[0]
                ? { first: carries(after[0], nonce), second: carries(after[0], secondNonce) }
                : undefined,
              steerReachedModel: after.some((request) => carries(request, nonce)),
            })}\n`,
          );
          // Neither scenario may end or replace the work run.
          expect(finished, "work run outcome").toMatchObject({ status: "ok" });
          expect(runStarts).toEqual([workRunId]);
          expect(after.length, "work run continued after the held response").toBeGreaterThan(0);
          if (scenario === "pair") {
            // Local applies the requested all-input mode: both corrections join one boundary.
            const [next] = after;
            expect(next && carries(next, nonce), "first correction at the next boundary").toBe(
              true,
            );
            expect(
              next && carries(next, secondNonce),
              "second correction at the same boundary",
            ).toBe(true);
          } else {
            expect(cancelAck, "Stop targets the correction alone").toMatchObject({
              ok: true,
              aborted: true,
              runIds: [`worker-steer-input-${name}`],
            });
            // Stopping the correction's own run withdraws it before the next model request.
            expect(
              after.some((request) => carries(request, nonce)),
              "cancelled correction reached the model",
            ).toBe(false);
            expect(fs.existsSync(resultFile), "cancelled correction's effect").toBe(false);
          }
          return;
        }
        if (scenario === "queued" && placement !== "local") {
          expect(steering.receiptsFor(nonce, workRunId)).toEqual(["queued"]);
        }
        if (!isStop) {
          expect(runStarts).toEqual([workRunId]);
        }
        const steerRow = history.pendingInputs?.items?.find((item) =>
          text(item.message?.content).includes(nonce),
        );
        const transcriptCopies = users.filter((entry) => entry.includes(nonce)).length;
        // Delivery into the work run itself: a steered response the work run consumed.
        const delivered = requests.some(
          (request, index) => consumedBy.get(index + 1) === workRunId && nonceCount(request) > 0,
        );
        if (scenario === "send") {
          // Admission-only: the sender returned while the worker's first tool was still held.
          expect(requesterFinished, "sender finished while the worker was busy").toMatchObject({
            status: "ok",
          });
          expect(requestsAtSendReturn).toBe(requestsBeforeSteer);
          expect(sendResult).toContain("accepted");
          expect(sendResult).toContain("steered");
        }
        if (isStop) {
          expect(abortRunId, "Stop targets the running turn").toBe(workRunId);
          // The tool is held, so the steer cannot reach the model before Stop.
          expect(
            requests.slice(0, requestsAtStop).map(nonceCount),
            "steer reached the model before Stop",
          ).toEqual(requests.slice(0, requestsAtStop).map(() => 0));
          expect
            .soft(
              requests.slice(requestsAtStop, requestsAtAck).map(nonceCount),
              "steer reached the model between Stop and its ACK",
            )
            .toEqual(requests.slice(requestsAtStop, requestsAtAck).map(() => 0));
          // Cancellation took effect: the stopped run neither completes nor calls the model again.
          expect(finished, "stopped run outcome").not.toMatchObject({ status: "ok" });
          // Every request after the ACK is the follow-up's own: it consumed the response. A late
          // request of the stopped run is consumed by it or by nobody.
          expect(
            requests.flatMap((_, index) =>
              index >= requestsAtAck && consumedBy.get(index + 1) !== runStarts[1]
                ? [index + 1]
                : [],
            ),
            "model requests after the abort ACK not consumed by the follow-up",
          ).toEqual([]);
          // The first response is held through Stop, so the steer can never reach this run.
          expect(delivered, "steer reached the stopped run").toBe(false);
        }
        if (isStop) {
          // Stop before the next model request proves the steer unused: as locally, it starts
          // the next turn exactly once, and the user sees it once.
          expect(runStarts, "unused steer re-admitted once after Stop").toEqual([
            workRunId,
            expect.any(String),
          ]);
          expect(runStarts[1]).not.toBe(workRunId);
          // The follow-up itself completes and its model input carries the correction.
          expect(readmittedOutcome, "readmitted run outcome").toMatchObject({ status: "ok" });
          expect(
            requests.flatMap((request, index) =>
              consumedBy.get(index + 1) === runStarts[1] ? [nonceCount(request)] : [],
            ),
            "the follow-up's model requests, each carrying the steer once",
          ).toEqual([1]);
          expect(transcriptCopies, "committed steer copies after reload").toBe(1);
          expect(steerRow, "unused steer left a pending row after its follow-up").toBeUndefined();
          if (uiNonceBubbles !== undefined) {
            expect(uiNonceBubbles).toBe(1);
          }
          return;
        }
        // Delivered input consumes its original pending row in the same write: one copy, no row.
        // Inter-session mail is not a user bubble, locally or remotely.
        expect(transcriptCopies).toBe(scenario === "send" ? 0 : 1);
        expect(steerRow, "delivered steer left a pending row").toBeUndefined();
        if (uiNonceBubbles !== undefined) {
          expect(uiNonceBubbles, "steer bubbles after reload").toBe(1);
        }
        expect(finished).toMatchObject({ status: "ok" });
        // A later model request of the same run carries the steer exactly once.
        expect(firstSteered).toBeGreaterThanOrEqual(requestsBeforeSteer);
        expect(nonceCount(requests[firstSteered]!)).toBe(1);
        expect(assistants.filter((entry) => entry.includes(`SAW ${nonce}`))).toHaveLength(1);
        expect(assistants.some((entry) => entry.includes("NO-STEER"))).toBe(false);
        expect(fs.readFileSync(resultFile, "utf8")).toBe(`${nonce}\n`);
      },
      async () => {
        releaseGate();
        await node?.stop();
        await steering?.close();
      },
      async () => {
        await ui?.browser.close();
        await reloaded?.stopAndWait({ timeoutMs: 2000 });
        await operator?.stopAndWait({ timeoutMs: 2000 });
      },
      () => stopQaGatewayFixture(gatewayOwner),
      () => closeNativeProvider(provider),
      () => (published ? closeWireServer(published.server) : undefined),
    );
  },
);
