import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, expect, it, vi } from "vitest";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";
import {
  listenForNativeResponses,
  nativeAppServerOptions,
  nativeProviderConfig,
  runNativeTurn,
  sendNativeResponse,
} from "./thread-native.test-support.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

vi.unmock("node:child_process");
afterEach(() => vi.unstubAllEnvs());

it(
  "resumes after process loss without confirming or replaying the interrupted tool",
  { timeout: 30_000 },
  async (context) => {
    const root = await fs.realpath(
      useAutoCleanupTempDirTracker(context.onTestFinished).make("codex-tool-loss-"),
    );
    const native = await createCodexNativeTestState(root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", native.env.HOME);
    vi.stubEnv("CODEX_HOME", native.codexHome);
    const tool = "hold_for_test";
    let requests = 0;
    const port = await listenForNativeResponses(context, (request, response) => {
      request.resume();
      request.on("end", () => {
        if (
          request.method !== "POST" ||
          request.url !== "/v1/responses" ||
          request.headers.authorization
        ) {
          response.writeHead(400).end();
          return;
        }
        requests++;
        sendNativeResponse(
          response,
          `response-${requests}`,
          requests === 1
            ? { type: "function_call", call_id: "fixture-tool", name: tool, arguments: "{}" }
            : {
                type: "message",
                role: "assistant",
                id: "fixture-answer",
                content: [{ type: "output_text", text: "Recovered." }],
              },
        );
      });
    });
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      nativeProviderConfig("tool-loss", port, [], ["code_mode=false"]),
    );
    const open = async () => {
      const client = await createIsolatedCodexAppServerClient({
        startOptions: nativeAppServerOptions(native).start,
        agentDir: path.join(root, "agent"),
        authProfileId: null,
        config: {},
        timeoutMs: 10_000,
      });
      context.onTestFinished(async () => {
        expect(await client.closeAndWait()).toMatchObject({ exited: true });
      });
      expect(client.getRuntimeIdentity()?.serverVersion).toBe(CODEX_APP_SERVER_VERSION);
      return client;
    };
    const owner = await open();
    const options = { timeoutMs: 10_000 };
    const { thread } = await owner.request(
      "thread/start",
      {
        cwd: native.cwd,
        dynamicTools: [
          {
            type: "function",
            name: tool,
            description: "Wait for cancellation",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
      options,
    );
    const entered = createDeferred<void>();
    const cancelled = createDeferred<void>();
    let calls = 0;
    const handleTool = async (request: { method: string }, signal?: AbortSignal) => {
      if (request.method !== "item/tool/call" || !signal) {
        return undefined;
      }
      calls++;
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      entered.resolve();
      await cancelled.promise;
      return { success: false, contentItems: [] };
    };
    owner.addRequestHandler(handleTool);
    const { turn } = await owner.request(
      "turn/start",
      {
        threadId: thread.id,
        input: [{ type: "text", text: "Run the fixture.", text_elements: [] }],
      },
      options,
    );
    await withinTest(entered.promise, context.signal);
    const watch = getCodexAppServerTurnRouter(owner).watchNativeTurnCompletion({
      threadId: thread.id,
      turnId: turn.id,
      timeoutMs: 10_000,
    });
    const exited = createDeferred<void>();
    owner.addTransportExitHandler(() => exited.resolve());
    const pid = owner.getTransportPid();
    if (!pid) {
      throw new Error("Missing task-owned app-server process");
    }
    process.kill(pid, "SIGKILL");
    await withinTest(Promise.all([exited.promise, cancelled.promise]), context.signal);
    await expect(watch.completion).resolves.toBe(false);
    expect(watch.state).toBe("unconfirmed");
    expect(owner.getPendingRequestMethods()).toEqual([]);
    const next = await open();
    next.addRequestHandler(handleTool);
    const resumed = await next.request("thread/resume", { threadId: thread.id }, options);
    expect(resumed.thread.id).toBe(thread.id);
    await expect(
      runNativeTurn(next, thread.id, "Continue with the next message.", {
        ...options,
        completionTimeoutMs: 10_000,
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(calls).toBe(1);
    expect(requests).toBe(2);
  },
);
