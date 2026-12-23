import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../../../../src/infra/device-identity.js";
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
  closeWireServer,
  connectWireClient,
  createPairedNodeWorkerHost,
  createPublishedWireWorkspace,
  startPairedNodeWorkerGateway,
  wireMessageText,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const FILE_BYTES = "BG-FILE\n";
const CASES = [
  "answer",
  "empty",
  "emptyfinal",
  "silent",
  "silentfinal",
  "media",
  "mediafinal",
  "partial",
  "cutoff",
  "cuttool",
  "denied",
] as const;
type Case = (typeof CASES)[number];
type ChatMessage = { role?: string; content?: unknown };
type CompletionRequest = {
  messages?: Array<{ role: string; content?: unknown }>;
  tools?: unknown[];
};

const text = (content: unknown) =>
  typeof content === "string" ? content : wireMessageText({ content });
function managedAttachments(value: unknown, out: Record<string, unknown>[] = []) {
  if (Array.isArray(value)) {
    value.forEach((entry) => managedAttachments(entry, out));
  } else if (isRecord(value)) {
    if (typeof value.artifactId === "string" && typeof value.url === "string") {
      out.push(value);
    }
    Object.values(value).forEach((entry) => managedAttachments(entry, out));
  }
  return out;
}

// One scripted provider serves both runtimes, so each receives identical model output.
function scriptedProvider() {
  const requests: Array<{ id: string; tools: number }> = [];
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      const body = JSON.parse(raw) as CompletionRequest;
      const messages = body.messages ?? [];
      const userIndex = messages.findLastIndex(
        (m) => m.role === "user" && /BG-PROOF case=/u.test(text(m.content)),
      );
      const match = /BG-PROOF case=([a-z]+) id=([a-z]+-[a-z]+)\./u.exec(
        text(messages[userIndex]?.content),
      );
      if (request.url !== "/v1/chat/completions" || !match) {
        response.writeHead(400).end("unexpected request");
        return;
      }
      const [, kase, id] = match as unknown as [string, Case, string];
      const tools = body.tools?.length ?? 0;
      const toolResults = messages.slice(userIndex + 1).filter((m) => m.role === "tool").length;
      requests.push({ id, tools });
      const reply = (content: string, finish?: "length") =>
        writeNativeCompletion(response, `bg-${requests.length}`, modelId!, content, finish);
      const call = (args: Record<string, unknown>) =>
        writeNativeCompletion(
          response,
          `bg-${requests.length}`,
          modelId!,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call-${id}-${requests.length}`,
                type: "function",
                function: { name: "exec", arguments: JSON.stringify(args) },
              },
            ],
          },
          "tool_calls",
        );
      const background = () =>
        call({
          command: `printf '${FILE_BYTES.trimEnd()}\\n' > reply.txt; sleep 300 # ${id}`,
          background: true,
        });
      if (kase === "denied") {
        // A call rejected before execution, then an empty stop and a tool-free summary.
        return toolResults === 0 ? call({}) : reply(tools === 0 ? `SUMMARY-${id}` : "");
      }
      if (toolResults === 0) {
        return background();
      }
      if (kase === "cuttool" && toolResults === 1) {
        return call({ command: `exit 3 # ${id}` });
      }
      switch (kase) {
        case "answer":
          return reply(`ANSWER-${id}`);
        case "silent":
          return reply("NO_REPLY");
        case "media":
          return reply("MEDIA:./reply.txt");
        case "partial":
          return reply(`PARTIAL-${id}`, "length");
        case "empty":
          return reply(tools === 0 ? `SUMMARY-${id}` : "");
        case "emptyfinal":
          return reply("");
        case "silentfinal":
          return reply(tools === 0 ? "NO_REPLY" : "");
        case "mediafinal":
          return reply(tools === 0 ? "MEDIA:./reply.txt" : "");
        case "cutoff":
        case "cuttool":
          return tools === 0 ? reply(`SUMMARY-${id}`) : reply("", "length");
      }
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, requests, errors };
}

it.skipIf(process.platform === "win32")(
  "delivers the same terminal answer locally and on a paired native worker during background work",
  async (context) => {
    const owner = createQaGatewayChild();
    const provider = scriptedProvider();
    let published: Awaited<ReturnType<typeof createPublishedWireWorkspace>> | undefined;
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("bg-answer-parity-");
        const baseUrl = await listenNativeProvider(provider.server);
        published = await createPublishedWireWorkspace(root);
        const providerConfig = {
          apiKey: "synthetic-bg-proof-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!)],
        };
        const nodeConfig: OpenClawConfig = {
          models: { providers: { [providerId!]: providerConfig } },
        };
        const identity = loadOrCreateDeviceIdentity({
          env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "node-state") },
        });
        const gateway = await startPairedNodeWorkerGateway({
          owner,
          providerBaseUrl: baseUrl.replace(/\/v1$/u, ""),
          nativeWorkerDeviceId: identity.deviceId,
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
        operator = await connectWireClient({ gateway, role: "operator", identity: null });
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          // Each paired session retains its worker for its background command.
          capacity: CASES.length,
          nodeConfig,
        });

        const keyFor = (where: string, kase: Case) => `agent:qa:bg-${where}-${kase}`;
        const history = async (key: string) =>
          (
            await operator!.request<{ messages: ChatMessage[] }>("chat.history", {
              sessionKey: key,
            })
          ).messages;
        // Visible rows with the per-run marker removed, so both runtimes compare directly.
        const visible = async (key: string, id: string) =>
          (await history(key))
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => `${m.role}: ${text(m.content).replaceAll(id, "<id>")}`);
        const fileBytes = async (key: string) =>
          await Promise.all(
            managedAttachments((await history(key)).filter((m) => m.role === "assistant")).map(
              async (attachment) => {
                const ticket = await operator!.request<{ url?: string }>("artifacts.download", {
                  sessionKey: key,
                  artifactId: attachment.artifactId,
                });
                const response = await fetch(new URL(ticket.url!, gateway.baseUrl));
                return Buffer.from(await response.arrayBuffer()).toString("utf8");
              },
            ),
          );
        const run = async (where: "local" | "remote", kase: Case) => {
          const key = keyFor(where, kase);
          const id = `${where}-${kase}`;
          await operator!.request("sessions.create", {
            key,
            agentId: "qa",
            worktree: true,
            worktreeName: id,
            worktreeBaseRef: "main",
            cwd: published!.source,
          });
          if (where === "remote") {
            const dispatched = await operator!.request<{ placement: { state: string } }>(
              "sessions.dispatch",
              { key, profileId: "native" },
              { timeoutMs: PROOF_TIMEOUT_MS },
            );
            expect(dispatched.placement.state).toBe("active");
          }
          await operator!.request("chat.send", {
            sessionKey: key,
            message: `BG-PROOF case=${kase} id=${id}.`,
            deliver: false,
            idempotencyKey: id,
          });
          await operator!.request(
            "agent.wait",
            { runId: id, timeoutMs: PROOF_TIMEOUT_MS },
            { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
          );
          return {
            rows: await visible(key, id),
            requests: provider.requests.filter((r) => r.id === id).map((r) => r.tools > 0),
            files: kase.startsWith("media") ? await fileBytes(key) : [],
          };
        };

        const results = new Map<string, Awaited<ReturnType<typeof run>>>();
        const started = Date.now();
        const progress = (stage: string) =>
          process.stderr.write(`[bg-answer-parity] ${stage} at ${Date.now() - started}ms\n`);
        for (const kase of CASES) {
          for (const where of ["local", "remote"] as const) {
            results.set(`${where}-${kase}`, await run(where, kase));
            progress(`${where} ${kase} settled`);
          }
          const local = results.get(`local-${kase}`)!;
          const remote = results.get(`remote-${kase}`)!;
          const delivered = ({ rows, files }: typeof local) => ({ rows, files });
          expect
            .soft(delivered(remote), `${kase}: paired worker delivers what the Gateway host does`)
            .toEqual(delivered(local));
          expect.soft(remote.requests, `${kase}: same model requests`).toEqual(local.requests);
          expect
            .soft(
              local.rows.filter((row) => row.startsWith("user:")),
              kase,
            )
            .toHaveLength(1);
          if (kase.startsWith("media")) {
            expect.soft(remote.files, `${kase}: delivered file`).toEqual([FILE_BYTES]);
          }
        }
        expect.soft(results.get("local-answer")?.rows.at(-1)).toBe("assistant: ANSWER-<id>");
        expect.soft(results.get("local-empty")?.requests).toEqual([true, true, false]);

        // Reconnecting the node replays nothing and leaves every paired history unchanged.
        const requestCount = provider.requests.length;
        await node.disconnect();
        await node.connect();
        progress("node reconnected");
        for (const kase of CASES) {
          expect
            .soft(await visible(keyFor("remote", kase), `remote-${kase}`), `${kase} after reload`)
            .toEqual(results.get(`remote-${kase}`)?.rows);
        }
        expect(provider.requests).toHaveLength(requestCount);
        expect(provider.errors).toEqual([]);
      },
      async () => {
        process.stderr.write("[bg-answer-parity] stopping node\n");
        await node?.stop();
        process.stderr.write("[bg-answer-parity] node stopped\n");
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(owner),
      () => closeNativeProvider(provider.server),
      () => (published ? closeWireServer(published.server) : undefined),
    );
  },
  PROOF_TIMEOUT_MS * 4,
);
