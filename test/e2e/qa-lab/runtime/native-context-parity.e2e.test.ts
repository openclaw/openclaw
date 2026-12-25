import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import { CHECKPOINT_PROOF_SECTIONS } from "./gateway-compaction-checkpoint-provider.fixture.js";
import { CHECKPOINT_INSTRUCTION_OPENING } from "./gateway-compaction-provider.fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
} from "./native-provider-proof-fixture.js";
import {
  connectWireClient,
  createPairedNodeWorkerHost,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const PHASES = ["seed", "cross", "next"] as const;
type Side = "local" | "paired";
type Phase = (typeof PHASES)[number];
type ProviderBody = {
  messages?: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
  stream?: boolean;
};
type HistoryMessage = { role?: string; content?: unknown; __openclaw?: { kind?: string } };

const CHECKPOINT = CHECKPOINT_PROOF_SECTIONS.map(
  (section) =>
    `## ${section}\n- ${section === "Goal" ? "CTX-CHECKPOINT: return final answer after two reads." : "None."}`,
).join("\n\n");

// Scripted usage crosses the 32k context budget after the second read of the cross turn, so the
// request boundary must commit a checkpoint before the run continues on either host.
function scriptedProvider(state: { phase: Phase; reads: number }) {
  const actions: Array<{ phase: Phase; action: string; checkpoint: boolean; file: boolean }> = [];
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      if (request.url === "/v1/embeddings") {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: [{ index: 0, embedding: [0, 1] }] }));
        return;
      }
      const body = JSON.parse(raw) as ProviderBody;
      const tools = body.tools ?? [];
      const serialized = JSON.stringify(body.messages ?? []);
      const summary = serialized.includes(CHECKPOINT_INSTRUCTION_OPENING);
      const checkpoint = serialized.includes("CTX-CHECKPOINT");
      const action = summary
        ? "summary"
        : tools.length === 0
          ? "auxiliary"
          : state.phase === "cross" && state.reads < 2 && !checkpoint
            ? "read"
            : `${state.phase}-ok`;
      if (action !== "auxiliary") {
        actions.push({
          phase: state.phase,
          action,
          checkpoint,
          file: serialized.includes("CTX-FILE"),
        });
      }
      if (actions.length > 30) {
        response.writeHead(400).end();
        return;
      }
      const promptTokens =
        action === "read"
          ? state.reads
            ? 27_900
            : 23_700
          : state.phase === "seed"
            ? 10_500
            : summary
              ? 26_000
              : checkpoint
                ? 5_300
                : state.phase === "next"
                  ? 12_800
                  : 28_600;
      if (action === "read") {
        state.reads++;
      }
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 30,
        total_tokens: promptTokens + 30,
      };
      const delta =
        action === "read"
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_read_0${state.reads}`,
                  type: "function",
                  function: {
                    name: "read",
                    arguments: JSON.stringify({
                      path: state.reads === 1 ? "pressure.txt" : "more.txt",
                    }),
                  },
                },
              ],
            }
          : { role: "assistant", content: summary ? CHECKPOINT : action };
      const finishReason = action === "read" ? "tool_calls" : "stop";
      const base = { id: `chatcmpl-${actions.length}`, created: 1, model: modelId };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [{ index: 0, message: delta, finish_reason: finishReason }],
            usage,
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const part of [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
        { choices: [], usage },
      ]) {
        response.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...part })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, actions, errors };
}

it.skipIf(process.platform === "win32")(
  "commits a context checkpoint before continuing a tool round on either host",
  async (context) => {
    const owner = createQaGatewayChild();
    const state: { phase: Phase; reads: number } = { phase: "seed", reads: 0 };
    const provider = scriptedProvider(state);
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("ctx-parity-");
        const baseUrl = await listenNativeProvider(provider.server);
        const workspaceDir = path.join(root, "local");
        const folder = path.join(root, "paired");
        for (const dir of [workspaceDir, folder]) {
          await mkdir(dir, { recursive: true });
          await writeFile(
            path.join(dir, "more.txt"),
            `CTX-MORE\n${"three four five six seven eight nine ten\n".repeat(250)}`,
          );
          await writeFile(
            path.join(dir, "pressure.txt"),
            `CTX-FILE\n${"one two three four five six seven eight nine ten\n".repeat(470)}`,
          );
        }
        const gateway = await startPairedNodeWorkerGateway({
          owner,
          workspaceDir,
          providerBaseUrl: baseUrl.replace(/\/v1$/u, ""),
          command: {
            executablePath: process.execPath,
            argsPrefix: [path.resolve("dist/index.js")],
            tempParentDir: root,
          },
          mutateConfig: (config) => ({
            ...config,
            agents: {
              ...config.agents,
              defaults: {
                ...config.agents?.defaults,
                compaction: {
                  ...config.agents?.defaults?.compaction,
                  keepRecentTokens: 2048,
                  memoryFlush: { enabled: false },
                },
              },
            },
            models: {
              ...config.models,
              providers: {
                ...config.models?.providers,
                [providerId!]: {
                  apiKey: "synthetic-context-fixture",
                  api: "openai-completions",
                  baseUrl,
                  models: [
                    nativeModel(modelId!, { contextWindow: 131_072, contextTokens: 32_768 }),
                  ],
                },
              },
            },
          }),
        });
        const connect = () => connectWireClient({ gateway, role: "operator", identity: null });
        operator = await connect();
        node = await createPairedNodeWorkerHost({
          root,
          gateway,
          operator,
          capacity: 1,
          deviceFolders: [folder],
        });

        const markers = async (key: string) =>
          (
            await operator!.request<{ messages: HistoryMessage[] }>("chat.history", {
              sessionKey: key,
              limit: 100,
            })
          ).messages.filter((m) => m["__openclaw"]?.kind === "compaction").length;
        const observed: Record<Side, unknown> = { local: undefined, paired: undefined };

        for (const side of ["local", "paired"] as const) {
          const key = `agent:qa:dashboard:ctx-${side}`;
          await operator.request("sessions.create", {
            key,
            agentId: "qa",
            ...(side === "paired"
              ? { deviceFolder: { deviceId: node.identity.deviceId, path: folder } }
              : {}),
          });
          if (side === "paired") {
            const dispatched = await operator.request<{ placement: { state: string } }>(
              "sessions.dispatch",
              { key, deviceId: node.identity.deviceId },
              { timeoutMs: PROOF_TIMEOUT_MS },
            );
            expect(dispatched.placement.state).toBe("active");
          }
          state.reads = 0;
          const start = provider.actions.length;
          let reloaded = -1;
          for (const phase of PHASES) {
            state.phase = phase;
            const message =
              phase === "seed"
                ? `CTX-SEED ${"alpha beta gamma delta ".repeat(1000)}`
                : phase === "cross"
                  ? "CTX-CROSS read pressure.txt and answer."
                  : "CTX-NEXT confirm.";
            const runId = `ctx-${side}-${phase}`;
            const started = await operator.request<{ runId: string }>("chat.send", {
              sessionKey: key,
              message,
              deliver: false,
              idempotencyKey: runId,
            });
            const result = await operator.request<{ status?: string }>(
              "agent.wait",
              { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
            expect.soft(result.status, `${side} ${phase}`).toBe("ok");
            if (phase === "cross") {
              await operator.stopAndWait({ timeoutMs: 2_000 });
              operator = await connect();
              reloaded = await markers(key);
            }
          }
          const actions = provider.actions.slice(start);
          observed[side] = {
            reloadedMarkers: reloaded,
            actions: actions.map((a) => a.action),
            next: actions
              .filter((a) => a.phase === "next")
              .map((a) => ({ checkpoint: a.checkpoint, file: a.file })),
          };
        }

        expect.soft(observed.local, "local commits one checkpoint").toEqual({
          reloadedMarkers: 1,
          actions: ["seed-ok", "read", "read", "summary", "cross-ok", "next-ok"],
          next: [{ checkpoint: true, file: false }],
        });
        expect.soft(observed.paired, "paired matches local").toEqual(observed.local);
        expect(provider.errors).toEqual([]);
      },
      async () => {
        await node?.stop();
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(owner),
      () => closeNativeProvider(provider.server),
    );
  },
  480_000,
);
