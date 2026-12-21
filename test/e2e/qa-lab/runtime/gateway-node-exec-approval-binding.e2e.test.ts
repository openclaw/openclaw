import { chmod, copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../../src/config/runtime-snapshot.js";
import { prepareNodeHostRuntime } from "../../../../src/node-host/runtime.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";
import {
  connectWireClient,
  createPairedNodeWorkerHost,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
  wireMessageText,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const text = (content: unknown) =>
  typeof content === "string" ? content : wireMessageText({ content });

type Message = { role?: string; content?: unknown };
type ReviewInput = { command?: string; argv?: string[]; resolvedPath?: string };
type PendingApproval = {
  id: string;
  request?: {
    command?: string;
    commandPreview?: string | null;
    nodeId?: string;
    systemRunPlan?: { argv?: string[] };
  };
};
type CaseId = "bare" | "absolute" | "mutable" | "strict" | "relaxed";

function providerFixture(mutable: string) {
  const errors: unknown[] = [];
  const toolCommands: Array<{ id: string; command: string }> = [];
  const toolOutputs: Array<{ id: string; text: string }> = [];
  const reviews: ReviewInput[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      const body = (raw.trim() ? JSON.parse(raw) : {}) as {
        messages?: Message[];
        input?: Message[] | string;
        tools?: unknown[];
      };
      const messages = body.messages ?? (Array.isArray(body.input) ? body.input : []);
      if (request.url === "/v1/chat/completions") {
        const reviewPrompt = text(messages.at(-1)?.content);
        const reviewJson =
          /^UNTRUSTED_EXEC_REQUEST_JSON_BEGIN_[^\n]+\n([\s\S]+?)\nUNTRUSTED_EXEC_REQUEST_JSON_END_/mu.exec(
            reviewPrompt,
          )?.[1];
        if (reviewJson) {
          try {
            reviews.push(JSON.parse(reviewJson) as ReviewInput);
          } catch (error) {
            throw new Error(reviewPrompt, { cause: error });
          }
          return writeNativeCompletion(
            response,
            `review-${reviews.length}`,
            modelId!,
            JSON.stringify(
              reviewJson.includes("BARE-AUTO-PROOF") || reviewJson.includes("UNBOUND")
                ? { decision: "allow", risk: "low", rationale: "read-only QA proof" }
                : { decision: "ask", risk: "high", rationale: "needs human approval" },
            ),
          );
        }
        const userIndex = messages.findLastIndex(
          (message) =>
            message.role === "user" && text(message.content).includes("NODE-BINDING id="),
        );
        const id = /NODE-BINDING id=([a-z]+)/.exec(text(messages[userIndex]?.content))?.[1] as
          | CaseId
          | undefined;
        if (!id || !body.tools?.length) {
          response.writeHead(400).end("unexpected chat request");
          return;
        }
        const outputs = messages
          .slice(userIndex + 1)
          .filter((message) => message.role === "tool")
          .map((message) => text(message.content));
        if (outputs.length === 0) {
          const command = await (async () => {
            if (id === "bare") {
              return "printf BARE-AUTO-PROOF";
            }
            if (id === "absolute") {
              return `${await realpath("/usr/bin/printf")} HUMAN-ABSOLUTE-PROOF`;
            }
            if (id === "mutable") {
              return `${mutable} MUTABLE`;
            }
            return "/usr/bin/printf %s UNBOUND";
          })();
          toolCommands.push({ id, command });
          return writeNativeCompletion(
            response,
            `binding-${id}-${toolCommands.length}`,
            modelId!,
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call-${id}`,
                  type: "function",
                  function: {
                    name: "exec",
                    arguments: JSON.stringify({ command }),
                  },
                },
              ],
            },
            "tool_calls",
          );
        }
        toolOutputs.push({ id, text: outputs.join("\n") });
        return writeNativeCompletion(
          response,
          `binding-${id}-${toolCommands.length}-done`,
          modelId!,
          "DONE",
        );
      }
      if (request.url === "/v1/responses") {
        const prompt = typeof body.input === "string" ? body.input : text(messages.at(-1)?.content);
        const json =
          /^UNTRUSTED_EXEC_REQUEST_JSON_BEGIN_[^\n]+\n([\s\S]+?)\nUNTRUSTED_EXEC_REQUEST_JSON_END_/mu.exec(
            prompt,
          )?.[1];
        if (json) {
          reviews.push(JSON.parse(json) as ReviewInput);
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: `review-${Date.now()}`,
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify(
                      json?.includes("BARE-AUTO-PROOF") || json?.includes("UNBOUND")
                        ? { decision: "allow", risk: "low", rationale: "read-only QA proof" }
                        : { decision: "ask", risk: "high", rationale: "needs human approval" },
                    ),
                  },
                ],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
        );
        return;
      }
      response.writeHead(404).end();
    },
    (error, response) => {
      errors.push({
        message: String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      response.destroy();
    },
  );
  return { server, errors, toolCommands, toolOutputs, reviews };
}

it.skipIf(process.platform !== "linux")(
  "binds real Linux node executables through auto and human approval",
  async (context) => {
    const originalEnv = { ...process.env };
    process.env.BASH_ENV = "/tmp/openclaw-node-binding-startup.sh";
    process.env.ENV = "";
    process.env.NO_PROXY = "127.0.0.1,localhost";
    process.env.no_proxy = "127.0.0.1,localhost";
    process.env.HTTP_PROXY = "";
    process.env.HTTPS_PROXY = "";
    process.env.http_proxy = "";
    process.env.https_proxy = "";
    const root = await import("node:fs/promises").then(async (fs) => {
      const dir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "node-binding-"));
      return dir;
    });
    const mutable = path.join(root, "mutable-proof");
    await copyFile("/usr/bin/printf", mutable);
    await chmod(mutable, 0o755);
    const provider = providerFixture(mutable);
    const owner = createQaGatewayChild();
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    setRuntimeConfigSnapshot({});
    await runQaGatewayTestFixture(
      context,
      async () => {
        const baseUrl = await listenNativeProvider(provider.server);
        const providerConfig = {
          apiKey: "synthetic-node-binding-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!)],
        };
        const gateway = await startPairedNodeWorkerGateway({
          owner,
          workspaceDir: root,
          providerBaseUrl: baseUrl.replace(/\/v1$/u, ""),
          command: {
            executablePath: process.execPath,
            argsPrefix: [path.resolve("dist/index.js")],
            tempParentDir: root,
          },
          mutateConfig: (config) => ({
            ...config,
            tools: {
              ...config.tools,
              exec: {
                ...config.tools?.exec,
                host: "node" as const,
                mode: "auto" as const,
                autoReviewBinding: "relaxed" as const,
              },
            },
            gateway: {
              ...config.gateway,
              nodes: {
                ...config.gateway?.nodes,
                commands: { allow: ["system.run", "system.run.prepare"] },
              },
            },
            models: {
              ...config.models,
              providers: { ...config.models?.providers, [providerId!]: providerConfig },
            },
          }),
        });
        operator = await connectWireClient({
          gateway,
          role: "operator",
          identity: null,
          includeApprovals: true,
        });
        const nodeRoot = path.join(root, "node");
        const nodeState = path.join(nodeRoot, "state");
        await mkdir(nodeState, { recursive: true });
        const pluginRuntime = await prepareNodeHostRuntime({
          config: {},
          env: { ...process.env, OPENCLAW_STATE_DIR: nodeState },
          commands: ["system.run", "system.run.prepare"],
        });
        node = await createPairedNodeWorkerHost({
          pluginRuntime,
          gateway,
          operator,
          root: nodeRoot,
          capacity: 1,
        });
        const key = "agent:qa:node-exec-approval-binding";
        await operator.request("sessions.create", { key, agentId: "qa" });
        const run = async (id: CaseId, approve?: () => Promise<void>) => {
          const started = await operator!.request<{ runId: string }>("chat.send", {
            sessionKey: key,
            message: `NODE-BINDING id=${id}`,
            deliver: false,
            idempotencyKey: id,
          });
          const completion = operator!.request<{ status?: string }>(
            "agent.wait",
            { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
            { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
          );
          let pending: PendingApproval | undefined;
          const deadline = Date.now() + 120_000;
          while (!pending && Date.now() < deadline) {
            [pending] = await operator!.request<PendingApproval[]>("exec.approval.list", {});
            if (!pending) {
              const settled = await Promise.race([completion, delay(100, undefined)]);
              if (settled && settled.status !== "pending") {
                return settled;
              }
            }
          }
          if (!pending) {
            const history = await operator!.request<{ messages: Message[] }>("chat.history", {
              sessionKey: key,
            });
            throw new Error(
              `${id}: no pending approval; history=${JSON.stringify(history.messages)}; provider=${JSON.stringify(provider.toolCommands)}; frames=${JSON.stringify(node!.frames.filter((frame) => frame.command === "system.run.prepare" || frame.command === "system.run"))}; logs=${gateway.logs().slice(-10000)}`,
            );
          }
          if (id === "absolute") {
            expect(pending.request).toMatchObject({
              command: expect.stringMatching(/\/usr\/bin\/printf.*HUMAN-ABSOLUTE-PROOF/u),
              nodeId: node!.identity.deviceId,
              systemRunPlan: {
                argv: ["/bin/sh", "-c", expect.stringContaining("HUMAN-ABSOLUTE-PROOF")],
              },
            });
          }
          if (approve) {
            await approve();
          }
          await operator!.request("exec.approval.resolve", {
            id: pending.id,
            decision: "allow-once",
          });
          let result = await completion;
          while (result.status === "pending") {
            result = await operator!.request<{ status?: string }>(
              "agent.wait",
              { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
          }
          return result;
        };
        const outputs = () =>
          Object.fromEntries(provider.toolOutputs.map((entry) => [entry.id, entry.text]));
        const initialConfig = await operator.request<{ hash: string }>("config.get", {});
        await operator.request("config.patch", {
          baseHash: initialConfig.hash,
          raw: JSON.stringify({ tools: { exec: { autoReviewBinding: "relaxed" } } }),
        });
        await expect(run("bare")).resolves.toMatchObject({ status: "ok" });
        expect(outputs().bare, JSON.stringify(outputs()) + gateway.logs()).toContain(
          "BARE-AUTO-PROOF",
        );
        expect(
          provider.reviews[0],
          JSON.stringify({
            reviews: provider.reviews,
            errors: provider.errors,
            frames: node.frames,
            outputs: outputs(),
          }),
        ).toMatchObject({
          command: '/bin/sh -c "printf BARE-AUTO-PROOF"',
          argv: [await realpath("/usr/bin/printf"), "BARE-AUTO-PROOF"],
          resolvedPath: await realpath("/usr/bin/printf"),
        });
        await expect(run("absolute")).resolves.toMatchObject({ status: "ok" });
        expect(outputs().absolute, JSON.stringify(outputs())).toContain("HUMAN-ABSOLUTE-PROOF");
        await expect(
          run("mutable", async () => {
            await writeFile(mutable, '#!/bin/sh\nprintf REPLACED > "$0-ran"\n');
          }),
        ).resolves.toMatchObject({ status: "ok" });
        expect(outputs().mutable, JSON.stringify(outputs())).toContain(
          "approval script operand changed before execution",
        );
        await expect(readFile(`${mutable}-ran`, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        let config = await operator.request<{ hash: string }>("config.get", {});
        await operator.request("config.patch", {
          baseHash: config.hash,
          raw: JSON.stringify({ tools: { exec: { autoReviewBinding: "strict" } } }),
        });
        await expect(run("strict")).resolves.toMatchObject({ status: "ok" });
        expect(outputs().strict, JSON.stringify(outputs())).toContain(
          "approval cannot safely bind shell startup environment",
        );
        config = await operator.request<{ hash: string }>("config.get", {});
        await operator.request("config.patch", {
          baseHash: config.hash,
          raw: JSON.stringify({ tools: { exec: { autoReviewBinding: "relaxed" } } }),
        });
        await expect(run("relaxed")).resolves.toMatchObject({ status: "ok" });
        expect(outputs().relaxed, JSON.stringify(outputs())).toContain("UNBOUND");
        expect(provider.errors).toEqual([]);
        expect(node.invokeErrors).toEqual([]);
      },
      async () => {
        await node?.stop();
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(owner),
      () => closeNativeProvider(provider.server),
      async () => {
        clearRuntimeConfigSnapshot();
        for (const key of Object.keys(process.env)) {
          if (!(key in originalEnv)) {
            delete process.env[key];
          }
        }
        Object.assign(process.env, originalEnv);
      },
    );
  },
  PROOF_TIMEOUT_MS * 3,
);
