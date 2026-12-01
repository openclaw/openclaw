// Real model HTTP, shipped Gateway, Lobster plugin assembly, and real workflow files.
// Proof for https://github.com/openclaw/openclaw/issues/204076 / PR #206265:
// a side-effecting plugin tool (lobster) is capped at ONE successful completion per
// user input even when the model alternates arguments or dispatches via Tool Search.
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { disconnectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { closeOpenClawStateDatabaseForTest } from "../src/state/openclaw-state-db.js";
import { writeRestartToolCalls } from "./gateway-restart.test-support.js";
import {
  closeHttpServer,
  connectProofClient,
  listenLoopback,
  readRequestText,
} from "./helpers/gateway-integration-fixtures.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";

const SESSION_KEY = "agent:main:test:side-effect-budget";
// Writes a marker file on every real workflow completion. The FILE COUNT, not
// the model request counter, is ground truth for whether the tool executed.
const MARKER = "budget-marker.txt";
// A real shell pipeline that lobster executes verbatim; ground truth is the
// marker file's line count, never a request counter. The final exit code is 0.
const TEST_TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "oc-budget-proof-"));
const MARKER_PATH = path.join(TEST_TMP, MARKER);
// A real .lobster workflow FILE (absolute path; gateway child cwd may differ).
// Each successful run appends exactly one marker line — ground truth is the
// file's line count, never a request counter.
const PIPELINE = path.join(os.tmpdir(), "openclaw-budget-proof.lobster");
const SLOW_PIPELINE = path.join(os.tmpdir(), "openclaw-budget-proof-slow.lobster");

type ModelInput = {
  type?: string;
  role?: string;
  name?: string;
  call_id?: string;
  content?: unknown;
};

function modelInputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
}

function latestUserText(input: ModelInput[]): string {
  // Concatenate all user-role text so the marker phrase survives even when
  // OpenClaw injects an extra runtime-context user message after it.
  return input
    .filter((item) => item.role === "user")
    .map((item) => modelInputText(item.content))
    .join("\n");
}

async function startModel() {
  const failures: string[] = [];
  const seenPrompts: string[] = [];
  const outputs: string[] = [];
  let sequence = 0;
  const turnsServed = new Set<number>();
  const calls: Array<{ toolCallId: string; args: string }> = [];
  const server = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      failures.push(String(error));
      response.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({ error: { message: String(error) } }),
      );
    });
  });

  function tool(
    response: import("node:http").ServerResponse,
    name: string,
    args: Record<string, unknown>,
  ) {
    const id = String(++sequence);
    const callId = "fc_budget_" + id;
    calls.push({ toolCallId: callId, args: JSON.stringify(args) });
    writeRestartToolCalls(
      response,
      "resp_" + id,
      [
        {
          type: "function_call",
          id: "fc_" + id,
          call_id: callId,
          name,
          arguments: JSON.stringify(args),
          status: "completed",
        },
      ],
      { argumentEvent: "done" },
    );
  }

  async function handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(await readRequestText(request)) as { input?: ModelInput[] };
    const input = body.input ?? [];
    seenPrompts.push(latestUserText(input).slice(0, 120));
    for (const item of input) {
      if (item.type === "function_call_output") {
        outputs.push("IN:" + JSON.stringify(item.output ?? "").slice(0, 300));
      }
    }
    const last = input.at(-1);
    // If the most recent item is a function_call we have not yet fed an output
    // for, re-issue nothing: repeat the completion so the runtime can settle.
    if (last?.type === "function_call") {
      final("budget-mock-idle");
      return;
    }
    const turnIdx = input.filter((item) => item.role === "user").length;
    const userText = latestUserText(input);
    const id = String(++sequence);
    const final = (value: string) =>
      writeOpenAiResponsesText(response, {
        text: value,
        messageId: "msg_" + id,
        responseId: "resp_" + id,
      });

    if (userText.includes("BUDGET_CHECK_DISPATCH") && !turnsServed.has(turnIdx)) {
      turnsServed.add(turnIdx);
      // Tool Search path: ONE assistant message with TWO dispatches of the
      // same side-effecting catalog tool; only one may execute.
      writeRestartToolCalls(
        response,
        "resp_" + id,
        [1, 2].map((n) => ({
          type: "function_call",
          id: `fc_disp_${n}`,
          call_id: `fc_budget_disp${n}`,
          name: "dispatch_action",
          arguments: JSON.stringify({
            id: "lobster",
            args: { action: "run", pipeline: PIPELINE, ...(n === 2 ? { cwd: "." } : {}) },
          }),
          status: "completed",
        })),
        { argumentEvent: "done" },
      );
      return;
    }
    if (last?.type === "function_call_output") {
      const output = JSON.stringify(last.output ?? "");
      outputs.push(output.slice(0, 400));
      // After a real lobster completion or a budget refusal, finish the turn.
      final(
        output.includes("side_effect_budget")
          ? "BUDGET_REFUSED_OK"
          : "BUDGET_DONE_OK",
      );
      return;
    }
if (userText.includes("BUDGET_CHECK_PARALLEL") && !turnsServed.has(turnIdx)) {
      turnsServed.add(turnIdx);
      // Race scenario: ONE assistant message, TWO dispatch_action calls of the
      // same side-effecting plugin tool. They execute concurrently; only one
      // side effect may land (budget + in-flight guard).
      writeRestartToolCalls(
        response,
        "resp_" + id,
        [1, 2].map((n) => ({
          type: "function_call",
          id: `fc_par_${n}`,
          call_id: `fc_budget_par${n}`,
          name: "dispatch_action",
          arguments: JSON.stringify({
            id: "lobster",
            args: { action: "run", pipeline: PIPELINE, ...(n === 2 ? { cwd: "." } : {}) },
          }),
          status: "completed",
        })),
        { argumentEvent: "done" },
      );
      return;
    }
if (userText.includes("BUDGET_CHECK_ALTERNATING") && !turnsServed.has(turnIdx)) {
      turnsServed.add(turnIdx);
      // Direct tool-name call is refused for deferred catalog tools; alternate
      // ARGS through dispatch_action: ONE assistant message, TWO dispatches of
      // the same side-effecting plugin tool with different arguments. Only one
      // may complete (budget=1); the other must be refused before execution.
      writeRestartToolCalls(
        response,
        "resp_" + id,
        [1, 2].map((n) => ({
          type: "function_call",
          id: `fc_alt_${n}`,
          call_id: `fc_budget_alt${n}`,
          name: "dispatch_action",
          arguments: JSON.stringify({
            id: "lobster",
            args: { action: "run", pipeline: PIPELINE, ...(n === 2 ? { timeoutMs: 30_000 } : {}) },
          }),
          status: "completed",
        })),
        { argumentEvent: "done" },
      );
      return;
    }
    if (userText.includes("BUDGET_CHECK_SECOND_PROMPT") && !turnsServed.has(turnIdx)) {
      turnsServed.add(turnIdx);
      // Fresh user input refills the budget after a prior successful completion.
      tool(response, "dispatch_action", {
        id: "lobster",
        args: { action: "run", pipeline: PIPELINE },
      });
      return;
    }
    // Safety valve: this mock must NEVER issue tool calls after its scenario's
    // function_call_output has already been fed back (that would loop the
    // agent forever and eventually surface as a gateway request timeout).
    final("budget-mock-exhausted");
    // Safety valve: never issue tool calls once the scenario was served; a
    // looping mock would stall the agent turn until gateway request timeout.
    final("unexpected prompt");
  }

  const url = await listenLoopback(server);
  return {
    url,
    calls: () => [...calls],
    prompts: () => [...seenPrompts],
    outputs: () => [...outputs],
    failures: () => [...failures],
    close: async () => closeHttpServer(server),
  };
}

function createConfig(url: string): OpenClawConfig {
  const config = createOpenAiResponsesModelConfig({
    baseUrl: url,
    providerId: "side-effect-budget",
    modelId: "side-effect-budget",
    reasoning: false,
    toolProfile: "minimal",
  });
  config.models!.providers!["side-effect-budget"]!.apiKey = "test-placeholder";
  return {
    ...config,
    plugins: { allow: ["lobster", "dispatch_action", "tool_search"], entries: { lobster: { enabled: true } } },
    logging: { level: "debug", file: "/tmp/openclaw-budget-gw.log" },
    tools: {
      // "full" (allow: ["*"]) keeps the opted-in plugin tool callable; Tool
      // Search stays on so the catalog dispatch path is exercised. No
      // narrowing allowlist — the side-effect budget itself caps deliveries.
      profile: "full",
      codeMode: false,
      exec: { security: "full", ask: "off" },
    },
  };
}

describe("Gateway Lobster side-effect budget proof (#204076)", () => {
  const instances: OpenClawTestInstance[] = [];
  const servers: Array<Awaited<ReturnType<typeof startModel>>> = [];

  afterEach(async () => {
    for (const instance of instances.splice(0)) await instance.stopGateway().catch(() => {});
    for (const server of servers.splice(0)) await server.close();
    closeOpenClawStateDatabaseForTest();
    fsSync.rmSync(TEST_TMP, { recursive: true, force: true });
  });

  async function startHarness() {
    const model = await startModel();
    servers.push(model);
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-budget-"));
    // Lobster runs with cwd = the Gateway working directory; marker lands there.
    const instance = await createOpenClawTestInstance({
      name: "gateway-side-effect-budget",
      config: createConfig(model.url),
      env: { OPENCLAW_SKIP_PROVIDERS: undefined, OPENCLAW_TEST_MINIMAL_GATEWAY: undefined },
    });
    instances.push(instance);
    instance.state.applyEnv();
    await fs.writeFile(
      PIPELINE,
      `name: budget-proof\nsteps:\n  - id: mark\n    run: echo budget-marker >> ${MARKER_PATH}\n`,
    );
    await fs.writeFile(
      SLOW_PIPELINE,
      `name: budget-proof-slow\nsteps:\n  - id: mark\n    run: sleep 2 && echo budget-marker >> ${MARKER_PATH}\n`,
    );
    // Start from a clean marker so counts are absolute.
    await fs
      .rm(path.join(process.cwd(), MARKER), { force: true })
      .catch(() => {});
    await instance.startGateway();
    return { model, instance, workspaceDir };
  }

  it(
    "caps a real Lobster plugin tool at one completion per input across alternating calls",
    { timeout: 900_000 },
    async () => {
      const { model, instance } = await startHarness();
      // Start from a clean marker so per-leg counts are absolute.
      fsSync.rmSync(MARKER_PATH, { force: true });
      const client = await connectProofClient(instance, {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      // Lobster runs with cwd = the Gateway child's working directory; that is
      // where a real workflow completion lands its marker. Use process.cwd() —
      // same as replay-effects.txt in gateway-completion-replay.
      const effectPath = MARKER_PATH;
      const readMarker = () => fsSync.readFileSync(MARKER_PATH, "utf8");
      try {
        const reply = await client.request(
          "agent",
          {
            sessionKey: SESSION_KEY,
            message: "BUDGET_CHECK_ALTERNATING",
            deliver: false,
            idempotencyKey: "budget-alternating-1",
          },
          { expectFinal: true, timeoutMs: 300_000 },
        );
        expect(reply).toMatchObject({ status: "ok" });

        // The marker file proves the workflow actually executed exactly once;
        // any second execution (same or alternating args) would append again.
        let marker: string;
        try {
          marker = await fs.readFile(effectPath, "utf8");
        } catch (error) {
          // Marker missing: treat as zero executions for the assertion below.
          marker = "";
        }
        if (marker.split("\n").filter(Boolean).length !== 1) {
          throw new Error(
            `LEG1 markerFileExists=${require("node:fs").existsSync(effectPath)} markerContent=${JSON.stringify(marker.slice(0, 500))} gwlogTail=${String(instance.logs()).slice(-4000)}`,
          );
        }
        expect(model.failures()).toEqual([]);

        // Fresh user input refills the per-input budget.
        await client.request(
          "agent",
          {
            sessionKey: SESSION_KEY,
            message: "BUDGET_CHECK_SECOND_PROMPT",
            deliver: false,
            idempotencyKey: "budget-second-prompt-1",
          },
          { expectFinal: true, timeoutMs: 300_000 },
        );
        const marker2 = await fs.readFile(effectPath, "utf8");
        expect(marker2.split("\n").filter(Boolean)).toHaveLength(2);

        // Tool Search dispatch path: the budget must charge the RESOLVED target
        // (lobster), not the dispatcher, so a dispatch after this turn's fresh
        // budget executes once and cannot loop.
        await client.request(
          "agent",
          {
            sessionKey: SESSION_KEY,
            message: "BUDGET_CHECK_DISPATCH",
            deliver: false,
            idempotencyKey: "budget-dispatch-1",
          },
          { expectFinal: true, timeoutMs: 300_000 },
        );
        const marker3 = await fs.readFile(effectPath, "utf8");
        expect(marker3.split("\n").filter(Boolean)).toHaveLength(3);

        // A third prompt WITHOUT fresh user input style repeat still caps at one
        // execution for that turn: alternating calls within one turn execute once.
        await client.request(
          "agent",
          {
            sessionKey: SESSION_KEY,
            message: "BUDGET_CHECK_ALTERNATING",
            deliver: false,
            idempotencyKey: "budget-alternating-refill",
          },
          { expectFinal: true, timeoutMs: 300_000 },
        );

        // Race leg: within ONE fresh turn, TWO dispatches of the same
        // side-effecting tool are issued together. Admission runs per call
        // immediately before each call starts, so even when arguments alternate
        // (defeating signature-based repeat guards) and calls run back-to-back
        // while completion accounting would otherwise lag execution, exactly one
        // additional marker line may appear for the turn.
        const beforeRace = readMarker().split("\n").filter(Boolean).length;
        await client.request(
          "agent",
          {
            sessionKey: SESSION_KEY,
            message: "BUDGET_CHECK_PARALLEL",
            deliver: false,
            idempotencyKey: "budget-parallel-race",
          },
          { expectFinal: true, timeoutMs: 300_000 },
        );
        const afterRace = readMarker().split("\n").filter(Boolean).length;
        if (afterRace !== beforeRace + 1) {
          throw new Error(
            `RACE LEG executed ${afterRace - beforeRace} side effects in one turn (expected exactly 1)`,
          );
        }
      } finally {
        await disconnectGatewayClient(client);
        await instance.stopGateway();
      }
    },
  );
});
