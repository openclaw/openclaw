import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeToolCall } from "../../../src/gateway/gateway-provider-fixture.test-support.js";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { readRequestText } from "../../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import {
  createBackgroundWorkInstance,
  observeBackgroundWorkRpc,
} from "./background-work.real-gateway.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const key = "agent:main:release-notes";
const task = "Review the release checklist and pause before preparing the summary.";
const acknowledgment = "Checklist reviewed. Ready to prepare the release summary.";
const label = "Release checklist";
const stage = process.env.RECOVERY_PROOF_STAGE ?? "resume";
const retry = stage === "retry";
const registered = createDeferred();
const dir = createControlUiE2eArtifactDir("recovery-" + stage);
const parent = createDeferred();
const paused = createDeferred();
let instance: Awaited<ReturnType<typeof createBackgroundWorkInstance>>;
let inline: GatewayServer | undefined;
let childCalls = 0;
let parentCalls = 0;
const suite = createControlUiE2eSuite({
  name: "Recover a paused child through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await startOpenAiResponsesModelServer({
      modelId: "parent",
      bindError: "fixture unavailable",
      async onRequest(request, response) {
        const body = JSON.parse(await readRequestText(request));
        if (body.model === "child") {
          if (++childCalls === 1 && !retry) {
            writeToolCall(response, "sessions_yield", { waitFor: "message", acknowledgment });
            paused.resolve();
            return;
          }
          writeOpenAiResponsesText(response, {
            text: "The release summary is ready.",
            messageId: "summary",
            responseId: "summary_done",
          });
        } else if (++parentCalls === 1) {
          writeToolCall(response, "sessions_spawn", {
            task,
            label,
            model: "background-fixture/child",
            context: "isolated",
            cleanup: "keep",
            expectsCompletionMessage: !retry,
          });
        } else {
          if (parentCalls === 2) {
            registered.resolve();
            await parent.promise;
          }
          writeOpenAiResponsesText(response, {
            text: "The checklist has been reviewed.",
            messageId: "review",
            responseId: "review_done",
          });
        }
      },
    });
    const close = async () => {
      parent.resolve();
      registered.resolve();
      await runQaGatewayFixture(
        async () => inline?.close({ reason: "fixture finished" }),
        async () => instance?.cleanup(),
        provider.close,
      );
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    };
    try {
      instance = await createBackgroundWorkInstance(
        Number(new URL(provider.baseUrl).port),
        false,
        path.resolve("dist/control-ui"),
        retry,
      );
      if (retry) {
        instance.state.applyEnv();
        vi.stubEnv("VITEST", "1");
        vi.stubEnv("OPENCLAW_WORKSPACE_DIR", instance.env.OPENCLAW_WORKSPACE_DIR);
        const execution =
          await import("../../../src/gateway/agent-turn/agent-run-execution-phase.ts");
        const { PreparedModelRuntimePublicationSupersededError } =
          await import("../../../src/agents/prepared-model-runtime.errors.ts");
        const start = execution.startAgentRunExecution;
        vi.spyOn(execution, "startAgentRunExecution").mockImplementation(async (params) => {
          if (params.prepared.nativePreparationModel) {
            return start({
              ...params,
              prepared: {
                ...params.prepared,
                acquireWorkspaceModelRuntime: async () => {
                  await registered.promise;
                  throw new PreparedModelRuntimePublicationSupersededError();
                },
              },
            });
          }
          return start(params);
        });
        const { startGatewayServer } = await import("../../../src/gateway/server.ts");
        inline = await startGatewayServer(instance.port, {
          bind: "loopback",
          controlUiEnabled: true,
          auth: { mode: "token", token: instance.gatewayToken },
        });
        await inline.startupSettled;
      } else {
        await instance.startGateway();
      }
      return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close };
    } catch (error) {
      await close();
      throw error;
    }
  },
});

suite.define(() => {
  it("opens the checkpoint and recovers the selected run exactly once", async (test) => {
    await suite.runScenario(test, {
      retainedState: () => instance.stateDir,
      run: async (signal) => {
        const context = await suite.newBrowserContext({
          ...createControlUiE2eContextOptions(),
          viewport: { width: 1440, height: 1000 },
          colorScheme: "dark",
        });
        await context.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite:v3",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          ),
        );
        const page = await context.newPage();
        const wire = observeBackgroundWorkRpc(page, signal);
        const cli = async (args: string[]) => {
          const result = await instance.cli(args);
          expect(result.code, result.stderr).toBe(0);
          return result.stdout;
        };
        await cli([
          "gateway",
          "call",
          "sessions.create",
          "--json",
          "--params",
          JSON.stringify({ key, agentId: "main", label: "Release planning" }),
        ]);
        await expect
          .poll(async () => (await context.request.get(suite.server.baseUrl)).status(), {
            timeout: 30000,
          })
          .toBe(200);
        await pairControlUiPage(page, cli);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
        const script = await page.locator('script[type="module"][src]').first().getAttribute("src");
        const asset = await context.request.get(new URL(script!, suite.server.baseUrl).href);
        const bytes = await asset.body();
        expect(
          bytes.equals(await fs.readFile(path.join("dist/control-ui", script!.slice(1)))),
        ).toBe(true);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        await pane
          .getByRole("textbox", { name: "Chat composer", exact: true })
          .fill("Check the release plan and pause before drafting the summary.");
        await pane.getByRole("button", { name: "Send message", exact: true }).click();
        expect((await wire.waitFor((rpc) => rpc.request.method === "chat.send")).response.ok).toBe(
          true,
        );
        if (retry) {
          const { subagentRuns } =
            await import("../../../src/agents/subagents/registry/subagent-registry-memory.ts");
          await expect
            .poll(
              () =>
                [...subagentRuns.values()].some(
                  (run) =>
                    run.recovery === "undispatched" &&
                    run.execution.status === "terminal" &&
                    run.cleanupCompletedAt !== undefined &&
                    !run.requesterSettleWake,
                ),
              { timeout: 30000 },
            )
            .toBe(true);
          expect(childCalls).toBe(0);
        } else {
          await expect
            .poll(() => childCalls, {
              timeout: 20000,
              message: "The provider must see the native child",
            })
            .toBe(1);
          await paused.promise;
        }
        await openChatSidePanelType(page, "Subagents");
        const panel = pane.locator("openclaw-chat-subagents-panel");
        await panel
          .locator(".subagents-desktop__open")
          .filter({ has: page.getByText(label, { exact: true }) })
          .click();
        const detail = panel.locator(".chat-subagent-detail");
        const content = detail.getByText(retry ? label : task, { exact: false }).first();
        await content.waitFor();
        const panelUrl = await page.evaluate(
          () =>
            performance
              .getEntriesByType("resource")
              .find((entry) => /\/chat-subagents-panel-[^/]+\.js$/.test(entry.name))?.name,
        );
        expect(panelUrl).toBeDefined();
        const chunk = await (await context.request.get(panelUrl!)).body();
        expect(
          chunk.equals(
            await fs.readFile(path.join("dist/control-ui", new URL(panelUrl!).pathname)),
          ),
        ).toBe(true);
        const panelHash = createHash("sha256").update(chunk).digest("hex");
        const resume = panel.getByRole("button", { name: retry ? /Retry/ : /Resume/ });
        if (stage !== "before") {
          const result = await wire.waitFor(
            (rpc) => rpc.request.method === "sessions.subagentRecovery",
          );
          expect(result.response.ok).toBe(true);
          await resume.waitFor({ timeout: 15000 });
        } else {
          expect(await resume.count()).toBe(0);
        }
        for (const value of [
          instance.gatewayToken,
          instance.hookToken,
          instance.homeDir,
          instance.stateDir,
          "synthetic-background-fixture-key",
        ]) {
          expect((await page.locator("body").textContent())?.includes(value)).toBe(false);
        }
        const frame = await takeControlUiScreenshotFrame(page, detail, [content], {
          animations: "disabled",
          elements: [detail],
        });
        await fs.writeFile(path.join(dir, "panel.png"), frame.png);
        await fs.writeFile(
          path.join(dir, "proof.json"),
          JSON.stringify({
            sha256,
            panelHash,
            stage,
            childCalls,
            parentCalls,
            bounds: await detail.boundingBox(),
            target: stage === "before" ? undefined : await resume.boundingBox(),
          }),
        );
        if (stage !== "before") {
          await panel
            .getByRole("button", {
              name: retry ? /Retry/ : stage === "resume" ? /Resume/ : /Parent takeover/,
            })
            .click();
          const accepted = await wire.waitFor(
            (rpc) =>
              rpc.request.method === "sessions.subagentRecovery" &&
              (rpc.request.params as { action: string }).action === stage,
          );
          expect(accepted.response.ok).toBe(true);
          expect(accepted.response.payload).toMatchObject({ status: "accepted" });
          const request = accepted.request.params;
          if (!request || typeof request !== "object") {
            throw new Error("Missing recovery target");
          }
          if (stage === "resume" || retry) {
            await detail
              .getByText("The release summary is ready.", { exact: false })
              .first()
              .waitFor();
          }
          parent.resolve();
          await expect.poll(() => parentCalls, { timeout: 20000 }).toBe(retry ? 2 : 3);
          await page.close();
          if (inline) {
            await inline.close({ reason: "verify restart" });
            inline = undefined;
          } else {
            await instance.stopGateway();
          }
          await instance.startGateway();
          const recover = async (params: object) =>
            JSON.parse(
              await cli([
                "gateway",
                "call",
                "sessions.subagentRecovery",
                "--json",
                "--params",
                JSON.stringify(params),
              ]),
            );
          expect(await recover({ ...request, action: "inspect", operation: stage })).toMatchObject({
            status: "accepted",
            operation: stage,
            actions: [],
          });
          expect(
            await recover({
              ...request,
              action: "inspect",
              operation: stage === "takeover" ? "resume" : "takeover",
            }),
          ).toMatchObject({ status: "unconfirmed", actions: [] });
          expect(await recover(request)).toMatchObject({ status: "stale", actions: [] });
        }
        expect(childCalls).toBe(stage === "resume" ? 2 : 1);
        parent.resolve();
      },
    });
  }, 120000);
});
