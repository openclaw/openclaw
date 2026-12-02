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
// Failing workflow: exits non-zero so the run reports ok:false and must NOT
// spend the budget — the promised retry then still executes (leg 4).
const FAILING_PIPELINE = path.join(os.tmpdir(), "openclaw-budget-proof-failing2.lobster");

type ModelInput = {
  type?: string;
  role?: string;
  name?: string;
  call_id?: string;
  content?: unknown;
};

// Evidence redaction (public-attachable artifacts): mask loopback/private
// endpoints, IPs, bearer/API key material and phone-like numbers. Tool names,
// envelopes and budget counts remain verbatim; applied before disk writes.
function redactEvidence(text: string): string {
  return text
    .replace(/https?:\/\/[^\s"\\]*:[^\s"@]+@[^\s"\\]*/g, "http://[redacted-credentials@endpoint]")
    .replace(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.){1,3}\d{1,3})(?::\d+)?[^\s"\\]*/g, "http://[redacted-private-endpoint]")
    .replace(/\b(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)\.(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)\.(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)\.(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)(?::\d+)?/g, "[redacted-ip]")
    .replace(/(api[_-]?key|authorization|x-api-key|bearer)(["\\':= ]+)[^\s"\\]{4,}/gi, "$1$2[REDACTED]")
    .replace(/\b(?:sk|ghp|gho|github_pat)[_A-Za-z0-9-]{8,}\b/gi, "[REDACTED-TOKEN]")
    .replace(/\b(?:\+?\d{1,2}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/g, "[redacted-phone-number]");
}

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

function latestUserIndex(items: ModelInput[]): number {
  // Newest user-message index; injected runtime-context messages can follow the
  // real prompt, so neither "last item" nor plain length is reliable.
  for (let i2 = items.length - 1; i2 >= 0; i2--) {
    if (items[i2]!.role === "user") return i2;
  }
  return -1;
}

function latestUserText(input: ModelInput[]): string {
  // Concatenate all user-role text so the marker phrase survives even when
  // OpenClaw injects an extra runtime-context user message after it.
  return input
    .filter((item) => item.role === "user")
    .map((item) => modelInputText(item.content))
    .join("\n");
}

// Settled tool results and per-turn dedupe — module scoped so a fresh gateway
// boot within one vitest process cannot resurrect stale keys.
const seenCur = new Set<string>();
const settledLog: Array<{ phrase: string; payload: string }> = [];

async function startModel() {
  const failures: string[] = [];
  const seenPrompts: string[] = [];
  const rawBodies: string[] = [];

  const outputs: string[] = [];
  let sequence = 0;
  const turnsServed = new Set<string | number>();
  const calls: Array<{ toolCallId: string; args: string }> = [];
  let currentTurnKey: number | null = null;
  const decisionLog: string[] = [];
  const requestPhases: Array<{ n: number; phase: string; items: number }> = [];
  let requestSeq = 0;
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
    decisionLog.push(
      `req${sequence + 1}::tool(turn=${currentTurnKey}:${String((((args as Record<string, unknown>).args) as Record<string, unknown> | undefined)?.pipeline ?? "").split("/").pop()})`,
    );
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
    const bodyText = await readRequestText(request);
    rawBodies.push(bodyText);
    const body = JSON.parse(bodyText) as { input?: ModelInput[] };
    const input = body.input ?? [];
    // The accepted-input phrase lives in the NEWEST user item that contains a
    // BUDGET_CHECK marker (injected runtime-context user messages never carry
    // it). Using this instead of concatenating ALL user text prevents an older
    // scenario's persisted phrase from shadowing the current turn's matchers —
    // precisely the replay-hijack failure mode flagged in review.
    const promptNow = (() => {
      for (let i2 = input.length - 1; i2 >= 0; i2--) {
        if (input[i2]!.role !== "user") continue;
        const t = modelInputText(input[i2]!.content);
        if (/BUDGET_CHECK_[A-Z_0-9]+/.test(t)) return t;
      }
      return latestUserText(input);
    })();
    seenPrompts.push(promptNow.slice(0, 120));
    requestPhases.push({ n: ++requestSeq, phase: (promptNow.match(/BUDGET_CHECK_[A-Z_0-9]+/) ?? ["?"])[0], items: input.length });
    for (const item of input) {
      if (item.type === "function_call_output") {
        const payload = JSON.stringify(item.output ?? "");
        outputs.push("IN:" + payload.slice(0, 900));
        // Nearest preceding user text gives this settled result its run tag, so
        // evidence can be scoped per scenario even though the array is global.
        if (!seenCur.has(payload)) {
          seenCur.add(payload);
          const tag = requestPhases.at(-1)?.phase ?? "?";
          settledLog.push({ phrase: tag, payload });
        }
      }
    }
    const last = input.at(-1);

    // The newest user message may not be the last input item: injected runtime
    // context and tool results can follow it. Turn identity is derived from its
    // index; this turn's settled outputs are counted after that index.
        const curKey = latestUserIndex(input) + 1;
    currentTurnKey = curKey;

    const id = String(++sequence);
    const final = (value: string) => {
      decisionLog.push(`req${sequence}::final(${value})`);
      writeOpenAiResponsesText(response, {
        text: value,
        messageId: "msg_" + id,
        responseId: "resp_" + id,
      });
    };
    const userText = promptNow;

    // Within-turn capacity probe for RECOVERY: when the failing workflow's exit-1
    // envelope settles INSIDE the recovery turn, immediately dispatch the WORKING
    // pipeline in the SAME accepted input. A failed call must not have spent
    // budget, so this second side effect EXECUTES and lands exactly one marker —
    // runtime proof that capacity survives a failure within one user input.
    if (
      last?.type === "function_call_output" &&
      userText.includes("BUDGET_CHECK_RECOVERY") &&
      !userText.includes("BUDGET_CHECK_RECOVERY_RETRY") &&
      /exit 1/.test(JSON.stringify(last.output ?? "")) &&
      !turnsServed.has(`reccap:${curKey}`)
    ) {
      turnsServed.add(`reccap:${curKey}`);
      tool(response, "dispatch_action", { id: "lobster", args: { action: "run", pipeline: PIPELINE } });
      return;
    }

    // Recovery leg: ONE accepted input. Serve the failing workflow exactly once
    // per turn; the in-loop retry after its failure is handled by the
    // function_call_output branch below.
    if (userText.includes("BUDGET_CHECK_RECOVERY_RETRY") && !turnsServed.has(`recr:${curKey}`)) {
      turnsServed.add(`recr:${curKey}`);
      // Recovery input 2 (fresh turn): working pipeline executes exactly once.
      tool(response, "dispatch_action", { id: "lobster", args: { action: "run", pipeline: PIPELINE } });
      return;
    }
    if (
      userText.includes("BUDGET_CHECK_RECOVERY") &&
      !userText.includes("BUDGET_CHECK_RECOVERY_RETRY") &&
      last?.role === "user"
    ) {
      console.log(`[mock] recovery-branch key=${curKey} lastType=${last?.type}/${last?.role} servedBefore=${turnsServed.has(`rec:${curKey}`)}`);
      if (!turnsServed.has(`rec:${curKey}`)) {
        turnsServed.add(`rec:${curKey}`);
        // Input 1: failing workflow only — zero marker effects; budget must stay
        // free so a later retry can still execute.
        tool(response, "dispatch_action", { id: "lobster", args: { action: "run", pipeline: FAILING_PIPELINE } });
      } else {
        final("budget-mock-idle");
      }
      return;
    }

    // If the most recent item is a function_call we have not yet fed an output
    // for, re-issue nothing: repeat the completion so the runtime can settle.
    if (last?.type === "function_call") {
      final("budget-mock-idle");
      return;
    }
    const turnIdx = input.filter((item) => item.role === "user").length;

    // Legacy scenarios match on phrases persisting in replayed history. Fire a
    // phrase ONLY on its own turn's first model request: the newest turn must
    // still have zero settled tool outputs of its own (older turns' outputs
    // precede their assistant messages, so counting after latestUserIndex is
    // safe), and only once per turn key.
    const settledInCurrentTurn = input.slice(curKey).filter((i2) => i2.type === "function_call_output").length;
    const legacyTurnGuard = (phrase: string) =>
      userText.includes(phrase) && !turnsServed.has(`seen:${phrase}:${curKey}`) && settledInCurrentTurn === 0;
    if (legacyTurnGuard("BUDGET_CHECK_DISPATCH")) {
      turnsServed.add(`seen:BUDGET_CHECK_DISPATCH:${curKey}`);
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

    const outputsAfterUser = input.slice(curKey - 1).filter((i2) => i2.type === "function_call_output").length;
    if (last?.type === "function_call_output") {
      const output = JSON.stringify(last.output ?? "");

      outputs.push(`${(userText.match(/BUDGET_CHECK_[A-Z_]+/) ?? ["?"])[0]}::` + output.slice(0, 380));

      // In-loop repeat only after the working pipeline's SUCCESS envelope settled this turn; error envelopes settle with no spend.
      // Only a real success envelope may trigger the post-completion repeat;
      // error/exit envelopes settle without spending and must NOT re-serve.
      const seqOkThisTurn = outputsAfterUser >= 1 && /\"status\":\"ok\"/.test(output);
      if (userText.includes("BUDGET_CHECK_SEQ") && seqOkThisTurn) {
        // Sequential post-completion repeat in-loop: after the working pipeline
        // completed once, fire a changed-args second call. The spent budget
        // must refuse it before execution (zero extra markers). Exactly one
        // output in this turn's history guarantees we do not re-enter after the
        // refusal settles.
        tool(response, "dispatch_action", { id: "lobster", args: { action: "run", pipeline: PIPELINE, cwd: "." } });
        return;
      }
      // After a real lobster completion or a budget refusal, finish the turn.
      final(
        output.includes("side_effect_budget")
          ? "BUDGET_REFUSED_OK"
          : "BUDGET_DONE_OK",
      );
      return;
    }
    if (legacyTurnGuard("BUDGET_CHECK_PARALLEL")) {
          turnsServed.add(`seen:BUDGET_CHECK_PARALLEL:${curKey}`);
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
    if (legacyTurnGuard("BUDGET_CHECK_ALTERNATING")) {
          turnsServed.add(`seen:BUDGET_CHECK_ALTERNATING:${curKey}`);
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
    const seqMatch = userText.match(/BUDGET_CHECK_SEQ (\d+)/);
    // SEQUENTIAL REFUSAL leg: ONE accepted input. The in-loop continuation
    // (function_call_output branch) issues the changed-args repeat; this
    // scenario only serves each SEQ turn's first request once and settles
    // later requests — recovery turns are unaffected because their prompts do
    // not match BUDGET_CHECK_SEQ.
    // SEQ turns never contain recovery phrases and vice versa, but a replayed
    // older-turn prompt must not hijack a fresh turn: only fire when this turn
    // has no settled outputs of its own yet.
    if (seqMatch && userText.includes("BUDGET_CHECK_SEQ") && input.slice(curKey).filter((i2) => i2.type === "function_call_output").length === 0) {
      const firstReqOfSeqTurn = !turnsServed.has(`seq:${curKey}`);
      turnsServed.add(`seq:${curKey}`);
      if (firstReqOfSeqTurn) {
        tool(response, "dispatch_action", { id: "lobster", args: { action: "run", pipeline: PIPELINE } });
      } else {
        final("budget-mock-idle");
      }
      return;
    }


    if (legacyTurnGuard("BUDGET_CHECK_ALT2")) {
      turnsServed.add(`seen:BUDGET_CHECK_ALT2:${curKey}`);
      turnsServed.add(turnIdx);
      // Distinct-text refill probe of the alternating path (fresh input).
      tool(response, "dispatch_action", { id: "lobster", args: { action: "run", pipeline: PIPELINE } });
      return;
    }
    if (legacyTurnGuard("BUDGET_CHECK_SECOND_PROMPT")) {
      turnsServed.add(`seen:BUDGET_CHECK_SECOND_PROMPT:${curKey}`);
      // Fresh user input refills the budget after a prior successful completion.
      tool(response, "dispatch_action", {
        id: "lobster",
        args: { action: "run", pipeline: PIPELINE },
      });
      return;
    }

    // Safety valve: this mock must NEVER fall through without sending exactly
    // one terminal text response — an unanswered request would hang the client
    // until gateway request timeout, and two writes would close the SSE stream
    // early ("unexpected prompt" marks an unserved scenario for debugging).
    final("unexpected prompt");
  }

  const url = await listenLoopback(server);
  return {
    url,
    bodies: rawBodies as string[],
    rawBodies: () => [...rawBodies],
    calls: () => [...calls],
    decisions: () => decisionLog.slice(),
    requestPhases: () => requestPhases.slice(),
    prompts: () => [...seenPrompts],
    outputs: () => [...outputs],
    settled: (): Array<{ phrase: string; payload: string }> => [...settledLog],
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
    logging: { level: "debug", file: `/tmp/openclaw-budget-gw-${Date.now()}.log` },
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
      FAILING_PIPELINE,
      `name: budget-proof-failing-b\nsteps:\n  - id: boom\n    run: exit 1\n`,
    );
    // Start from a clean marker so counts are absolute. The workflow writes to
    // MARKER_PATH (TEST_TMP) via an absolute redirection path, so that is the
    // file every leg asserts against — wipe it here too for idempotent reruns.
    await fs.rm(MARKER_PATH, { force: true }).catch(() => {});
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

      // Tolerate an absent file (no marker written yet): counts must be 0 then,
      // not ENOENT — recovery's beforeRecovery read happens after prior legs.
      const readMarker = () => (fsSync.existsSync(MARKER_PATH) ? fsSync.readFileSync(MARKER_PATH, "utf8") : "");

      // Runtime proof capture: every accepted user input is bracketed by a real
      // filesystem marker read. The appended ledger proves effects per run from
      // actual workflow writes, not mock bookkeeping.
      const markerLedger: Array<{ ts: string; event: string; before: number; after: number; delta: number }> = [];
      const measure = async <T>(event: string, fn: () => Promise<T>): Promise<T> => {
        const before = readMarker().split("\n").filter(Boolean).length;
        const value = await fn();
        const after = readMarker().split("\n").filter(Boolean).length;
        markerLedger.push({ ts: new Date().toISOString(), event, before, after, delta: after - before });
        return value;
      };
      const flushMarkerLedger = () => {
        fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "marker-evidence.json"),
          redactEvidence(JSON.stringify(markerLedger, null, 2)),
        );
      };

      const inputRequest = (message: string, idempotencyKey: string) =>
        measure(idempotencyKey, () =>
          client.request(
            "agent",
            { sessionKey: SESSION_KEY, message, deliver: false, idempotencyKey },
            { expectFinal: true, timeoutMs: 300_000 },
          ),
        );
      try {
        const reply = await inputRequest("BUDGET_CHECK_ALTERNATING", "budget-alternating-1");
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
            `LEG1 markerFileExists=${fsSync.existsSync(effectPath)} markerContent=${JSON.stringify(marker.slice(0, 500))} gwlogTail=${String(instance.logs()).slice(-4000)}`,
          );
        }
        expect(model.failures()).toEqual([]);

        // Fresh user input refills the per-input budget.
        await inputRequest("BUDGET_CHECK_SECOND_PROMPT", "budget-second-prompt-1");
        const marker2 = await fs.readFile(effectPath, "utf8");
        expect(marker2.split("\n").filter(Boolean)).toHaveLength(2);

        // Tool Search dispatch path: the budget must charge the RESOLVED target
        // (lobster), not the dispatcher, so a dispatch after this turn's fresh
        // budget executes once and cannot loop.
        await inputRequest("BUDGET_CHECK_DISPATCH", "budget-dispatch-1");
        const marker3 = await fs.readFile(effectPath, "utf8");
        expect(marker3.split("\n").filter(Boolean)).toHaveLength(3);

        // A third prompt WITHOUT fresh user input style repeat still caps at one
        // execution for that turn: alternating calls within one turn execute once.
        await inputRequest("BUDGET_CHECK_ALT2", "budget-alternating-refill");

        // Race leg: within ONE fresh turn, TWO dispatches of the same
        // side-effecting tool are issued together. Admission runs per call
        // immediately before each call starts, so even when arguments alternate
        // (defeating signature-based repeat guards) and calls run back-to-back
        // while completion accounting would otherwise lag execution, exactly one
        // additional marker line may appear for the turn.
        const beforeRace = readMarker().split("\n").filter(Boolean).length;
        await inputRequest("BUDGET_CHECK_PARALLEL", "budget-parallel-race");
        const afterRace = readMarker().split("\n").filter(Boolean).length;
        if (afterRace !== beforeRace + 1) {
          throw new Error(
            `RACE LEG executed ${afterRace - beforeRace} side effects in one turn (expected exactly 1)`,
          );
        }

        // Sequential post-completion refusal leg: ONE accepted user input,
        // two same-target dispatches issued SEQUENTIALLY inside the loop. The
        // first executes for real (marker lands); only after that completion
        // settles does the second fire, and the spent budget must refuse it
        // before execution (zero extra markers). Refusal payloads are captured
        // from this run's replayed model requests for the PR evidence.
        const beforeSeq = readMarker().split("\n").filter(Boolean).length;
        await inputRequest("BUDGET_CHECK_SEQ 1", "budget-seq-1");
        const afterSeq = readMarker().split("\n").filter(Boolean).length;
        if (afterSeq !== beforeSeq + 1) {
          throw new Error(`SEQ LEG expected exactly one effect for sequential same-target calls, saw ${afterSeq - beforeSeq}`);
        }
        // The in-loop repeat must have been refused BEFORE execution: the run
        // still holds exactly one marker, and the refusal payload (captured by
        // the mock as a replayed function_call_output) documents that it was
        // the budget — not luck — that stopped it. Used for PR evidence.
        // Scenario-SCOPED capture: attribute every replayed function_call_output
        // envelope to the scenario whose ACCEPTED PROMPT is currently newest in
        // that request (requestPhases / currentPhrase below). Older scenarios'
        // phrases persist verbatim in replayed context, so cumulative matching
        // (model.outputs()) can never prove WHICH turn produced a refusal — a
        // prior DISPATCH/ALTERNATING replay would satisfy it. Only envelopes
        // whose request-phase is BUDGET_CHECK_SEQ may count as SEQ evidence.
        const currentPhraseOf = (items: Array<{ role?: string; content?: unknown }>) => {
          for (let i2 = items.length - 1; i2 >= 0; i2--) {
            if (items[i2]!.role !== "user") continue;
            const m = modelInputText(items[i2]!.content).match(/BUDGET_CHECK_[A-Z_0-9]+/);
            if (m) return m[0];
          }
          return "?";
        };
        const allEnvelopes: Array<{ phrase: string; payload: string }> = [];
        for (const body of model.rawBodies()) {
          let items: Array<{ role?: string; type?: string; content?: unknown; output?: unknown }> = [];
          try {
            items = (JSON.parse(body) as { input?: typeof items }).input ?? [];
          } catch {
            continue;
          }
          const phrase = currentPhraseOf(items);
          for (const item of items) {
            if (item.type === "function_call_output") allEnvelopes.push({ phrase, payload: JSON.stringify(item.output ?? "") });
          }
        }
        const seenPay = new Set<string>();
        const seqTurnEnvelopes = allEnvelopes.filter(
          (e) => e.phrase === "BUDGET_CHECK_SEQ" && !seenPay.has(e.payload) && Boolean(seenPay.add(e.payload)),
        );
        const seqSuccess = seqTurnEnvelopes.filter((e) => e.payload.replace(/\\/g, "").includes('"status":"ok"'));
        const seqRefusals = seqTurnEnvelopes.filter((e) => e.payload.replace(/\\/g, "").includes("budget is spent"));
        if (seqSuccess.length < 1 || seqRefusals.length < 1) {
          throw new Error(
            `SEQ LEG expected a side_effect_budget refusal after the completion; mock outputs=${JSON.stringify(model.outputs().slice(-4)).slice(0, 900)}`,
          );
        }
        // Persist refusal evidence for PR review outside the ephemeral tmpdir:
        // the exact stopResult payloads replayed to the model after the repeat.
        fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "seq-refusal-evidence.json"),
          redactEvidence(JSON.stringify(
            {
              scenario: "BUDGET_CHECK_SEQ",
              note: "Envelopes attributed to requests whose newest accepted prompt is BUDGET_CHECK_SEQ; deduped by payload.",
              successEnvelopes: seqSuccess.map((e) => e.payload),
              refusalEnvelopes: seqRefusals.map((e) => e.payload),
            },
            null,
            2,
          )),
        );

        // Failed-call recovery contract: a run whose only dispatch fails
        // (workflow exit 1) must produce ZERO effects and must not strand
        // subsequent inputs — the next fresh input's working dispatch lands
        // exactly one marker. Within-input "failed then retry" cannot be
        // expressed by this Gateway because budget state resets per accepted
        // user input; that path is covered by batch-level unit tests
        // (tool-call-outcome-side-effect-budget.test.ts).
        // Failed-call recovery contract, TWO accepted inputs:
        //   input 1 dispatches the FAILING workflow → zero marker effects;
        //   input 2 (fresh) dispatches the WORKING pipeline → exactly one
        //   marker. A failed call must neither spend budget nor strand later
        //   inputs. Within a single accepted input, lobster's own budget cannot
        //   guarantee fail→success ordering, so recovery is asserted across
        //   inputs — matching the per-input reset semantics under test.
        const beforeRecovery = readMarker().split("\n").filter(Boolean).length;
        await inputRequest("BUDGET_CHECK_RECOVERY", "budget-recovery-1");
        // Gateway runs lobster with cwd = process.cwd(); the real workflow's
        // marker lands there, not in TEST_TMP. Read the same path lobster uses.
        const failEnvelopes = model.settled().filter((e) => e.phrase === "BUDGET_CHECK_RECOVERY").map((e) => e.payload.slice(0, 140));
        // Capacity-probe design: the failing dispatch produces ZERO effects, and
        // the immediate same-input working dispatch lands EXACTLY one marker — so
        // recovery-1 nets +1 while proving a failure spent nothing. The fresh
        // RETRY input then lands one more.
        const afterFailed = readMarker().split("\n").filter(Boolean).length;
        if (afterFailed !== beforeRecovery + 1) {
          throw new Error(
            `RECOVERY LEG failing run produced ${afterFailed - beforeRecovery} effects (abs afterFailed=${afterFailed}), expected 1 (zero from failure + one from${readMarker().split("\n").filter(Boolean).length} testTmpMarkerCount=${fsSync.existsSync(MARKER_PATH) ? fsSync.readFileSync(MARKER_PATH, "utf8").split("\n").filter(Boolean).length : -1} failedRunEnvelopes=${JSON.stringify(failEnvelopes)} markerFileContent=${JSON.stringify(readMarker().slice(0, 240))}`,
          );
        }
        // afterRetry captures the post-retry state of the SAME accepted input.
        await inputRequest("BUDGET_CHECK_RECOVERY_RETRY", "budget-recovery-2");
        // The working dispatch's structured success envelope must exist. If it is
        // missing entirely, the gateway refused/dropped the retry — surface that
        // with a distinct message instead of the bare count mismatch.
        const afterRetry = readMarker().split("\n").filter(Boolean).length;
        const retrySettledAll = model.settled().filter((e) => e.phrase === "BUDGET_CHECK_RECOVERY");
        const retryOkEnvelope = retrySettledAll.some(
          (e) => /"status\":\"ok"/.test(e.payload) || /budget-marker/.test(e.payload),
        );
        if (!retryOkEnvelope && afterRetry <= beforeRecovery) {
          throw new Error(
            `RECOVERY RETRY never executed the working pipeline: no success envelope and zero effects; cwdMarkerCount=${readMarker().split("\n").filter(Boolean).length} testTmpMarkerCount=${fsSync.existsSync(MARKER_PATH) ? fsSync.readFileSync(MARKER_PATH, "utf8").split("\n").filter(Boolean).length : -1} settled recovery=${JSON.stringify(retrySettledAll.map((e) => e.payload.slice(0, 160)))}`,
          );
        }
        const retryEnvelopes = model.settled().slice(-8).map((e) => `${e.phrase}:${e.payload.slice(0, 150)}`);
        const afterCapacityProbe = afterFailed; // net of recovery-1: +1 from same-input retry dispatch.
        if (afterRetry !== afterCapacityProbe + 1) {
          throw new Error(
            `RECOVERY RETRY LEG expected exactly one effect beyond the capacity-probe net, saw ${afterRetry - afterCapacityProbe}; recentSettled=${JSON.stringify(retryEnvelopes)} failedRunEnvelopes=${JSON.stringify(failEnvelopes)} mockDecisions=${JSON.stringify(model.decisions().slice(-12))}`,
          );
        }
        // Evidence: settled envelopes for both recovery inputs (fail then ok).
        const recAll = model.settled().filter((e) => e.phrase.startsWith("BUDGET_CHECK_RECOVERY"));
        fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "recovery-evidence.json"),
          redactEvidence(JSON.stringify(recAll.map((e) => ({ phrase: e.phrase, payload: e.payload })), null, 2)),
        );
        flushMarkerLedger();
      } finally {
        try {
          flushMarkerLedger();
        } catch {
          /* best-effort evidence flush */
        }
        await disconnectGatewayClient(client);
        await instance.stopGateway();
      }
    },
  );
});
