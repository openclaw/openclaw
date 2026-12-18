import { channel } from "node:diagnostics_channel";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  completedResponse,
  outputItem,
  wireCall,
  wireMessage,
} from "../../packages/ai/src/transports/openai-stream-cases.test-support.js";
import type { WorkerLiveEventParams } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import type { WorkerLaunchDescriptor } from "./launch-descriptor.js";
import type { NativeInferenceStartup } from "./native-inference-startup.js";
import {
  closeNativeServers,
  expectNativeRequests,
  expectNoProxyInference,
  nativeProviderFixture,
  listenNativeServer,
} from "./native-worker.test-support.js";
import type { NodeExecutionContext } from "./node-execution-context.js";
import { ComposedGatewayHarness, SESSION_ID } from "./worker-fault-injection.test-support.js";
import { parseWorkerProcessMessage } from "./worker-process-protocol.js";
import {
  createWorkerProcessTestHarness,
  type WorkerProcessTestExit,
} from "./worker-process.test-support.js";

const LOCAL_KEY = "oc-sent-v2." + "A".repeat(48) + ".end";
const MODEL = { provider: "openai", model: "local-worker-model" };
const servers: Server[] = [];
let gateway: ComposedGatewayHarness | undefined;
let activeTestSignal: AbortSignal;

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async ({ signal }) => {
    try {
      await workers.close(signal);
      await closeNativeServers(servers);
      await gateway?.close();
      gateway = undefined;
    } finally {
      cleanup();
    }
  }),
);

const workers = createWorkerProcessTestHarness((prefix) => tempDirs.make(prefix));

function owner(): ComposedGatewayHarness {
  return expectDefined(gateway, "Gateway fixture");
}

function messages() {
  return SessionManager.open(owner().sessionTarget)
    .getEntries()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

async function localDescriptor(): Promise<WorkerLaunchDescriptor> {
  const descriptor = await owner().createDescriptor({ modelRef: MODEL });
  descriptor.assignment.inference = "runtime-local";
  descriptor.assignment.inferenceOptions = { reasoning: "low" };
  descriptor.assignment.toolAuthority.exec = { host: "gateway", security: "full", ask: "off" };
  descriptor.assignment.permissionMode = "full";
  descriptor.assignment.workerContainmentRoot = descriptor.assignment.workspaceDir;
  return descriptor;
}

function startupFor(descriptor: WorkerLaunchDescriptor, baseUrl: string): NativeInferenceStartup {
  return {
    credentials: { [`${MODEL.provider}/${MODEL.model}`]: LOCAL_KEY },
    config: {
      models: [
        {
          provider: MODEL.provider,
          id: MODEL.model,
          api: "openai-completions",
          baseUrl,
          contextWindow: 32768,
          maxTokens: 173,
          reasoning: true,
          thinkingLevelMap: { low: "low", high: null },
          cost: { input: 2, output: 7, cacheRead: 0.5, cacheWrite: 3 },
        },
      ],
      workspace: descriptor.assignment.workspaceDir,
    },
  };
}

async function launch(
  descriptor: WorkerLaunchDescriptor,
  startup?: NativeInferenceStartup,
  nodeExecution?: NodeExecutionContext,
) {
  return workers.launch({
    descriptor,
    startup,
    nodeExecution,
    signal: activeTestSignal,
    diagnostics: () => ({
      admissions: owner().admissions.length,
      methods: owner().requests.map((request) => request.method),
    }),
  });
}

function extractLastUserInputText(requestBody: string): string {
  const parsed = JSON.parse(requestBody) as {
    input?: Array<{ role?: string; content?: string | Array<{ text?: string }> }>;
  };
  for (let i = (parsed.input?.length ?? 0) - 1; i >= 0; i -= 1) {
    const item = parsed.input?.[i];
    if (item?.role !== "user") {
      continue;
    }
    if (typeof item.content === "string") {
      return item.content;
    }
    if (Array.isArray(item.content)) {
      const textPart = item.content
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("");
      if (textPart) {
        return textPart;
      }
    }
  }
  throw new Error(`Missing user input text in OpenAI Responses request: ${requestBody}`);
}

function splitIntoChunks(value: string, parts: number): string[] {
  const size = Math.max(1, Math.ceil(value.length / parts));
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += size) {
    chunks.push(value.slice(i, i + size));
  }
  return chunks;
}

function streamedTextEvents(responseId: string, messageId: string, textValue: string, parts = 4) {
  const message = wireMessage(messageId, textValue);
  return [
    outputItem("added", { ...message, status: "in_progress", content: [] }),
    ...splitIntoChunks(textValue, parts).map((delta) => ({
      type: "response.output_text.delta",
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      delta,
    })),
    {
      type: "response.output_text.done",
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      text: textValue,
    },
    outputItem("done", message),
    completedResponse(responseId, [message]),
  ];
}

function formatSseEvents(events: readonly Record<string, unknown>[]): string {
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

function result(exit: WorkerProcessTestExit) {
  expect(exit.code, exit.stderr).toBe(0);
  const lines = exit.stdout.trim().split("\n");
  expect(lines, exit.stderr).toHaveLength(1);
  const parsed = parseWorkerProcessMessage(JSON.parse(lines[0]!));
  if (parsed?.type !== "result") {
    throw new Error("Native worker did not emit a terminal result");
  }
  return parsed;
}

function providerFixture(mode: "tools" | "pending" = "tools") {
  const final = "Local worker completed.";
  return nativeProviderFixture(
    servers,
    MODEL.model,
    (request) => {
      if (mode === "pending") {
        return undefined;
      }
      if (request === 1) {
        return {
          name: "exec",
          args: {
            command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(owner().root, "tool-proof.mjs"))}`,
            yieldMs: 10000,
          },
        };
      }
      if (request === 2) {
        return { name: "read", args: { path: path.join(owner().root, "tool-proof.json") } };
      }
      return final;
    },
    final,
  );
}

async function pendingWorker() {
  const provider = await providerFixture("pending");
  const descriptor = await localDescriptor();
  const worker = await launch(descriptor, startupFor(descriptor, provider.baseUrl));
  await withinTest(provider.entered, activeTestSignal);
  return { provider, descriptor, worker };
}

function observeModelCalls() {
  const observed: Record<string, unknown>[] = [];
  const events = channel("openclaw.worker.model");
  const capture = (event: unknown) => {
    if (isRecord(event)) {
      observed.push(event);
    }
  };
  events.subscribe(capture);
  onTestFinished(() => events.unsubscribe(capture));
  return observed;
}

function addSiblingModel(startup: NativeInferenceStartup) {
  startup.config.models.push({ ...startup.config.models[0]!, id: "other-worker-model" });
  startup.credentials[`${MODEL.provider}/other-worker-model`] = "synthetic-other-worker-key";
}

describe.skipIf(process.platform === "win32")(
  "native inference through an actual worker process",
  () => {
    beforeEach(async ({ signal }) => {
      activeTestSignal = signal;
      gateway = await ComposedGatewayHarness.create(tempDirs.make("oc-native-gw-"));
      await gateway.start();
    });

    it("reports two native calls and a provider retry even when Gateway does not acknowledge observations", async () => {
      const observed = observeModelCalls();
      const requests: string[] = [];
      const tool = wireCall("proof", "read", JSON.stringify({ path: "note.txt" }));
      const [answer, secret, rawError] = [
        "Synthetic final answer",
        "Synthetic tool output",
        "Fixture item already exists",
      ];
      await writeFile(path.join(owner().root, "note.txt"), secret);
      const port = await listenNativeServer(
        createServer((request, response) => {
          void text(request)
            .then((body) => {
              requests.push(body);
              if (requests.length === 2) {
                response
                  .writeHead(400, { "content-type": "application/json" })
                  .end(JSON.stringify({ error: { code: "item_conflict", message: rawError } }));
                return;
              }
              const event =
                requests.length === 1
                  ? completedResponse("resp_tool", [tool])
                  : completedResponse("resp_final", [wireMessage("msg_final", answer)]);
              response
                .writeHead(200, { "content-type": "text/event-stream" })
                .end(`data: ${JSON.stringify(event)}\n\n`);
            })
            .catch(() => response.destroy());
        }),
        servers,
      );
      const descriptor = await localDescriptor();
      let withheldReplies = 0;
      owner().withholdReply = (method) =>
        method === "worker.model.observe" && ++withheldReplies > 0;
      const startup = startupFor(descriptor, `http://127.0.0.1:${port}/v1`);
      startup.config.models[0]!.api = "openai-responses";
      const worker = await launch(descriptor, startup);
      expect(result(await worker.finish()).result).toMatchObject({ status: "completed" });
      expect(messages().at(-1)).toMatchObject({ content: [{ type: "text", text: answer }] });
      expect(requests).toHaveLength(3);
      expect(requests[1]).toContain(secret);
      expect(requests[2]).toContain(secret);
      expect(withheldReplies).toBe(7);
      const first = observed[0]?.modelCallId;
      const second = observed[3]?.modelCallId;
      expect(typeof first).toBe("string");
      expect(typeof second).toBe("string");
      expect(first).not.toBe(second);
      const stages = observed.map((e) => [e.modelCallId, e.stage, e.attempt, e.httpStatus]);
      expect(stages).toEqual([
        [first, "started", undefined, undefined],
        [first, "attempt", 1, 200],
        [first, "succeeded", undefined, undefined],
        [second, "started", undefined, undefined],
        [second, "attempt", 1, 400],
        [second, "attempt", 2, 200],
        [second, "succeeded", undefined, undefined],
      ]);
      for (const event of observed) {
        expect(event).toMatchObject({
          runId: descriptor.assignment.runId,
          sessionId: descriptor.admission.sessionId,
          ...MODEL,
        });
      }
      const record = JSON.stringify([observed, owner().requestParams("worker.model.observe")]);
      for (const privateValue of [LOCAL_KEY, answer, rawError, secret, "fault injection"]) {
        expect(record).not.toContain(privateValue);
      }
    }, 40_000);

    it("uses private startup model/auth, executes local tools, and durably commits their transcript", async () => {
      const provider = await providerFixture();
      const descriptor = await localDescriptor();
      const gitConfigFile = path.join(tempDirs.make("worker-node-config-"), "gitconfig");
      await writeFile(gitConfigFile, "[example]\n  catalog = from-host\n", { mode: 0o444 });
      await writeFile(
        path.join(owner().root, "tool-proof.mjs"),
        'import { readFileSync, writeFileSync } from "node:fs";\n' +
          'import { execFileSync } from "node:child_process";\n' +
          "const ancestors = []; let pid = process.ppid;\n" +
          'if (process.platform === "linux") { while (pid > 1 && ancestors.length < 20) { ancestors.push(pid); const stat = readFileSync("/proc/" + pid + "/stat", "utf8"); pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]); } }\n' +
          'const proof = { pid: process.pid, ancestors, catalog: execFileSync("/usr/bin/git", ["config", "--get", "example.catalog"], {encoding: "utf8"}).trim(), toolData: JSON.parse(process.env.OPENCLAW_WORKER_TOOL_DATA), carrierPresent: "OPENCLAW_NODE_WORKER_EXECUTION" in process.env, startupPresent: process.argv.includes("--internal-worker-native-inference"), credentialPresent: "WORKER_TEST_PROVIDER_KEY" in process.env };\n' +
          'writeFileSync(new URL("./tool-proof.json", import.meta.url), JSON.stringify(proof)); console.log("worker tool wrote proof");\n',
      );
      const registry = startupFor(descriptor, provider.baseUrl);
      registry.config.models[0]!.headers = { "x-local-registry": "worker-startup" };
      addSiblingModel(registry);
      const worker = await launch(descriptor, registry, {
        gitConfigFile,
        toolData: { catalog: "selected" },
      });
      const outcome = result(await worker.finish());
      expect(outcome).toMatchObject({ retainWorker: false, result: { status: "completed" } });
      expect(worker.child.pid).not.toBe(process.pid);
      const proof = JSON.parse(await readFile(path.join(owner().root, "tool-proof.json"), "utf8"));
      expect(proof).toMatchObject({
        catalog: "from-host",
        toolData: { catalog: "selected" },
        carrierPresent: false,
        startupPresent: false,
        credentialPresent: false,
      });
      expect(proof.pid).not.toBe(process.pid);
      expect(proof.pid).not.toBe(worker.child.pid);
      if (process.platform === "linux") {
        expect(proof.ancestors).toContain(worker.child.pid);
      }
      expectNativeRequests(provider, 3, {
        url: "/v1/chat/completions",
        headers: { authorization: "Bearer " + LOCAL_KEY, "x-local-registry": "worker-startup" },
        body: { model: MODEL.model, max_completion_tokens: 173, reasoning_effort: "low" },
      });
      expect(JSON.stringify(provider.requests[2]!.body.messages)).toContain("startupPresent");
      expectNoProxyInference(owner());
      expect(owner().requestParams("worker.model.observe")).toHaveLength(0);
      expect(owner().admissions).toHaveLength(1);
      const transcript = messages();
      expect(transcript).toMatchObject([
        { role: "user" },
        { role: "assistant" },
        { role: "toolResult", toolName: "exec", isError: false },
        { role: "assistant" },
        { role: "toolResult", toolName: "read", isError: false },
        {
          role: "assistant",
          provider: MODEL.provider,
          model: MODEL.model,
          api: "openai-completions",
          content: [{ type: "text", text: "Local worker completed." }],
          stopReason: "stop",
          usage: {
            input: 10,
            output: 3,
            cost: { input: expect.closeTo(0.00002, 10), output: expect.closeTo(0.000021, 10) },
          },
        },
      ]);
      expect(outcome.result).toMatchObject({
        transcriptLeafId: SessionManager.open(owner().sessionTarget).getLeafId(),
      });
      expect(JSON.stringify(provider.requests)).not.toContain("synthetic-other-worker-key");
      expect(JSON.stringify(owner().requests)).not.toContain(LOCAL_KEY);
      expect(JSON.stringify(transcript)).not.toContain(LOCAL_KEY);
    }, 40_000);

    it.each([
      "missing model config",
      "unknown model",
      "wrong workspace",
      "unsupported reasoning",
    ] as const)(
      "rejects %s before provider HTTP",
      async (scenario) => {
        const provider = await providerFixture();
        const descriptor = await localDescriptor();
        const startup = startupFor(descriptor, provider.baseUrl);
        addSiblingModel(startup);
        if (scenario === "unknown model") {
          descriptor.assignment.modelRef = {
            ...descriptor.assignment.modelRef,
            model: "missing-model",
          };
        }
        if (scenario === "wrong workspace") {
          startup.config.workspace = path.dirname(startup.config.workspace);
        }
        if (scenario === "unsupported reasoning") {
          descriptor.assignment.inferenceOptions = { reasoning: "high" };
        }
        const worker = await launch(
          descriptor,
          scenario === "missing model config" ? undefined : startup,
        );
        const exit = await worker.finish();
        expect(exit.code).toBe(1);
        expect(exit.stderr).toContain(
          scenario === "missing model config"
            ? "no node-local model configuration"
            : scenario === "unsupported reasoning"
              ? "thinking level is not supported"
              : "does not match the admitted workspace or model",
        );
        expect(provider.requests).toEqual([]);
        if (scenario !== "unsupported reasoning") {
          expect(owner().admissions).toEqual([]);
          expect(messages()).toEqual([]);
        }
        expectNoProxyInference(owner());
      },
      40_000,
    );

    it("cancels pending native HTTP and settles without submitting new transcript messages", async () => {
      const observed = observeModelCalls();
      const { provider, worker } = await pendingWorker();
      const before = messages();
      const commitsBefore = owner().requestParams("worker.transcript.commit").length;
      expect(before.map((message) => message.role)).toEqual(["user"]);
      worker.cancel();
      const outcome = result(await worker.finish());
      expect(outcome.result).toMatchObject({ status: "failed", reason: "turn-failed" });
      await withinTest(provider.disconnected, activeTestSignal);
      expect(provider.requests).toHaveLength(1);
      expect(observed[0]?.stage).toBe("started");
      const modelCallId = observed[0]?.modelCallId;
      expect(observed.at(-1)).toMatchObject({ modelCallId, stage: "cancelled" });
      expect(messages()).toEqual(before);
      expect(owner().requestParams("worker.transcript.commit")).toHaveLength(commitsBefore);
      const finishing = owner()
        .requestParams("worker.live-event")
        .map((request) => request as WorkerLiveEventParams)
        .filter(({ event }) => event.kind === "lifecycle" && event.payload.phase === "finishing");
      expect(finishing).toHaveLength(1);
      expect(finishing[0]?.event).toMatchObject({
        kind: "lifecycle",
        payload: { phase: "finishing", aborted: true, stopReason: "aborted" },
      });
      expect(owner().placementStore.get(SESSION_ID)?.lastLiveEventAckCursor).toBe(
        finishing[0]!.seq,
      );
      expectNoProxyInference(owner());
    }, 40_000);

    it.each(["held Gateway outage", "placement replacement"])(
      "fences pending native HTTP after %s",
      async (scenario) => {
        const { provider, descriptor, worker } = await pendingWorker();
        const admitted = owner().admissions.length;
        const before = messages();
        if (scenario === "held Gateway outage") {
          const resume = owner().pauseConnections();
          try {
            await owner().reclaimWithCredential(
              "synthetic-outage-replacement",
              "replacement-outage-run",
            );
            await withinTest(provider.disconnected, activeTestSignal);
            expect(owner().admissions).toHaveLength(admitted);
            expect(provider.requests).toHaveLength(1);
            expect(messages()).toEqual(before);
            expectNoProxyInference(owner());
          } finally {
            resume();
          }
        } else {
          const epoch = await owner().reclaimWithCredential(
            "synthetic-replacement-credential",
            "replacement-run",
          );
          expect(epoch).toBeGreaterThan(descriptor.admission.ownerEpoch);
          owner().partition();
        }
        expect(result(await worker.finish())).toMatchObject({
          result: { status: "failed", reason: "node-lost" },
          retainWorker: false,
        });
        expect(owner().admissions).toHaveLength(admitted);
        expect(provider.requests).toHaveLength(1);
        await withinTest(provider.disconnected, activeTestSignal);
        if (scenario === "placement replacement") {
          provider.release();
        }
        expect(messages()).toEqual(before);
        expectNoProxyInference(owner());
      },
      40_000,
    );

    it("keeps an unselected sibling Gateway-proxied even when local startup is provisioned", async () => {
      const provider = await providerFixture();
      const descriptor = await owner().createDescriptor();
      owner().providerPlan = { kind: "immediate", text: "Gateway-proxied sibling completed." };
      const worker = await launch(descriptor, startupFor(descriptor, provider.baseUrl));
      expect(result(await worker.finish()).result).toMatchObject({ status: "completed" });
      expect(owner().providerCalls).toBe(1);
      expect(owner().requestParams("worker.inference.start")).toHaveLength(1);
      expect(provider.requests).toEqual([]);
      expect(messages().at(-1)).toMatchObject({
        content: [{ type: "text", text: "Gateway-proxied sibling completed." }],
      });
    }, 40_000);

    it("refuses echoed settled-turn recovery instructions before persisting, previewing, or retrying", async () => {
      const requests: string[] = [];
      const echoedPayloads: string[] = [];
      const tool = wireCall("echo_proof", "exec", JSON.stringify({ command: "echo settled-ok" }));
      const answer = "Settled echo recovery answer: command printed settled-ok.";
      const port = await listenNativeServer(
        createServer((request, response) => {
          void text(request)
            .then((body) => {
              requests.push(body);
              let events: Record<string, unknown>[];
              if (requests.length === 1) {
                events = [completedResponse("resp_tool", [tool])];
              } else if (requests.length === 2) {
                events = [completedResponse("resp_empty", [])];
              } else if (requests.length === 3) {
                const echoed = `> "${extractLastUserInputText(body)}"`;
                echoedPayloads.push(echoed);
                events = [completedResponse("resp_echo", [wireMessage("msg_echo", echoed)])];
              } else {
                events = [completedResponse("resp_answer", [wireMessage("msg_answer", answer)])];
              }
              response
                .writeHead(200, { "content-type": "text/event-stream" })
                .end(formatSseEvents(events));
            })
            .catch(() => response.destroy());
        }),
        servers,
      );
      const descriptor = await localDescriptor();
      const startup = startupFor(descriptor, `http://127.0.0.1:${port}/v1`);
      startup.config.models[0]!.api = "openai-responses";
      const worker = await launch(descriptor, startup);

      expect(result(await worker.finish()).result).toMatchObject({ status: "completed" });
      expect(requests).toHaveLength(4);
      expect(echoedPayloads).toHaveLength(1);
      const echoed = echoedPayloads[0]!;
      expect(requests[3]).not.toContain(echoed);

      const persistedTexts = messages()
        .filter((message) => message.role === "assistant")
        .flatMap((message) =>
          message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
        );
      expect(persistedTexts.some((entry) => entry.includes(echoed))).toBe(false);
      expect(persistedTexts).toContain(answer);

      const liveAssistantTexts = owner()
        .requestParams("worker.live-event")
        .map((request) => request as WorkerLiveEventParams)
        .flatMap(({ event }) => (event.kind === "assistant" ? [event.payload.text] : []));
      expect(liveAssistantTexts.some((entry) => entry.includes(echoed))).toBe(false);
      expect(liveAssistantTexts).toContain(answer);
    }, 40_000);

    it("preserves incomplete failure without persisting or previewing across two consecutive echoes", async () => {
      const requests: string[] = [];
      const echoedPayloads: string[] = [];
      const tool = wireCall("echo_twice", "exec", JSON.stringify({ command: "echo settled-ok" }));
      const port = await listenNativeServer(
        createServer((request, response) => {
          void text(request)
            .then((body) => {
              requests.push(body);
              let events: Record<string, unknown>[];
              if (requests.length === 1) {
                events = [completedResponse("resp_tool", [tool])];
              } else if (requests.length === 2) {
                events = [completedResponse("resp_empty", [])];
              } else {
                const echoed = `> "${extractLastUserInputText(body)}"`;
                echoedPayloads.push(echoed);
                events = streamedTextEvents(
                  `resp_echo_${requests.length}`,
                  `msg_echo_${requests.length}`,
                  echoed,
                );
              }
              response
                .writeHead(200, { "content-type": "text/event-stream" })
                .end(formatSseEvents(events));
            })
            .catch(() => response.destroy());
        }),
        servers,
      );
      const descriptor = await localDescriptor();
      const startup = startupFor(descriptor, `http://127.0.0.1:${port}/v1`);
      startup.config.models[0]!.api = "openai-responses";
      const worker = await launch(descriptor, startup);

      expect(result(await worker.finish()).result).toMatchObject({
        status: "failed",
        reason: "turn-failed",
      });
      expect(requests).toHaveLength(4);
      expect(echoedPayloads).toHaveLength(2);
      expect(requests[3]).not.toContain(echoedPayloads[0]!);

      const persistedTexts = messages()
        .filter((message) => message.role === "assistant")
        .flatMap((message) =>
          message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
        );
      for (const echoed of echoedPayloads) {
        expect(persistedTexts.some((entry) => entry.includes(echoed))).toBe(false);
      }

      const liveAssistantTexts = owner()
        .requestParams("worker.live-event")
        .map((request) => request as WorkerLiveEventParams)
        .flatMap(({ event }) => (event.kind === "assistant" ? [event.payload.text] : []));
      expect(liveAssistantTexts).toEqual([]);

      const commitMessages = owner()
        .requestParams("worker.transcript.commit")
        .map((request) => JSON.stringify(request));
      for (const echoed of echoedPayloads) {
        expect(commitMessages.some((entry) => entry.includes(echoed))).toBe(false);
      }
    }, 40_000);

    it("preserves completed tool evidence without retrying when a tool-enabled continuation runs a write then ends empty", async () => {
      const requests: string[] = [];
      const markerPath = path.join(owner().root, "continuation-write.txt");
      await writeFile(path.join(owner().root, "readonly-input.txt"), "read-only fixture\n");
      const readTool = wireCall(
        "read_step",
        "read",
        JSON.stringify({ path: "readonly-input.txt" }),
      );
      const writeTool = wireCall(
        "write_step",
        "exec",
        JSON.stringify({ command: "echo done >> continuation-write.txt" }),
      );
      const port = await listenNativeServer(
        createServer((request, response) => {
          void text(request)
            .then((body) => {
              requests.push(body);
              let events: Record<string, unknown>[];
              if (requests.length === 1) {
                events = [completedResponse("resp_read", [readTool])];
              } else if (requests.length === 2) {
                events = [completedResponse("resp_empty_after_read", [])];
              } else if (requests.length === 3) {
                events = [completedResponse("resp_write", [writeTool])];
              } else {
                events = [completedResponse("resp_empty_after_write", [])];
              }
              response
                .writeHead(200, { "content-type": "text/event-stream" })
                .end(formatSseEvents(events));
            })
            .catch(() => response.destroy());
        }),
        servers,
      );
      const descriptor = await localDescriptor();
      const startup = startupFor(descriptor, `http://127.0.0.1:${port}/v1`);
      startup.config.models[0]!.api = "openai-responses";
      const worker = await launch(descriptor, startup);

      expect(result(await worker.finish()).result).toMatchObject({
        status: "failed",
        reason: "turn-failed",
      });
      // Must not run a second tool-enabled continuation retry over the completed write.
      expect(requests).toHaveLength(4);
      const markerLines = (await readFile(markerPath, "utf8")).trim().split("\n");
      expect(markerLines).toEqual(["done"]);

      const toolResults = messages().filter((message) => message.role === "toolResult");
      expect(toolResults).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: "toolResult", toolName: "read", isError: false }),
          expect.objectContaining({ role: "toolResult", toolName: "exec", isError: false }),
        ]),
      );
    }, 40_000);
  },
);
