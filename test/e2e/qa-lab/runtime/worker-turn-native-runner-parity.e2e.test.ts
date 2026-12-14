import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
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
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
const CASES = ["tool", "image"] as const;
type Case = (typeof CASES)[number];
type Side = "local" | "paired";
type ProviderMessage = { role: string; content?: unknown };
type ChatMessage = { role?: string; content?: unknown };

const text = (content: unknown) =>
  typeof content === "string" ? content : wireMessageText({ content });
const hasImage = (content: unknown) =>
  Array.isArray(content) &&
  content.some(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      (part as { type?: unknown }).type === "image_url",
  );

// One scripted provider serves both hosts, so each sees identical model output.
function scriptedProvider() {
  const requests: Array<{ id: string; step: string }> = [];
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      const body = JSON.parse(raw) as { messages?: ProviderMessage[]; tools?: unknown[] };
      const messages = body.messages ?? [];
      const userIndex = messages.findLastIndex(
        (m) => m.role === "user" && /RUNNER-PARITY case=/u.test(text(m.content)),
      );
      const match = /RUNNER-PARITY case=([a-z]+) id=([a-z]+-[a-z]+)\./u.exec(
        text(messages[userIndex]?.content),
      );
      if (request.url !== "/v1/chat/completions" || !match || !body.tools?.length) {
        response.writeHead(400).end("unexpected request");
        return;
      }
      const [, kase, id] = match as unknown as [string, Case, string];
      const toolResults = messages
        .slice(userIndex + 1)
        .filter((m) => m.role === "tool")
        .map((m) => text(m.content).trim());
      const reply = (content: string) =>
        writeNativeCompletion(response, `rp-${requests.length}`, modelId!, content);
      if (kase === "image") {
        const seen = hasImage(messages[userIndex]?.content);
        requests.push({ id, step: `image:${seen}` });
        return reply(`IMAGE-SEEN=${seen}`);
      }
      if (toolResults.length === 0) {
        requests.push({ id, step: "exec" });
        return writeNativeCompletion(
          response,
          `rp-${requests.length}`,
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
                  arguments: JSON.stringify({
                    command: "printf 'RUNNER-TOOL-OUT\\n' | tee out.txt",
                  }),
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      requests.push({ id, step: `final:${toolResults.join("|")}` });
      return reply(`FINAL ${toolResults.join("|")}`);
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, requests, errors };
}

it.skipIf(process.platform === "win32")(
  "runs a paired device session through the Gateway runner with the same results as local",
  async (context) => {
    const owner = createQaGatewayChild();
    const provider = scriptedProvider();
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("runner-parity-");
        const baseUrl = await listenNativeProvider(provider.server);
        const workspaceDir = path.join(root, "local");
        const folder = path.join(root, "paired");
        await mkdir(workspaceDir, { recursive: true });
        await mkdir(folder, { recursive: true });
        const providerConfig = {
          apiKey: "synthetic-runner-parity-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!, { input: ["text", "image"] })],
        };
        const gateway = await startPairedNodeWorkerGateway({
          owner,
          workspaceDir,
          providerBaseUrl: baseUrl.replace(/\/v1$/u, ""),
          fullAccess: true,
          command: {
            executablePath: process.execPath,
            argsPrefix: [path.resolve("dist/index.js")],
            tempParentDir: root,
          },
          mutateConfig: (config) => ({
            ...config,
            models: {
              ...config.models,
              providers: { ...config.models?.providers, [providerId!]: providerConfig },
            },
          }),
        });
        const connect = () => connectWireClient({ gateway, role: "operator", identity: null });
        operator = await connect();
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          deviceFolders: [folder],
        });

        const keyFor = (side: Side) => `agent:qa:dashboard:runner-${side}`;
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
          for (const kase of CASES) {
            const id = `${side}-${kase}`;
            const started = await operator.request<{ runId: string }>("chat.send", {
              sessionKey: key,
              message: `RUNNER-PARITY case=${kase} id=${id}.`,
              deliver: false,
              idempotencyKey: id,
              ...(kase === "image"
                ? {
                    attachments: [
                      {
                        type: "image",
                        mimeType: "image/png",
                        fileName: "dot.png",
                        content: TINY_PNG_BASE64,
                      },
                    ],
                  }
                : {}),
            });
            const result = await operator.request<{ status?: string }>(
              "agent.wait",
              { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
            expect.soft(result.status, id).toBe("ok");
          }
        }

        const before = { local: await visible("local"), paired: await visible("paired") };
        expect.soft(before.local.at(-3)).toBe("assistant: FINAL RUNNER-TOOL-OUT");
        expect.soft(before.local.at(-1)).toBe("assistant: IMAGE-SEEN=true");
        expect.soft(before.paired, "paired history matches local").toEqual(before.local);
        expect
          .soft(steps("paired"), "paired provider sequence matches local")
          .toEqual(steps("local"));
        expect(steps("local")).toEqual(["exec", "final:RUNNER-TOOL-OUT", "image:true"]);

        // A fresh operator and a reconnected node replay nothing and keep both histories.
        const requestCount = provider.requests.length;
        await operator.stopAndWait({ timeoutMs: 2_000 });
        operator = await connect();
        await node.disconnect();
        await node.connect();
        expect.soft(await visible("paired"), "paired after reload").toEqual(before.paired);
        expect.soft(await visible("local"), "local after reload").toEqual(before.local);
        expect(provider.requests).toHaveLength(requestCount);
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
