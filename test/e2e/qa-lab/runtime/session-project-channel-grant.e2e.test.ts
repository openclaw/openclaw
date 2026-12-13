import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createQaBusState,
  createQaChannelTransport,
  createQaGatewayChild,
  startQaBusServer,
} from "../../../../extensions/qa-lab/api.js";
import { createTrackedProvider } from "../../../../src/gateway/test-helpers.tracked-provider.js";
import { respondJson } from "../../../helpers/gateway-integration-fixtures.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { messageText } from "./gateway-recovery.test-support.js";
import { nativeModel, writeNativeCompletion } from "./native-provider-proof-fixture.js";

type ProviderMessage = {
  role: string;
  content?: unknown;
  tool_calls?: { function: { name: string; arguments: string } }[];
};

// A channel turn's project tool follows the grant admission gave its sender: the configured
// owner lists and moves; a sender admission gives no grant is refused with the gate's sentence.
it(
  "session_project on a channel turn follows the sender's admitted grant",
  { timeout: 180_000 },
  async (test) => {
    const modelId = "project-local";
    let projectId = "";
    const results = new Map<string, string[]>();
    const seenRequests: unknown[] = [];
    test.onTestFailed(() => {
      process.stderr.write(
        `session_project results: ${JSON.stringify([...results])}\nrequests: ${JSON.stringify(seenRequests)}\n`,
      );
    });
    const provider = createTrackedProvider((raw, response, incoming) => {
      if (incoming.method === "GET") {
        return respondJson(response, { data: [{ id: modelId, object: "model" }] });
      }
      const body: {
        messages: ProviderMessage[];
        tools?: { function: { name: string } }[];
      } = JSON.parse(raw);
      const marker = body.messages
        .filter((m) => m.role === "user")
        .map((m) => /move (qa-[a-z]+) into Juniper/.exec(messageText(m)))
        .findLast(Boolean);
      const last = body.messages.at(-1);
      seenRequests.push({
        tools: body.tools?.map((tool) => tool.function.name),
        last: last?.role,
        lastText: last ? messageText(last).slice(0, 300) : undefined,
      });
      if (!marker || !body.tools?.length) {
        return writeNativeCompletion(response, "reply", modelId, "ok");
      }
      const sender = marker[1]!;
      if (last?.role !== "tool") {
        if (results.has(sender)) {
          return writeNativeCompletion(response, "reply", modelId, `${sender} resumed`);
        }
        return writeNativeCompletion(
          response,
          "list",
          modelId,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `${sender}-list`,
                type: "function",
                function: { name: "session_project", arguments: '{"action":"list"}' },
              },
            ],
          },
          "tool_calls",
        );
      }
      const text = messageText(last);
      const seen = results.get(sender) ?? [];
      results.set(sender, [...seen, text]);
      if (seen.length === 0 && text.includes(projectId)) {
        return writeNativeCompletion(
          response,
          "move",
          modelId,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `${sender}-move`,
                type: "function",
                function: {
                  name: "session_project",
                  arguments: JSON.stringify({ action: "move", projectId }),
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      return writeNativeCompletion(response, "reply", modelId, `${sender} done`);
    });
    const state = createQaBusState();
    const transport = createQaChannelTransport(state);
    let bus: Awaited<ReturnType<typeof startQaBusServer>> | undefined;
    const owner = createQaGatewayChild();
    await runQaGatewayTestFixture(
      test,
      async () => {
        bus = await startQaBusServer({ state });
        const baseUrl = await provider.listen();
        const gateway = await owner.start({
          repoRoot: process.cwd(),
          useRepoCli: true,
          providerBaseUrl: baseUrl,
          transport,
          transportBaseUrl: bus.baseUrl,
          providerMode: "mock-openai",
          primaryModel: `mock-openai/${modelId}`,
          alternateModel: `mock-openai/${modelId}`,
          forcedRuntime: "openclaw",
          controlUiEnabled: false,
          mutateConfig: (cfg) => ({
            ...cfg,
            session: { ...cfg.session, dmScope: "per-peer" },
            agents: {
              ...cfg.agents,
              defaults: { ...cfg.agents?.defaults, skills: [], skipBootstrap: true },
            },
            models: {
              mode: "replace",
              providers: {
                "mock-openai": {
                  api: "openai-completions",
                  baseUrl,
                  auth: "none",
                  request: { allowPrivateNetwork: true },
                  models: [nativeModel(modelId, { contextWindow: 200_000 })],
                },
              },
            },
            tools: {
              allow: ["session_project", "read"],
              codeMode: { enabled: false },
              toolSearch: { enabled: false },
            },
          }),
        });
        const repo = path.join(gateway.tempRoot, "juniper");
        await fs.mkdir(repo);
        execFileSync("git", ["init", "-b", "main", repo]);
        await fs.writeFile(path.join(repo, "project-marker.txt"), "Juniper checkout");
        execFileSync("git", ["-C", repo, "add", "project-marker.txt"]);
        execFileSync("git", [
          "-C",
          repo,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-m",
          "Juniper base",
        ]);
        projectId = (
          (await gateway.call("projects.register", { path: repo, name: "Juniper" })) as {
            id: string;
          }
        ).id;
        const send = async (sender: string) => {
          const inbound = state.addInboundMessage({
            conversation: { id: sender, kind: "direct" },
            senderId: sender,
            senderName: sender,
            text: `Please move ${sender} into Juniper.`,
          });
          await transport.waitForCompletedReply({ inbound, gateway, timeoutMs: 45_000 });
        };
        const movedOwnerKey = async () =>
          (
            (await gateway.call("worktrees.list", {})) as {
              worktrees: { ownerId?: string }[];
            }
          ).worktrees.find((tree) => tree.ownerId?.includes("qa-operator"))?.ownerId;

        // The configured owner (`commands.ownerAllowFrom`): admission grants owner. The move
        // yields the turn and runs after it, so its proof is the conversation's new checkout.
        await send("qa-operator");
        expect(results.get("qa-operator")?.[0], "owner list result").toContain(projectId);
        await expect.poll(movedOwnerKey, { timeout: 30_000 }).toBeDefined();

        // An allowlisted sender with no owner entry and no link: admission grants nothing.
        await send("qa-guest");
        const guest = results.get("qa-guest") ?? [];
        expect(guest, "guest results").toHaveLength(1);
        expect(guest[0]).not.toContain(projectId);
        expect(guest[0]).toContain(
          "I did not run session_project. It needs the Gateway owner's authority",
        );
      },
      () => stopQaGatewayFixture(owner),
      () => provider.close(),
      () => bus?.stop(),
    );
  },
);
