// Route parity at the CLI boundary: `agent --local` and the Gateway route prepare the same
// turn the same way (workspace seeding, run deadline, waiting for a yielded turn's
// follow-up). Only model I/O is synthetic.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { writeToolCall } from "../../src/gateway/gateway-provider-fixture.test-support.js";
import { readRequestText } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it(
  "runs a Gateway turn in a project workspace after a one-shot --local turn",
  { timeout: 180_000 },
  async () => {
    let modelCalls = 0;
    const model = await startOpenAiResponsesModelServer({
      modelId: "route-parity",
      bindError: "synthetic model did not bind",
      onRequest: async (request, response) => {
        await readRequestText(request);
        modelCalls += 1;
        writeOpenAiResponsesText(response, {
          text: `ROUTE_PARITY_${modelCalls}`,
          messageId: `message_${modelCalls}`,
          responseId: `response_${modelCalls}`,
        });
      },
    });
    const config = createOpenAiResponsesModelConfig({
      baseUrl: model.baseUrl,
      providerId: "route-parity",
      modelId: "route-parity",
      reasoning: false,
      toolProfile: "minimal",
    });
    // The first persistent conversation seeds the workspace; that is the step under test.
    delete config.agents!.defaults!.skipBootstrap;
    const instance = await createOpenClawTestInstance({
      name: "agent-route-parity",
      config,
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    });
    try {
      const workspace = instance.state.statePath("project");
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(path.join(workspace, "README.md"), "# task\n");
      const current = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
      current.agents.defaults.workspace = workspace;
      await instance.state.writeConfig(current);
      const turn = ["agent", "--json", "--session-key", "agent:main:main", "-m", "hi"];

      const local = await instance.cli([...turn, "--local"], { timeoutMs: 60_000 });
      expect(local.code, local.stdout + local.stderr).toBe(0);
      // A turn that does not yield: today's document, with no follow-up field.
      const localOutput = JSON.parse(local.stdout);
      expect(Object.keys(localOutput)).toEqual(["payloads", "meta"]);
      expect(localOutput.payloads).toMatchObject([{ text: "ROUTE_PARITY_1" }]);

      await instance.startGateway();
      const gateway = await instance.cli(turn, { timeoutMs: 60_000 });
      expect(gateway.code, gateway.stdout + gateway.stderr).toBe(0);
      const gatewayOutput = JSON.parse(gateway.stdout);
      expect(gatewayOutput).toMatchObject({
        status: "ok",
        result: { payloads: [{ text: "ROUTE_PARITY_2" }] },
      });
      expect(gatewayOutput).not.toHaveProperty("followUpPayloads");
      expect(modelCalls).toBe(2);
    } finally {
      await instance.cleanup();
      await model.close();
    }
  },
);

it(
  "gives a turn without --timeout the run owner's deadline on both routes",
  { timeout: 180_000 },
  async () => {
    // The model answers after the owner's deadline, so the turn shows which deadline applied.
    const model = await startOpenAiResponsesModelServer({
      modelId: "route-deadline",
      bindError: "synthetic model did not bind",
      onRequest: async (request, response) => {
        await readRequestText(request);
        // A run that times out closes the request; closing the server ends any wait left.
        const closed = new AbortController();
        response.once("close", () => closed.abort());
        try {
          await delay(8_000, undefined, { signal: closed.signal });
        } catch {
          return;
        }
        if (response.destroyed) {
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "ROUTE_DEADLINE_LATE_REPLY",
          messageId: "message_late",
          responseId: "response_late",
        });
      },
    });
    const config = createOpenAiResponsesModelConfig({
      baseUrl: model.baseUrl,
      providerId: "route-deadline",
      modelId: "route-deadline",
      reasoning: false,
      toolProfile: "minimal",
    });
    // resolveAgentTimeoutMs reads this on the host that runs the turn (48 h when unset).
    config.agents!.defaults!.timeoutSeconds = 2;
    const instance = await createOpenClawTestInstance({
      name: "agent-route-deadline",
      config,
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    });
    try {
      const turn = ["agent", "--json", "--session-key", "agent:main:main", "-m", "hi"];
      const timedOut = "Request timed out before a response was generated";

      const local = await instance.cli([...turn, "--local"], { timeoutMs: 60_000 });
      expect(local.stdout + local.stderr).toContain(timedOut);
      expect(local.stdout).not.toContain("ROUTE_DEADLINE_LATE_REPLY");

      // A CLI whose own config sets no deadline must not impose one on the Gateway's run:
      // without --timeout the Gateway resolves its own default, as --local did above.
      await instance.startGateway();
      const clientConfigPath = instance.state.statePath("client-openclaw.json");
      const { gateway: gatewayConfig } = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
      await fs.writeFile(clientConfigPath, JSON.stringify({ gateway: gatewayConfig }));
      const gateway = await runCliProcessChild({
        nodeArgs: [...(await instance.entrypoint()), ...turn],
        env: { ...instance.env, OPENCLAW_CONFIG_PATH: clientConfigPath },
        timeoutMs: 60_000,
      });
      expect(gateway.stdout + gateway.stderr).toContain(timedOut);
      expect(gateway.stdout).not.toContain("ROUTE_DEADLINE_LATE_REPLY");
      expect(gateway.code).toBe(local.code);
    } finally {
      await instance.cleanup();
      await model.close();
    }
  },
);

// A turn that spawns one child and yields; the resumed turn answers, or fails when `resumed`
// is "error". Each route runs the same turn in its own session.
async function runYieldedTurnOnBothRoutes(resumed: "answer" | "error") {
  const parentPrompt = "ROUTE_YIELD_PARENT";
  const childTask = "ROUTE_YIELD_CHILD";
  const childAnswer = "ROUTE_YIELD_CHILD_323";
  let cliExited = new AbortController();
  let resumedWhileCliRunning: boolean | undefined;
  const model = await startOpenAiResponsesModelServer({
    modelId: "route-yield",
    bindError: "synthetic model did not bind",
    onRequest: async (request, response) => {
      const body = await readRequestText(request);
      const parsed = JSON.parse(body) as { input?: unknown[]; tools?: Array<{ name?: string }> };
      const input = JSON.stringify(parsed.input ?? []);
      const tools = (parsed.tools ?? []).map((tool) => tool.name);
      const reply = (text: string) =>
        writeOpenAiResponsesText(response, {
          text,
          messageId: `message_${randomUUID()}`,
          responseId: `response_${randomUUID()}`,
        });
      // Deferred tools are reached through dispatch_action, as the real catalog exposes them.
      const call = (name: string, args: Record<string, unknown>) =>
        tools.includes(name)
          ? writeToolCall(response, name, args)
          : writeToolCall(response, "dispatch_action", { id: name, args });
      if (tools.length === 0 || isCompletionCheckRequest(body)) {
        reply("NO_REPLY");
      } else if (input.includes(childTask) && !input.includes(parentPrompt)) {
        // The child answers once the CLI has exited, or after 3 s: a CLI that returns at the
        // yield exits first, while one that waits sees the resumed turn.
        await delay(3_000, undefined, { signal: cliExited.signal }).catch(() => undefined);
        reply(childAnswer);
      } else if (input.includes(childAnswer)) {
        resumedWhileCliRunning = !cliExited.signal.aborted;
        if (resumed === "answer") {
          reply("ROUTE_YIELD_FINAL");
        } else {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ error: { message: "ROUTE_YIELD_REJECTED", type: "invalid_request" } }),
          );
        }
      } else if (!input.includes(childTask)) {
        call("sessions_spawn", { task: childTask, label: "route-yield-child", mode: "run" });
      } else {
        call("sessions_yield", { acknowledgment: "Waiting for the helper." });
      }
    },
  });
  const config = createOpenAiResponsesModelConfig({
    baseUrl: model.baseUrl,
    providerId: "route-yield",
    modelId: "route-yield",
    reasoning: false,
    toolProfile: "full",
  });
  // The minimal profile registers no session tools; allow only the two this turn uses.
  config.tools = { ...config.tools, allow: ["sessions_spawn", "sessions_yield"] };
  const instance = await createOpenClawTestInstance({
    name: `agent-route-yield-${resumed}`,
    config,
    entrypoint: ["dist/index.js"],
    env: {
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
  });
  const runTurn = async (sessionKey: string, extra: string[]) => {
    cliExited = new AbortController();
    resumedWhileCliRunning = undefined;
    const result = await instance
      .cli(["agent", "--json", ...extra, "--session-key", sessionKey, "-m", parentPrompt], {
        timeoutMs: 120_000,
      })
      .finally(() => cliExited.abort());
    await vi.waitFor(() => expect(resumedWhileCliRunning).toBeDefined(), { timeout: 30_000 });
    expect(resumedWhileCliRunning).toBe(true);
    return result;
  };
  try {
    // --local refuses while a Gateway owns the state, so it runs first.
    const local = await runTurn("agent:main:local", ["--local"]);
    await instance.startGateway();
    const gateway = await runTurn("agent:main:gateway", []);
    return { local, gateway };
  } finally {
    await instance.cleanup();
    await model.close();
  }
}

it(
  "prints the resumed turn's answer in --json on both routes after a yield",
  { timeout: 300_000 },
  async () => {
    const { local, gateway } = await runYieldedTurnOnBothRoutes("answer");
    expect(local.code, local.stdout + local.stderr).toBe(0);
    expect(gateway.code, gateway.stdout + gateway.stderr).toBe(0);
    // One document per route: the yielding turn's envelope plus the resumed answer.
    const localOutput = JSON.parse(local.stdout);
    const gatewayOutput = JSON.parse(gateway.stdout);
    expect(localOutput.meta?.yielded).toBe(true);
    expect(gatewayOutput.result?.meta?.yielded).toBe(true);
    // The follow-up's final payloads, in the `result.payloads` shape, on both routes.
    expect(localOutput.followUpPayloads).toMatchObject([{ text: "ROUTE_YIELD_FINAL" }]);
    expect(gatewayOutput.followUpPayloads).toEqual(localOutput.followUpPayloads);
  },
);

it(
  "prints no answer and exits 1 on both routes when the resumed turn fails",
  { timeout: 300_000 },
  async () => {
    const { local, gateway } = await runYieldedTurnOnBothRoutes("error");
    expect(local.code, local.stdout + local.stderr).toBe(1);
    expect(gateway.code, gateway.stdout + gateway.stderr).toBe(1);
    expect(JSON.parse(local.stdout)).toMatchObject({ ok: false });
    expect(JSON.parse(gateway.stdout)).toMatchObject({ ok: false });
    for (const output of [local.stdout, gateway.stdout]) {
      expect(output).not.toContain("followUpPayloads");
    }
  },
);
