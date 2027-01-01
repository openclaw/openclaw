import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { writeJsonFile } from "../../../helpers/temp-repo.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import {
  createChildEnv,
  readNode,
  startNodeProcess,
  stopChild,
  WAIT_OPTIONS,
  waitForNode,
  type CapturedChild,
} from "./gateway-node-mcp.test-support.js";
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
// startNodeProcess names every node host it starts this way.
const DEVICE_B_NAME = "QA MCP parity node";
type Side = "local" | "paired";
type ProviderMessage = { role: string; content?: unknown };
type ProviderTool = { function?: { name?: string } };

const text = (content: unknown) =>
  typeof content === "string" ? content : wireMessageText({ content });

// One scripted provider: exec on device B, then a GitHub readiness read, then the answer.
function scriptedProvider(otherNodeId: () => string) {
  const toolResults = new Map<Side, string[]>();
  const toolNames = new Map<Side, string[]>();
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      const body = JSON.parse(raw) as { messages?: ProviderMessage[]; tools?: ProviderTool[] };
      const messages = body.messages ?? [];
      const userIndex = messages.findLastIndex(
        (m) => m.role === "user" && /CROSS-DEVICE side=/u.test(text(m.content)),
      );
      const side = /CROSS-DEVICE side=(local|paired)\./u.exec(
        text(messages[userIndex]?.content),
      )?.[1] as Side | undefined;
      if (request.url !== "/v1/chat/completions" || !side) {
        response.writeHead(400).end("unexpected request");
        return;
      }
      toolNames.set(side, [
        ...new Set([
          ...(toolNames.get(side) ?? []),
          ...(body.tools ?? []).flatMap((tool) => tool.function?.name ?? []),
        ]),
      ]);
      const results = messages
        .slice(userIndex + 1)
        .filter((m) => m.role === "tool")
        .map((m) => text(m.content).trim());
      if (results.length >= (toolResults.get(side)?.length ?? 0)) {
        toolResults.set(side, results);
      }
      const call = (name: string, args: Record<string, unknown>) =>
        writeNativeCompletion(
          response,
          `xd-${side}-${results.length}`,
          modelId!,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call-${side}-${results.length}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          "tool_calls",
        );
      if (results.length === 0) {
        return call("exec", {
          host: "node",
          node: otherNodeId(),
          command: "printf 'CROSS-DEVICE-ON-B\\n'",
        });
      }
      if (results.length === 1) {
        return call("dispatch_action", { id: "github_publish", args: { action: "readiness" } });
      }
      return writeNativeCompletion(response, `xd-${side}-final`, modelId!, "CROSS-DEVICE DONE");
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, toolResults, toolNames, errors };
}

it.skipIf(process.platform === "win32")(
  "runs exec on another device and GitHub tools from a device-placed chat like a local chat",
  async (context) => {
    const owner = createQaGatewayChild();
    let otherNodeId = "";
    const provider = scriptedProvider(() => otherNodeId);
    const children: CapturedChild[] = [];
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("cross-device-");
        const baseUrl = await listenNativeProvider(provider.server);
        const workspaceDir = path.join(root, "local");
        const folder = path.join(root, "paired");
        await mkdir(workspaceDir, { recursive: true });
        await mkdir(folder, { recursive: true });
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
              providers: {
                ...config.models?.providers,
                [providerId!]: {
                  apiKey: "synthetic-cross-device-key",
                  api: "openai-completions" as const,
                  baseUrl,
                  models: [nativeModel(modelId!)],
                },
              },
            },
            gateway: {
              ...config.gateway,
              nodes: {
                ...config.gateway?.nodes,
                commands: { allow: ["system.run", "system.run.prepare"] },
              },
            },
          }),
        });
        operator = await connectWireClient({ gateway, role: "operator", identity: null });
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          deviceFolders: [folder],
        });

        // Device B is a real node host that only offers command execution.
        const nodeRoot = path.join(root, "device-b");
        const home = path.join(nodeRoot, "home");
        const state = path.join(nodeRoot, "state");
        const tmp = path.join(nodeRoot, "tmp");
        const nodeConfig = path.join(nodeRoot, "openclaw.json");
        await Promise.all([home, state, tmp].map((dir) => mkdir(dir, { recursive: true })));
        writeJsonFile(nodeConfig, {
          gateway: { mode: "local" },
          plugins: { enabled: false },
          nodeHost: { browserProxy: { enabled: false }, skills: { enabled: false } },
        });
        const env = createChildEnv({
          home,
          tempDir: tmp,
          extra: {
            OPENCLAW_HOME: home,
            OPENCLAW_STATE_DIR: state,
            OPENCLAW_CONFIG_PATH: nodeConfig,
            OPENCLAW_GATEWAY_TOKEN: gateway.token,
            OPENCLAW_SKIP_CHANNELS: "1",
            OPENCLAW_SKIP_PROVIDERS: "1",
          },
        });
        const port = Number(new URL(gateway.baseUrl).port);
        children.push(await startNodeProcess(port, env, context.signal));
        // The Gateway admits local device pairing itself; the node still needs node approval.
        await expect
          .poll(async () => {
            const listed = (await gateway.call("node.list", {})) as {
              nodes?: Array<{ nodeId: string; displayName?: string }>;
            };
            otherNodeId =
              listed.nodes?.find(
                (entry) =>
                  entry.nodeId !== node!.identity.deviceId && entry.displayName === DEVICE_B_NAME,
              )?.nodeId ?? "";
            return otherNodeId;
          }, WAIT_OPTIONS)
          .not.toBe("");
        // A reconnecting node can replace its pending request between list and approve; retry
        // until the node itself reports approved.
        await vi.waitFor(async () => {
          if ((await readNode(gateway, otherNodeId))?.approvalState === "approved") {
            return;
          }
          const { pending } = (await gateway.call("node.pair.list", {})) as {
            pending?: Array<{ requestId?: string; nodeId?: string }>;
          };
          const requestId = pending?.find((entry) => entry.nodeId === otherNodeId)?.requestId;
          if (requestId) {
            await gateway.call("node.pair.approve", { requestId }).catch(() => undefined);
          }
          expect((await readNode(gateway, otherNodeId))?.approvalState).toBe("approved");
        }, WAIT_OPTIONS);
        await waitForNode(gateway, otherNodeId);

        for (const side of ["local", "paired"] as const) {
          const key = `agent:qa:dashboard:cross-device-${side}`;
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
          const started = await operator.request<{ runId: string }>("chat.send", {
            sessionKey: key,
            message: `CROSS-DEVICE side=${side}.`,
            deliver: false,
            idempotencyKey: `cross-device-${side}`,
          });
          let result: { status?: string };
          do {
            result = await operator.request<{ status?: string }>(
              "agent.wait",
              { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
          } while (result.status === "pending");
          expect.soft(result.status, side).toBe("ok");
        }

        const local = provider.toolResults.get("local") ?? [];
        const paired = provider.toolResults.get("paired") ?? [];
        expect(provider.toolNames.get("local")).toEqual(
          expect.arrayContaining(["exec", "dispatch_action"]),
        );
        expect(local[0]).toContain("CROSS-DEVICE-ON-B");
        expect(local[1]).toBeDefined();
        expect(local[1]).not.toMatch(
          /unknown tool|not available|requires an active Gateway conversation/iu,
        );
        expect
          .soft(paired, "paired tool results match local")
          .toEqual(
            local.map((result) => result.replaceAll("cross-device-local", "cross-device-paired")),
          );
        expect.soft(paired.join("\n")).not.toMatch(/exec host not allowed/u);
        expect.soft(paired.join("\n")).not.toMatch(/requires an active Gateway conversation/u);
        expect(provider.errors).toEqual([]);
      },
      async () => {
        for (const child of children.toReversed()) {
          await stopChild(child);
        }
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
