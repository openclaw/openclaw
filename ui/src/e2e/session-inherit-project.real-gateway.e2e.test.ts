import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { connectGatewayClient } from "../../../src/gateway/test-helpers.e2e.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e-session-urls.ts";
import { pairFixture } from "./chat-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { openNestedSessionMenu } from "./session-management.creation.test-support.ts";

const execFileAsync = promisify(execFile);
let instance: OpenClawTestInstance;
let provider: { port: number; stop: () => Promise<void> };
let projectRoot: string;
let defaultWorkspace: string;

function readCall(id: string, args: object) {
  const item = {
    type: "function_call",
    id: "fc_" + id,
    call_id: "call_" + id,
    name: "read",
    arguments: JSON.stringify(args),
  };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_" + id,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
}

async function startProvider() {
  let requests = 0;
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            request.resume();
            response.writeHead(404).end();
            return;
          }
          request.resume();
          await new Promise<void>((resolve) => {
            request.once("end", resolve);
          });
          requests += 1;
          if (requests === 1) {
            writeOpenAiResponsesSse(response, readCall("read", { path: "README.md" }));
            return;
          }
          writeOpenAiResponsesText(response, {
            text: "Done.",
            messageId: `msg_${requests}`,
            responseId: `resp_${requests}`,
          });
        })().catch(() => response.destroy());
      }),
  });
  return {
    port: reserved.claim.port,
    stop: () =>
      runQaGatewayFixture(
        async () => {
          reserved.listener.closeAllConnections();
          await reserved.releaseListener();
        },
        () => reserved.claim.release(),
      ),
  };
}

async function waitForRun(client: Awaited<ReturnType<typeof connectGatewayClient>>, runId: string) {
  const result = await client.request(
    "agent.wait",
    { runId, timeoutMs: 30_000 },
    { timeoutMs: 40_000 },
  );
  if (result.status !== "ok") {
    throw new Error(`Agent run failed: ${JSON.stringify(result)}`);
  }
}

async function readChildFile(
  client: Awaited<ReturnType<typeof connectGatewayClient>>,
  sessionKey: string,
) {
  const result = await client.request<{ file: { content: string } }>("sessions.files.get", {
    sessionKey,
    path: "README.md",
  });
  return result.file.content;
}

async function sendAndWait(
  client: Awaited<ReturnType<typeof connectGatewayClient>>,
  sessionKey: string,
  message: string,
) {
  const { runId } = await client.request<{ runId: string }>("chat.send", {
    sessionKey,
    message,
    idempotencyKey: `${sessionKey}-${Date.now()}`,
  });
  await waitForRun(client, runId);
}

async function openForkFromMenu(page: Page, key: string) {
  const row = page.locator(`[data-session-key="${key}"]`);
  await row.waitFor({ state: "visible" });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Advanced", exact: true }).click();
  await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
}

const suite = createControlUiE2eSuite({
  name: "Selected project inheritance through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    provider = await startProvider();
    const owner = await createOpenClawTestInstance({
      name: "selected-project-inheritance",
      config: {
        gateway: { controlUi: { enabled: true } },
        cron: { enabled: false },
        update: { checkOnStart: false },
        tools: {
          profile: "full",
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", mode: "full" },
        },
        agents: {
          defaults: { model: "inherit-fixture/echo", skipBootstrap: true },
          entries: { main: { workspace: defaultWorkspace } },
        },
        models: {
          catalogRefresh: { enabled: false },
          providers: {
            "inherit-fixture": {
              api: "openai-responses",
              apiKey: "synthetic-unused-key",
              baseUrl: `http://127.0.0.1:${provider.port}/v1`,
              models: [{ id: "echo", name: "Echo" }],
            },
          },
        },
      },
    });
    instance = owner;
    defaultWorkspace = owner.state.path("agent-default");
    await fs.mkdir(defaultWorkspace, { recursive: true });
    projectRoot = owner.state.path("selected-project");
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.writeFile(path.join(projectRoot, "README.md"), "selected-project-repository\n");
    const git = (...args: string[]) =>
      execFileAsync("git", ["-C", projectRoot, ...args], { env: owner.env });
    await git("init", "--initial-branch=main");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await git("add", "README.md");
    await git("commit", "-m", "fixture");
    try {
      await owner.startGateway();
      return { baseUrl: `http://127.0.0.1:${owner.port}/`, close: () => owner.cleanup() };
    } catch (error) {
      await runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => owner.cleanup(),
      );
      throw error;
    }
  },
});

suite.define(() => {
  it("keeps the selected project for New child session and Fork, and reads it on the next turn", async () => {
    const client = await connectGatewayClient({
      url: instance.url,
      token: instance.gatewayToken,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
    });
    try {
      const project = await client.request<{ id: string }>("projects.register", {
        path: projectRoot,
        name: "Inherited project",
      });
      const parent = await client.request<{
        key: string;
        entry: { spawnedCwd?: string; worktree?: { id: string } };
      }>("sessions.create", {
        key: "agent:main:inherit-parent",
        agentId: "main",
        projectId: project.id,
        worktree: true,
        worktreeName: "inherit-parent",
        worktreeBaseRef: "main",
        label: "Inherited parent",
      });
      const parentCwd = parent.entry.spawnedCwd!;
      expect(parentCwd).not.toBe(projectRoot);
      await sendAndWait(client, parent.key, "Read the project file.");
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
        async ({ page }) => {
          await expect
            .poll(async () => {
              const result = await instance.cli(["dashboard", "--json"]);
              return `${result.code}: ${result.stderr}`;
            })
            .toBe("0: ");
          await pairFixture(page, instance);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
          await waitForControlUiGatewayReady(page);
          await page.locator('.sidebar-session-group-toggle[aria-expanded="false"]').click();
          const { action } = await openNestedSessionMenu(page, parent.key);
          await action.click();
          const children = async () =>
            (
              await client.request<{ sessions: Array<{ key: string }> }>("sessions.list", {
                spawnedBy: parent.key,
              })
            ).sessions;
          await expect.poll(async () => (await children()).length).toBe(1);
          const child = (await children())[0]!;
          await page.locator(`[data-session-key="${child.key}"]`).waitFor({ state: "visible" });
          expect(await readChildFile(client, child.key)).toBe("selected-project-repository\n");
          const childEntry = await client.request<{
            session: { spawnedCwd?: string; worktree?: { id: string }; projectId?: string };
          }>("sessions.describe", { key: child.key });
          expect(childEntry.session).toMatchObject({ projectId: project.id });
          expect(childEntry.session.spawnedCwd).not.toBe(parentCwd);
          expect(childEntry.session.spawnedCwd).not.toBe(defaultWorkspace);
          await sendAndWait(client, child.key, "Read the inherited project file.");
          expect(await readChildFile(client, child.key)).toBe("selected-project-repository\n");
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
          await waitForControlUiGatewayReady(page);
          await openForkFromMenu(page, parent.key);
          await expect.poll(async () => (await children()).length).toBe(2);
          const fork = (await children()).find((row) => row.key !== child.key)!;
          expect(await readChildFile(client, fork.key)).toBe("selected-project-repository\n");
          const forkEntry = await client.request<{
            session: { spawnedCwd?: string; worktree?: { id: string }; projectId?: string };
          }>("sessions.describe", { key: fork.key });
          expect(forkEntry.session).toMatchObject({ projectId: project.id });
          expect(forkEntry.session.spawnedCwd).not.toBe(parentCwd);
          expect(forkEntry.session.worktree?.id).not.toBe(parent.entry.worktree?.id);
          const folderChild = await client.request<{
            entry: { spawnedCwd?: string; projectId?: string; worktree?: unknown };
          }>("sessions.create", {
            key: "agent:main:inherit-folder-child",
            agentId: "main",
            parentSessionKey: parent.key,
            worktree: false,
          });
          expect(folderChild.entry).toMatchObject({ projectId: project.id, spawnedCwd: parentCwd });
          expect(folderChild.entry.worktree).toBeUndefined();
          const writeClient = await connectGatewayClient({
            url: instance.url,
            token: instance.gatewayToken,
            role: "operator",
            scopes: ["operator.read", "operator.write"],
          });
          try {
            const ordinary = await client.request<{ key: string; sessionId: string }>(
              "sessions.create",
              {
                key: "agent:main:ordinary-external-parent",
                agentId: "main",
                cwd: projectRoot,
              },
            );
            await client.request("chat.inject", { sessionKey: ordinary.key, message: "parent" });
            const nonAdminFork = await writeClient.request<{ entry: { spawnedCwd?: string } }>(
              "sessions.create",
              {
                key: "agent:main:non-admin-external-fork",
                agentId: "main",
                parentSessionKey: ordinary.key,
                fork: true,
              },
            );
            expect(nonAdminFork.entry.spawnedCwd).toBe(projectRoot);
          } finally {
            await writeClient.stopAndWait();
          }
        },
      );
    } finally {
      await client.stopAndWait();
    }
  }, 180_000);
});
