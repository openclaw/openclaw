import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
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
  wireMessageText,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const DECISIONS = ["allow-once", "deny"] as const;
type Side = "local" | "paired";
type ProviderMessage = { role: string; content?: unknown };
type ChatMessage = { role?: string; content?: unknown };
type PendingApproval = {
  id: string;
  request?: { command?: string; host?: string; nodeId?: string | null; cwd?: string | null };
};

const text = (content: unknown) =>
  typeof content === "string" ? content : wireMessageText({ content });

// The model sees the same classification of the tool result on both hosts.
function classify(result: string) {
  const version = /\bv\d+\.\d+\.\d+\b/u.exec(result)?.[0];
  if (version) {
    return `VERSION=${version}`;
  }
  return /denied/iu.test(result) ? "DENIED" : `OTHER:${result.slice(0, 80)}`;
}

function scriptedProvider() {
  const requests: Array<{ id: string; step: string }> = [];
  const results = new Map<string, string>();
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      const body = JSON.parse(raw) as { messages?: ProviderMessage[]; tools?: unknown[] };
      const messages = body.messages ?? [];
      const userIndex = messages.findLastIndex(
        (m) => m.role === "user" && /ASK-PARITY id=/u.test(text(m.content)),
      );
      const id = /ASK-PARITY id=([a-z]+-[a-z-]+)\./u.exec(text(messages[userIndex]?.content))?.[1];
      if (request.url !== "/v1/chat/completions" || !id || !body.tools?.length) {
        response.writeHead(400).end("unexpected request");
        return;
      }
      const toolResults = messages
        .slice(userIndex + 1)
        .filter((m) => m.role === "tool")
        .map((m) => text(m.content).trim());
      if (toolResults.length === 0) {
        requests.push({ id, step: "exec" });
        return writeNativeCompletion(
          response,
          `ap-${requests.length}`,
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
                  arguments: JSON.stringify({ command: "node --version" }),
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      results.set(id, toolResults.join("\n"));
      const outcome = classify(toolResults.join("\n"));
      requests.push({ id, step: `final:${outcome}` });
      return writeNativeCompletion(response, `ap-${requests.length}`, modelId!, `FINAL ${outcome}`);
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, requests, results, errors };
}

it.skipIf(process.platform === "win32")(
  "prompts for an Ask-mode device command like a local chat, then runs or refuses it",
  async (context) => {
    const owner = createQaGatewayChild();
    const provider = scriptedProvider();
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("ask-parity-");
        const baseUrl = await listenNativeProvider(provider.server);
        const workspaceDir = path.join(root, "local");
        const folder = path.join(root, "paired");
        await mkdir(workspaceDir, { recursive: true });
        await mkdir(folder, { recursive: true });
        const providerConfig = {
          apiKey: "synthetic-ask-parity-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!)],
        };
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
            tools: { ...config.tools, exec: { ...config.tools?.exec, mode: "ask" as const } },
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
        // The operator is the approval route, as the Control UI is for a real chat.
        operator = await connectWireClient({
          gateway,
          role: "operator",
          identity: null,
          includeApprovals: true,
        });
        // Like a real paired device, the node host also answers command review.
        const pluginRuntime = await prepareNodeHostRuntime({
          config: {},
          env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "node-state") },
          commands: ["system.run", "system.run.prepare"],
        });
        node = await createPairedNodeWorkerHost({
          pluginRuntime,
          gateway,
          operator,
          root,
          capacity: 1,
          deviceFolders: [folder],
        });

        const keyFor = (side: Side) => `agent:qa:dashboard:ask-${side}`;
        const visible = async (side: Side) =>
          (
            await operator!.request<{ messages: ChatMessage[] }>("chat.history", {
              sessionKey: keyFor(side),
            })
          ).messages
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => `${m.role}: ${text(m.content).replaceAll(side, "<side>")}`);
        const steps = (side: Side) =>
          provider.requests.filter((r) => r.id.startsWith(`${side}-`)).map((r) => r.step);
        const approvals: Record<string, PendingApproval["request"]> = {};

        for (const side of ["local", "paired"] as const) {
          const key = keyFor(side);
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
          for (const decision of DECISIONS) {
            const id = `${side}-${decision}`;
            const started = await operator.request<{ runId: string }>("chat.send", {
              sessionKey: key,
              message: `ASK-PARITY id=${id}.`,
              deliver: false,
              idempotencyKey: id,
            });
            const run = operator.request<{ status?: string; error?: string }>(
              "agent.wait",
              { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
            let pending: PendingApproval | undefined;
            const deadline = Date.now() + PROOF_TIMEOUT_MS;
            while (!pending && Date.now() < deadline) {
              [pending] = await operator.request<PendingApproval[]>("exec.approval.list", {});
              if (!pending) {
                const settled = await Promise.race([run, delay(100, undefined)]);
                if (settled && settled.status !== "pending") {
                  throw new Error(
                    `${id}: run settled without an approval prompt: ${JSON.stringify(provider.results.get(id) ?? settled)} ${JSON.stringify(steps(side))}`,
                  );
                }
              }
            }
            expect(pending, `${id} approval prompt`).toBeDefined();
            approvals[id] = pending!.request;
            await operator.request("exec.approval.resolve", { id: pending!.id, decision });
            let result = await run;
            while (result.status === "pending") {
              result = await operator.request<{ status?: string }>(
                "agent.wait",
                { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
                { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
              );
            }
            expect.soft(result.status, id).toBe("ok");
          }
        }

        // Each prompt names the command and where it runs.
        for (const decision of DECISIONS) {
          expect.soft(approvals[`local-${decision}`]).toMatchObject({
            command: "node --version",
            host: "gateway",
          });
          // Like any host=node prompt: the device's shell transport, previewed
          // as the command the model asked for.
          const paired = approvals[`paired-${decision}`] as
            | {
                command?: string;
                commandPreview?: string | null;
                systemRunPlan?: { commandPreview?: string | null };
              }
            | undefined;
          expect.soft(paired).toMatchObject({
            command: expect.stringContaining("node --version"),
            host: "node",
            nodeId: node.identity.deviceId,
          });
          expect
            .soft(paired?.commandPreview ?? paired?.systemRunPlan?.commandPreview)
            .toBe("node --version");
        }
        const history = { local: await visible("local"), paired: await visible("paired") };
        expect.soft(history.paired, "paired history matches local").toEqual(history.local);
        expect
          .soft(steps("paired"), "paired provider sequence matches local")
          .toEqual(steps("local"));
        expect(steps("local")).toEqual([
          "exec",
          expect.stringMatching(/^final:VERSION=v\d+\.\d+\.\d+$/u),
          "exec",
          "final:DENIED",
        ]);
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
  PROOF_TIMEOUT_MS * 3,
);
