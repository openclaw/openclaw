import { createServer, type ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import type { Page } from "playwright";
import { expect } from "vitest";
import { writeToolCall } from "../../../src/gateway/gateway-provider-fixture.test-support.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred, withinTest } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { observeBackgroundWorkRpc } from "./background-work.real-gateway.test-support.ts";
import {
  type connectChatGateway,
  createChatGatewayInstance,
  runGatewayCli,
} from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  type ControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

export const waitClockFixture = {
  key: "agent:main:dashboard:wait-clock-proof",
  label: "Wait clock proof",
  childLabel: "Check the release notes",
  childTask: "Check the synthetic release notes and report when the review is complete.",
  initialPrompt: "Start a separate review session, then wait for its result.",
  acknowledgment: "The review is running in a separate session. I will return with the result.",
  updatePrompt: "Give me a brief update while the review continues.",
  updateReply: "The review is still running. I will report its result when it finishes.",
  childReply: "The release notes review is complete. No issues found.",
  resumedReply: "The review finished successfully. No issues found in the release notes.",
  trailingNarration: "Waiting quietly for the review session to finish before replying again.",
};

export async function createWaitClockPage(suite: ControlUiE2eSuite, signal: AbortSignal) {
  const context = await suite.newBrowserContext({
    ...createControlUiE2eContextOptions(),
    viewport: { width: 1440, height: 1000 },
    colorScheme: "dark",
  });
  await context.addInitScript(() => {
    localStorage.setItem(
      "openclaw:control-ui:community-invite:v3",
      JSON.stringify({ dismissedAtMs: 1770000000000 }),
    );
  });
  const page = await context.newPage();
  await page.clock.install();
  const wire = observeBackgroundWorkRpc(page, signal);
  return { context, page, wire };
}

export async function openWaitClockSession({
  page,
  instance,
  baseUrl,
  client,
}: {
  page: Page;
  instance: OpenClawTestInstance;
  baseUrl: string;
  client: Awaited<ReturnType<typeof connectChatGateway>>;
}) {
  await client.request("sessions.create", {
    key: waitClockFixture.key,
    agentId: "main",
    label: waitClockFixture.label,
  });
  await pairControlUiPage(page, (args) => runGatewayCli(instance, args));
  await page.goto(controlUiSessionUrl(baseUrl, waitClockFixture.key));
  await waitForControlUiGatewayReady(page);
  const parent = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
  const composer = parent.getByRole("textbox", { name: "Chat composer", exact: true });
  await composer.waitFor();
  return { parent, composer };
}

type WaitClockUpdateVia = "reply" | "message-tool";

export async function createWaitClockInstance(
  port: number,
  controlUiRoot: string,
  options: { visibleReplies?: "message_tool" } = {},
) {
  const instance = await createChatGatewayInstance({
    name: "wait-clock",
    provider: "wait-fixture",
    identity: "Review assistant",
    model: "parent",
    agents: { ownership: "explicit" },
    defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}" },
    apiKey: "synthetic-wait-fixture-key",
    baseUrl: "http://127.0.0.1:" + port + "/v1",
    models: ["parent", "child"].map((id) => ({ id, name: id })),
    entrypoint: ["dist/index.js"],
    config: {
      update: { checkOnStart: false },
      gateway: { controlUi: { enabled: true, root: controlUiRoot } },
      tools: { profile: "full", codeMode: false, toolSearch: false },
      ...(options.visibleReplies ? { messages: { visibleReplies: options.visibleReplies } } : {}),
    },
  });
  instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("public-workspace");
  return instance;
}

type ProviderInput = { type?: string; name?: string; call_id?: string; output?: string };
function toolOutput(input: ProviderInput[] | undefined, toolName: string) {
  const call = input?.findLast((item) => item.type === "function_call" && item.name === toolName);
  expect(call?.call_id, "the real transcript must retain the tool call").toBeTruthy();
  const output = input?.findLast(
    (item) => item.type === "function_call_output" && item.call_id === call?.call_id,
  )?.output;
  expect(typeof output, "the real runtime must deliver this tool result").toBe("string");
  return output!;
}

function toolResult(input: ProviderInput[] | undefined, toolName: string) {
  const output = toolOutput(input, toolName);
  const result: {
    status?: string;
    childSessionKey?: string;
    pendingChildren?: unknown[];
  } = JSON.parse(output);
  return result;
}

function writeReply(response: ServerResponse, text: string, id: string) {
  writeOpenAiResponsesText(response, {
    text,
    messageId: `${id}_reply`,
    responseId: `${id}_response`,
  });
}

export async function startWaitClockProvider(options: { updateVia?: WaitClockUpdateVia } = {}) {
  const updateVia = options.updateVia ?? "reply";
  const childStarted = createDeferred();
  const failure = createDeferred<never>();
  void failure.promise.catch(() => {});
  const handlers = new Set<Promise<void>>();
  const requests: Array<{ method?: string; url?: string }> = [];
  const receipts: Array<{ step: number; tool: string; result: ReturnType<typeof toolResult> }> = [];
  let parentRequests = 0;
  let trailingNarrationRequests = 0;
  let completionInput: string | undefined;
  let childResponse: ServerResponse | undefined;
  let childReleased = false;
  let stopped = false;
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        requests.push({ method: request.method, url: request.url });
        const handler = (async () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            request.resume();
            response.writeHead(404).end();
            return;
          }
          const body: { model: string; tools?: Array<{ name?: string }>; input?: ProviderInput[] } =
            JSON.parse((await buffer(request)).toString("utf8"));
          if (body.model === "child") {
            if (childReleased && updateVia === "message-tool") {
              writeReply(response, waitClockFixture.childReply, "child_followup");
              return;
            }
            expect(childResponse, "the child must not retry while held").toBeUndefined();
            childResponse = response;
            childStarted.resolve();
            return;
          }
          expect(body.model).toBe("parent");
          const step = parentRequests++;
          if (step === 0) {
            expect(body.tools).toContainEqual(expect.objectContaining({ name: "sessions_spawn" }));
            writeToolCall(response, "sessions_spawn", {
              runtime: "subagent",
              visible: true,
              agentId: "main",
              context: "isolated",
              label: waitClockFixture.childLabel,
              taskName: "review-notes",
              task: waitClockFixture.childTask,
              model: "wait-fixture/child",
            });
          } else if (step === 1) {
            const result = toolResult(body.input, "sessions_spawn");
            receipts.push({ step, tool: "sessions_spawn", result });
            expect(result.status).toBe("accepted");
            expect(result.childSessionKey).toMatch(/^agent:main:dashboard:/);
            writeToolCall(response, "sessions_yield", {
              acknowledgment: waitClockFixture.acknowledgment,
            });
          } else if (step === 2) {
            expect(JSON.stringify(body.input)).toContain(waitClockFixture.updatePrompt);
            expect(childReleased).toBe(false);
            if (updateVia === "message-tool") {
              writeToolCall(response, "message", {
                action: "send",
                message: waitClockFixture.updateReply,
                final: false,
              });
            } else {
              writeToolCall(response, "sessions_yield", {});
            }
          } else if (step === 3 && updateVia === "message-tool") {
            expect(toolOutput(body.input, "message")).toMatch(/^Sent\b/u);
            receipts.push({ step, tool: "message", result: { status: "sent" } });
            expect(childReleased).toBe(false);
            writeToolCall(response, "sessions_yield", {});
          } else if (step === 3 || (step === 4 && updateVia === "message-tool" && !childReleased)) {
            const result = toolResult(body.input, "sessions_yield");
            receipts.push({ step, tool: "sessions_yield", result });
            expect(result.status).toBe("already_pending");
            expect(result.pendingChildren).toHaveLength(1);
            if (updateVia === "message-tool") {
              trailingNarrationRequests += 1;
              writeReply(response, waitClockFixture.trailingNarration, "narration");
            } else {
              writeReply(response, waitClockFixture.updateReply, "update");
            }
          } else {
            expect(step, "exactly one completion turn must resume the parent").toBe(4);
            expect(childReleased).toBe(true);
            completionInput = JSON.stringify(body.input);
            if (updateVia === "reply") {
              expect(completionInput).toContain(waitClockFixture.childReply);
            }
            writeReply(response, waitClockFixture.resumedReply, "resumed");
          }
        })();
        handlers.add(handler);
        void handler.then(
          () => handlers.delete(handler),
          (error: unknown) => {
            handlers.delete(handler);
            failure.reject(error);
            response.destroy();
          },
        );
      }),
  });
  return {
    port: reserved.claim.port,
    receipts,
    requests,
    waitForChild: (signal: AbortSignal) =>
      withinTest(Promise.race([childStarted.promise, failure.promise]), signal),
    check: () => Promise.race([failure.promise, Promise.resolve()]),
    parentRequests: () => parentRequests,
    trailingNarrationRequests: () => trailingNarrationRequests,
    completionInput: () => completionInput,
    childIsRunning: () => childResponse?.destroyed === false && !childReleased,
    releaseChild() {
      if (!childResponse || childResponse.destroyed || childReleased) {
        throw new Error("The actual child provider request is not pending");
      }
      childReleased = true;
      writeReply(childResponse, waitClockFixture.childReply, "child");
    },
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      await runQaGatewayFixture(
        async () => {
          reserved.listener.closeAllConnections();
          await reserved.releaseListener();
          await Promise.all(handlers);
        },
        () => reserved.claim.release(),
      );
    },
  };
}
