import fsSync from "node:fs";
// Real model HTTP, shipped Gateway, Lobster plugin assembly, and real workflow files.
// Proof for https://github.com/openclaw/openclaw/issues/204076 / PR #206265:
// a side-effecting plugin tool (lobster) is capped at ONE successful completion per
// user input even when the model alternates arguments or dispatches via Tool Search.
import fs from "node:fs/promises";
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
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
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
  /** Wire field on function_call_output items; declared so the root test TS lane compiles. */
  output?: unknown;
};

// Evidence redaction (public-attachable artifacts): mask loopback/private
// endpoints, IPs, bearer/API key material and phone-like numbers. Tool names,
// envelopes and budget counts remain verbatim; applied before disk writes.
function redactEvidence(text: string): string {
  return (
    text
      .replace(/https?:\/\/[^\s"\\]*:[^\s"@]+@[^\s"\\]*/g, "http://[redacted-credentials@endpoint]")
      .replace(
        /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.){1,3}\d{1,3})(?::\d+)?[^\s"\\]*/g,
        "http://[redacted-private-endpoint]",
      )
      .replace(
        /\b(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)\.(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)\.(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)\.(?:25[0-5]|(2[0-4]|1\d|[1-9])?\d)(?::\d+)?/g,
        "[redacted-ip]",
      )
      .replace(
        /(api[_-]?key|authorization|x-api-key|bearer)(["\\':= ]+)[^\s"\\]{4,}/gi,
        "$1$2[REDACTED]",
      )
      .replace(/\b(?:sk|ghp|gho|github_pat)[_A-Za-z0-9-]{8,}\b/gi, "[REDACTED-TOKEN]")
      // Phone-ish runs only: an international prefix (+) or 10-15 bare digits; a
      // generic N-sep-N-sep-N pattern would also match counts and timestamps.
      .replace(/\+\d[\d(). -]{6,20}\d/g, "[redacted-phone-number]")
      .replace(/\b\d{10,15}\b/g, "[redacted-phone-number]")
  );
}

function modelInputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
}

// Two envelope shapes settle on the wire: successful dispatches are
// {tool, result:{content:[{text}]}} where content text carries workflow JSON
// with `status`; hard failures (workflow command exit != 0) surface as a FLAT
// transport envelope {status:"error", tool, error} with no result.content. Both
// must be classified: "ok" only for the successful workflow shape; any other
// parseable status string ("error") is a non-ok declared outcome; null = text
// refusal or unparseable.
function settledWorkflowStatus(outputItem: unknown): string | null {
  // Envelope: { tool, result: { content: [{ type: "text", text: JSON }, ...] } }.
  // The settled item carries the transport envelope directly:
  // { tool, result: { content: [{ type: "text", text }] } }. Inside `text` is
  // either a stringified Lobster workflow result ({ ok, status, ... }) or free
  // text (e.g. refusal "Not executed: …") which has no parseable status.
  let env: unknown = outputItem;
  // The settled item's `output` is often a JSON *string* of the transport
  // envelope (see correlated wire dumps); unwrap one layer before reading.
  if (typeof env === "string") {
    try {
      env = JSON.parse(env) as unknown;
    } catch {
      return null;
    }
  }
  // Flat transport failure envelope first: {status:"error", tool, error} — a
  // failed dispatch never reaches the content parsing below.
  const flatStatus = (env as { status?: unknown })?.status;
  if (typeof flatStatus === "string") return flatStatus;
  const result = (env as { result?: unknown })?.result as
    | { content?: Array<{ text?: unknown }> }
    | undefined;
  for (const c of result?.content ?? []) {
    if (typeof c?.text !== "string") continue;
    try {
      const parsed = JSON.parse(c.text) as { status?: unknown };
      if (typeof parsed.status === "string") return parsed.status;
    } catch {
      /* free-text part (refusal wording, etc.) — no workflow status here */
    }
  }
  return null;
}

// Parse one replayed wire envelope ({ tool, result: { content[], terminate } },
// optionally double-encoded) and report what it proves. Ground truth for the
// SEQ leg: exactly one call settles with workflow status:"ok" and a different
// distinct call settles with refusal wording ("Not executed").
function seqEnvelopeFacts(output: unknown): { success: boolean; refusal: boolean } {
  let inner: unknown = output;
  try {
    const outer = JSON.parse(output as string) as unknown;
    inner = typeof outer === "string" ? JSON.parse(outer) : outer;
  } catch {
    /* not JSON — fall through to raw text scan */
  }
  // Upstream now settles a dispatch with the TARGET's own blocks in place of the
  // legacy `{tool, result}` envelope: `output` may be the workflow JSON string or
  // the bare refusal text directly. Accept both shapes: read `result.content`
  // when present, otherwise treat the unwrapped value itself as the text.
  const env = (inner ?? {}) as {
    result?: { content?: Array<{ text?: unknown }>; terminate?: boolean };
    status?: unknown;
  };
  const directText =
    typeof inner === "string" ? inner : typeof output === "string" ? output : undefined;
  const texts = (env.result?.content ?? []).map((c) => (typeof c?.text === "string" ? c.text : ""));
  if (texts.length === 0 && directText !== undefined) texts.push(directText);
  const success = texts.some((t) => {
    try {
      return (JSON.parse(t) as { status?: unknown }).status === "ok";
    } catch {
      return false;
    }
  });
  const refusal = env.result?.terminate !== true && texts.some((t) => t.includes("Not executed"));
  return { success, refusal };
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

function fsSyncExists(p: string): number {
  try {
    return fsSync.readFileSync(p, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/**
 * Emit a Responses stream whose function_call item is TRUNCATED mid-arguments and
 * terminated by `response.incomplete` with `incomplete_details.reason=max_output_tokens`
 * (plus one text delta before it, so the partial assistant output is genuinely cut).
 * The OpenClaw Responses transport classifies this as stopReason "error" with code
 * `incomplete_tool_call` and an `openai_responses_terminal` diagnostic whose eventType
 * is response.incomplete / stopReason length / incompleteReason max_output_tokens —
 * exactly the predicate that drives attempt-recovery's output-limit unsettled-tail
 * internal continuation (#204076 revision-7 P1 real behavior proof). The tool must NOT
 * execute: there is no completed function_call item to settle.
 */
function writeIncompleteToolCallStream(
  response: import("node:http").ServerResponse,
  params: { responseId: string; itemId: string; callId: string; name: string; partialArgs: string },
) {
  const item = {
    type: "function_call",
    id: params.itemId,
    call_id: params.callId,
    name: params.name,
    arguments: params.partialArgs,
    // Truncated call never reaches "completed"; the transport must detect the cut-off.
    status: "in_progress",
  };
  writeOpenAiResponsesSse(response, [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        type: "message",
        id: `msg_part_${params.responseId}`,
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      item_id: `msg_part_${params.responseId}`,
      output_index: 0,
      content_index: 0,
      delta: "Running the budgeted job now with ",
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        id: `msg_part_${params.responseId}`,
        role: "assistant",
        status: "in_progress",
        content: [
          { type: "output_text", text: "Running the budgeted job now with ", annotations: [] },
        ],
      },
    },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { ...item, arguments: "" },
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 1,
      item_id: params.itemId,
      delta: params.partialArgs,
    },
    // No response.output_item.done for the tool call, and NO completed event:
    // the stream terminates as incomplete — the provider ran out of output budget.
    {
      type: "response.incomplete",
      response: {
        id: params.responseId,
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
        usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
      },
    },
  ] as Array<Record<string, unknown>>);
}

// Settled tool results and per-turn dedupe — module scoped so a fresh gateway
// boot within one vitest process cannot resurrect stale keys.
const seenCur = new Set<string>();
// SEQ legs need refusal evidence scoped to ONE accepted input. Every model
// request carries the client runId on its body, so track issued call ids and
// settled refusals per runId: the in-loop gate never re-issues after a refusal
// (two refused repeats would double-execute), and the assertion reads exactly
// the SEQ run's evidence — an earlier leg's refusal cannot satisfy it.
// Call ids that settled with a refusal ("Not executed") — module scoped like
// seenCur. Leg isolation comes from SCENARIO PHRASES (every accepted input is
// a distinct BUDGET_CHECK_* marker) plus per-turn issued-call-id tracking, not
// from these sets alone: ALT/DISP/PAR refusals land here too and the SEQ gate
// checks ONLY calls this turn issued.
const seqRefusedCallIds = new Set<string>();
// Call ids that settled with a real workflow success envelope (same scope note).
const seqSuccessCallIds = new Set<string>();
// Phrases whose turn produced at least one settled budget refusal envelope.
const seqRefusedPhrases = new Set<string>();
// LATEREPLY leg phase machine; single accepted input, so a global suffices.
let latereplyPhase: "idle" | "first" | "repeat" | "done" = "idle";
// RECOVERYPART leg (revision-8): provider truncation → internal recovery continuation.
// Module-scoped phase like latereplyPhase because injected runtime-context user items
// can shift curKey mid-turn. Leg-local trackers (call ids, marker bracket) are written
// from the model server into this object so assertion-side code reads exact per-run data
// without depending on module state that could leak across tests.
let partPhase: "idle" | "truncated" | "afterRecovery" | "done" = "idle";
const partRun: {
  issuedCallIds: string[];
  preCallId: string;
  refusalSeenAtIssue: boolean;
  markerAtTruncation: number | null;
} = { issuedCallIds: [], preCallId: "", refusalSeenAtIssue: false, markerAtTruncation: null };
const settledLog: Array<{ phrase: string; payload: string }> = [];

async function startModel() {
  const failures: string[] = [];
  const seenPrompts: string[] = [];
  const rawBodies: string[] = [];

  const outputs: string[] = [];
  const turnsServed = new Set<string | number>();
  const calls: Array<{ toolCallId: string; args: string }> = [];
  let currentTurnKey: number | null = null;
  const decisionLog: string[] = [];
  const requestPhases: Array<{ n: number; phase: string; items: number }> = [];
  let requestSeq = 0;
  // Number of the request currently being handled — updated synchronously at the
  // top of handle() before any await, so tool()/final() logs share one number.
  let currentReqNo = 0;
  const server = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      failures.push(String(error));
      response
        .writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: String(error) } }));
    });
  });

  function tool(
    response: import("node:http").ServerResponse,
    name: string,
    args: Record<string, unknown>,
  ) {
    // currentReqNo is set at the top of every handle() call; reading it here (not
    // requestSeq directly) keeps phrase/tool/final logs identical even if an await
    // is introduced later.
    decisionLog.push(
      `req${currentReqNo}::tool(turn=${currentTurnKey}:${String(
        ((args as Record<string, unknown>).args as Record<string, unknown> | undefined)?.pipeline ??
          "",
      )
        .split("/")
        .pop()})`,
    );
    // currentReqNo (set synchronously at the top of handle()) — not requestSeq —
    // so resp_${id} and call_id stay bound to the request that issued them.
    const id = String(currentReqNo);
    const callId = `fc_budget_${id}_${calls.length}`;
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

  async function handle(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ) {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    const bodyText = await readRequestText(request);
    rawBodies.push(bodyText);
    const body = JSON.parse(bodyText) as { input?: ModelInput[] };
    const input = body.input ?? [];
    // One sequence number per HTTP request — incremented ONCE here and read
    // everywhere (phrase log, phase ledger, ids).
    const reqNo = ++requestSeq;
    currentReqNo = reqNo;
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
    if (promptNow.includes("BUDGET_CHECK"))
      decisionLog.push(
        `req${reqNo}::phrase(${(promptNow.match(/BUDGET_CHECK_[A-Z_0-9]+/g) ?? []).join("+")}) items=${input.length}`,
      );
    requestPhases.push({
      n: reqNo,
      phase: (promptNow.match(/BUDGET_CHECK_[A-Z_0-9]+/) ?? ["?"])[0],
      items: input.length,
    });

    // Hoisted before every serve branch: last item (often a settled result) and
    // turn identity must be available to ALL handlers.
    const last = input.at(-1);
    const curKey = latestUserIndex(input) + 1;
    currentTurnKey = curKey;
    // Turn progress + accepted-turn phrase computed BEFORE any serve branch so
    // every handler sees consistent state (hoisted from a later position that
    // several earlier branches referenced too soon).
    const settledInCurrentTurn = input
      .slice(curKey)
      .filter((i2) => i2.type === "function_call_output").length;
    for (let idx = 0; idx < input.length; idx++) {
      const item = input[idx]!;
      if (item.type === "function_call_output") {
        const payload = JSON.stringify(item.output ?? "");
        outputs.push("IN:" + payload.slice(0, 900));
        // Dedupe by CALL ID, not payload: Lobster's success envelope has no
        // run-unique field, so a capacity-probe envelope and a later retry's are
        // byte-identical — payload-keyed dedupe would silently drop the retry.
        if (item.type === "function_call_output" && seqEnvelopeFacts(item.output).refusal) {
          // Refusals settle inside the turn that dispatched them; record by the
          // accepted phrase so assertion-side scoping never crosses scenarios.
          const m = promptNow.match(/BUDGET_CHECK_[A-Z_0-9]+/);
          if (m) seqRefusedPhrases.add(m[0]);
        }
        if (item.call_id && !seenCur.has(item.call_id)) {
          const facts = seqEnvelopeFacts(item.output);
          if (facts.success) seqSuccessCallIds.add(item.call_id);
          if (facts.refusal) seqRefusedCallIds.add(item.call_id);
          seenCur.add(item.call_id);
          let tag = "?";
          for (let back = idx - 1; back >= 0; back--) {
            if (input[back]!.role !== "user") continue;
            const m = modelInputText(input[back]!.content).match(/BUDGET_CHECK_[A-Z_0-9]+/);
            if (m) {
              tag = m[0];
              break;
            }
          }
          settledLog.push({ phrase: tag, payload });
        }
      }
    }

    // The newest user message may not be the last input item: injected runtime
    // context and tool results can follow it. Turn identity is derived from its
    // index; this turn's settled outputs are counted after that index.

    const id = String(reqNo);
    const final = (value: string) => {
      decisionLog.push(`req${reqNo}::final(${value})`);
      writeOpenAiResponsesText(response, {
        text: value,
        messageId: "msg_" + id,
        responseId: "resp_" + id,
      });
    };
    const userText = promptNow;
    // Outputs settled within the CURRENT accepted turn (after its latest user
    // item) — hoisted so every handler can gate on turn progress.
    const turnIdx = input.filter((item) => item.role === "user").length;

    // SEQUENTIAL REFUSAL leg: ONE accepted input owning its whole turn. The two
    // same-target dispatches ride ONE assistant message; issuing the repeat on
    // a later in-loop model request was tried and rejected — post-settlement
    // replays cannot be trusted to re-observe an earlier refusal, so the batch
    // form is the deterministic proof vehicle.
    const seqMatch = userText.match(/BUDGET_CHECK_SEQ( |$)/);
    if (seqMatch && last?.type !== "function_call_output") {
      // SEQUENTIAL REFUSAL leg, ONE accepted input: a single assistant message
      // carries TWO dispatch_action calls of the same side-effecting tool. The
      // gateway executes them back-to-back in loop order; the first spends the
      // budget and the second must be refused BEFORE execution with the real
      // stopResult ("Not executed: …"). Issuing the repeat as a second in-loop
      // model turn was tried and made the leg non-deterministic (the model
      // request after a settled refusal replayed pre-refusal history, so the
      // refusal could never be observed again), so the batch form stands.
      // req${reqNo} note: gateway replays post-settlement requests before this
      // handler always sees two settled envelopes (items grew by 4), so the
      // termination branch must accept settledInCurrentTurn >= 1, not === 2.
      const seqTurnKey = `seen:BUDGET_CHECK_SEQ:${curKey}`;
      if (!turnsServed.has(seqTurnKey)) {
        turnsServed.add(seqTurnKey);
        decisionLog.push(`req${reqNo}::seqBatch work→work same target`);
        // Post-completion refusal in ONE accepted input: TWO working dispatches
        // of the same side-effecting target. The first spends the budget and
        // executes (+1 marker). The second MUST be refused before execution by
        // the spent budget (zero extra markers) with the real stopResult text —
        // captured on the wire as fc_budget_seq2's envelope.
        writeRestartToolCalls(
          response,
          "resp_" + id,
          [1, 2].map((n) => ({
            type: "function_call",
            id: `fc_seq_${n}`,
            call_id: `fc_budget_seq${n}`,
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
      // Post-batch request (settled envelopes replayed): terminate the run with
      // a text response so the accepted input completes. settledInCurrentTurn
      // counts envelopes after curKey — batch results are present on every
      // post-settlement request, so any positive count terminates here.
      final("BUDGET_REFUSED_OK");
      return;
    }

    if (userText.includes("BUDGET_CHECK_RECOVERY_RETRY")) {
      const recRetryKey = `recr:${curKey}`;
      if (!turnsServed.has(recRetryKey)) {
        turnsServed.add(recRetryKey);
        decisionLog.push(`req${reqNo}::retry working dispatch`);
        // Recovery retry input (fresh turn): the working pipeline executes
        // exactly once. Combined with recovery-1's zero-spend proof (failing
        // call lands no marker and does NOT charge budget), this is the
        // reviewer-requested behavioural evidence for non-delivery semantics.
        writeRestartToolCalls(
          response,
          "resp_" + id,
          [
            {
              type: "function_call",
              id: "fc_recry_w",
              call_id: "fc_budget_recry_work",
              name: "dispatch_action",
              arguments: JSON.stringify({
                id: "lobster",
                args: { action: "run", pipeline: PIPELINE },
              }),
              status: "completed",
            },
          ],
          { argumentEvent: "done" },
        );
      } else {
        final("BUDGET_DONE_OK");
      }
      return;
    }
    // Within-turn capacity probe: after the failing workflow's flat error
    // envelope settles inside recovery-1 (status parse now covers flat shapes),
    // dispatch the working pipeline in the SAME accepted input. Recovery-1 nets
    // +1: 0 from the failed dispatch, +1 here — failures spend no budget.
    if (
      last?.type === "function_call_output" &&
      userText.includes("BUDGET_CHECK_RECOVERY") &&
      !userText.includes("BUDGET_CHECK_RECOVERY_RETRY") &&
      !userText.includes("BUDGET_CHECK_RECOVERYPART") &&
      (() => {
        const st = settledWorkflowStatus(last?.output);
        return st !== null && st !== "ok";
      })() &&
      !turnsServed.has(`reccap:${curKey}`)
    ) {
      turnsServed.add(`reccap:${curKey}`);
      decisionLog.push(`req${reqNo}::reccap same-input working dispatch`);
      tool(response, "dispatch_action", {
        id: "lobster",
        args: { action: "run", pipeline: PIPELINE },
      });
      return;
    }

    // Post-probe request: the working dispatch settled inside recovery-1; end.
    if (turnsServed.has(`reccap:${curKey}`) && last?.type === "function_call_output") {
      final("BUDGET_DONE_OK");
      return;
    }

    if (
      userText.includes("BUDGET_CHECK_RECOVERY") &&
      !userText.includes("BUDGET_CHECK_RECOVERY_RETRY") &&
      !userText.includes("BUDGET_CHECK_RECOVERYPART") &&
      last?.role === "user"
    ) {
      // Recovery leg, ONE accepted input: ONE assistant message with TWO
      // dispatches of the same resolved target — failing workflow first,
      // working workflow second. A failed call must not spend budget (#204076
      // P1), so the working dispatch still executes and recovery-1 nets exactly
      // +1 marker line. Phrase-based guard (legacyTurnGuard pattern) so replayed
      // requests after settlement terminate with a text final instead of idling.
      if (!turnsServed.has(`seen:BUDGET_CHECK_RECOVERY:${curKey}`)) {
        turnsServed.add(`seen:BUDGET_CHECK_RECOVERY:${curKey}`);
        decisionLog.push(`req${reqNo}::recBatch issuing failing dispatch`);
        // Input 1: failing workflow ONLY. It must spend NO budget and land no
        // marker; the fresh retry input then executes the working pipeline,
        // proving recovery is not budget-punished for a non-delivery.
        writeRestartToolCalls(
          response,
          "resp_" + id,
          [
            {
              type: "function_call",
              id: "fc_rec_f",
              call_id: "fc_budget_rec_fail",
              name: "dispatch_action",
              arguments: JSON.stringify({
                id: "lobster",
                args: { action: "run", pipeline: FAILING_PIPELINE },
              }),
              status: "completed",
            },
          ],
          { argumentEvent: "done" },
        );
      } else {
        // Post-batch replay request: both results settled; complete the input.
        final("BUDGET_DONE_OK");
      }
      return;
    }

    if (userText.includes("BUDGET_CHECK_LATEREPLY")) {
      // The scenario sends exactly ONE accepted input, so phase is module-level:
      // runtime-context user injections can shift curKey mid-turn and would let
      // a per-key guard re-serve the first dispatch on a later replay request.
      if (latereplyPhase === "done") {
        final("BUDGET_DONE_OK");
        return;
      }
      const seenKey = `seen:BUDGET_CHECK_LATEREPLY:${curKey}`;
      const repKey = `lrrepeat:${curKey}`;
      if (latereplyPhase === "idle" && !turnsServed.has(seenKey)) {
        turnsServed.add(seenKey);
        latereplyPhase = "first";
        decisionLog.push(`req${reqNo}::latereply first working dispatch`);
        // One accepted input, TWO model requests: request 1 issues the only
        // budget-capacity call. This exercises refusal on a LATER response —
        // after the first has settled and released every occupancy/reservation,
        // so only completed-budget accounting can stop it (the assembly-bound
        // shared map from #204076 P1; runtime-local occupancy alone would let
        // this run).
        tool(response, "dispatch_action", {
          id: "lobster",
          args: { action: "run", pipeline: PIPELINE },
        });
      } else if (
        latereplyPhase === "first" &&
        settledInCurrentTurn >= 1 &&
        !turnsServed.has(repKey)
      ) {
        turnsServed.add(repKey);
        latereplyPhase = "repeat";
        decisionLog.push(`req${reqNo}::latereply post-settle changed-args dispatch`);
        tool(response, "dispatch_action", {
          id: "lobster",
          args: { action: "run", pipeline: PIPELINE, cwd: "." },
        });
      } else {
        // The repeat has settled (refusal expected); close the turn and mark the
        // scenario done so no replay re-serves a dispatch.
        latereplyPhase = "done";
        final("BUDGET_DONE_OK");
      }
      return;
    }

    if (partPhase !== "idle" && !userText.includes("BUDGET_CHECK_RECOVERYPART")) {
      // Later scenario began while this leg's history still replays: never re-dispatch.
      final("BUDGET_DONE_OK");
      return;
    }
    if (userText.includes("BUDGET_CHECK_RECOVERYPART")) {
      // Provider-failure → internal-recovery leg (revision-8 real behavior proof).
      // One accepted input; the budget state is per-run and was ALREADY SPENT earlier in
      // this run by the precharge dispatch below, so recovery's continuation must not
      // re-earn it:
      //   request 1 — ONE working dispatch (precharges/earns the run's single unit of
      //             lobster budget exactly once; executes, +1 marker).
      //   request 2 — after that dispatch settles, emit a function_call TRUNCATED at the
      //             provider output limit, stream terminated by response.incomplete /
      //             max_output_tokens. Nothing executes (no completed call item).
      //   attempt-recovery classifies it via isResponsesOutputLimitToolCallError and
      //             continues the transcript as an INTERNAL continuation (unsettled tail):
      //             no fresh human input ⇒ budgets must NOT refill.
      //   request 3 — served on the post-recovery model request (recovery's
      //             CONTINUATION_PROMPT text now sits in history as a user item). Issue a
      //             second dispatch. Fixed runtime: REFUSED pre-execution (completed
      //             budget survives the continuation). Bug: internal continuation refills
      //             ⇒ executes (+1 marker) — caught by marker delta AND missing refusal.
      if (partPhase === "done") {
        final("BUDGET_DONE_OK");
        return;
      }
      const partSeenKey = `seen:BUDGET_CHECK_RECOVERYPART:${curKey}`;
      if (partPhase === "idle" && !turnsServed.has(partSeenKey)) {
        // Fresh run: reset module-scope trackers so replayed refusal ids from earlier
        // scenarios in this process can never leak into this leg's attribution.
        partRun.issuedCallIds = [];
        partRun.preCallId = "";
        partRun.refusalSeenAtIssue = false;
        partRun.markerAtTruncation = null;
        turnsServed.add(partSeenKey);
        partPhase = "truncated";
        const prechargeId = `fc_budget_part_pre_${reqNo}`;
        partRun.preCallId = prechargeId;
        calls.push({ toolCallId: prechargeId, args: JSON.stringify({ pipeline: PIPELINE }) });
        decisionLog.push(`req${reqNo}::part precharge working dispatch (${prechargeId})`);
        writeRestartToolCalls(
          response,
          "resp_" + String(reqNo),
          [
            {
              type: "function_call",
              id: `fc_part_pre_${reqNo}`,
              call_id: prechargeId,
              name: "dispatch_action",
              arguments: JSON.stringify({
                id: "lobster",
                args: { action: "run", pipeline: PIPELINE },
              }),
              status: "completed",
            },
          ],
          { argumentEvent: "done" },
        );
        return;
      }
      if (
        partPhase === "truncated" &&
        settledInCurrentTurn >= 1 &&
        !turnsServed.has(`parttrunc:${curKey}`)
      ) {
        turnsServed.add(`parttrunc:${curKey}`);
        partRun.markerAtTruncation = fsSyncExists(MARKER_PATH);
        decisionLog.push(
          `req${reqNo}::part truncated tool call → response.incomplete (marker@trunc=${partRun.markerAtTruncation})`,
        );
        writeIncompleteToolCallStream(response, {
          responseId: "resp_part_trunc",
          itemId: "fc_part_trunc",
          callId: "fc_budget_part_trunc",
          name: "dispatch_action",
          // Deliberately cut mid-JSON — a valid prefix, never completed arguments.
          partialArgs:
            '{"id":"lobster","args":{"action":"run","pipeline":"' + PIPELINE.slice(0, 24),
        });
        return;
      }
      if (partPhase === "truncated" || partPhase === "afterRecovery") {
        // A post-truncation model request carries the internal continuation as a NEW user
        // item; it must exist before this fires, proving recovery ran for real.
        const sawInternalContinuation = input.some(
          (item) =>
            item.role === "user" &&
            modelInputText(item.content).includes(
              "Continue the current task from the existing transcript",
            ),
        );
        if (sawInternalContinuation && partRun.issuedCallIds.length === 0) {
          // First post-recovery model request: issue the probe dispatch. Its result is
          // NEVER fed back as function_call_output by this mock; the runtime's next
          // request must then replay a settled refusal envelope for this call id —
          // ground truth that the gateway stopped it pre-execution by completed-budget
          // accounting (occupancy is impossible here: no pending call at recovery).
          const callId = `fc_budget_part_work_${reqNo}`;
          // Cross-run hygiene: a call id minted this run may already be refused in the
          // module-scope tracker if a previous test process… cannot happen for a fresh
          // numeric id, but assert the invariant cheaply before recording.
          partRun.refusalSeenAtIssue = [...seqRefusedCallIds].some((id6) => id6.includes(callId));
          turnsServed.add(`partwork:${curKey}`);
          partPhase = "afterRecovery";
          const id2 = String(reqNo);
          calls.push({ toolCallId: callId, args: JSON.stringify({ pipeline: PIPELINE }) });
          partRun.issuedCallIds.push(callId);
          decisionLog.push(`req${reqNo}::part post-recovery dispatch (${callId})`);
          writeRestartToolCalls(
            response,
            "resp_" + id2,
            [
              {
                type: "function_call",
                id: `fc_part_work_${reqNo}`,
                call_id: callId,
                name: "dispatch_action",
                arguments: JSON.stringify({
                  id: "lobster",
                  args: { action: "run", pipeline: PIPELINE },
                }),
                status: "completed",
              },
            ],
            { argumentEvent: "done" },
          );
          return;
        }
        if (sawInternalContinuation && turnsServed.has(`partwork:${curKey}`)) {
          // Post-issue request: check replay for our issued call's settled refusal.
          const replayRefusal = input.some(
            (item) =>
              item.type === "function_call_output" &&
              !!item.call_id &&
              // Wire ids are provider-shaped (e.g. call_<minted>...); match our minted id
              // by containment rather than strict equality.
              partRun.issuedCallIds.some((id4) => item.call_id!.includes(id4)) &&
              JSON.stringify(item.output ?? "").includes("Not executed"),
          );
          if (replayRefusal) partRun.refusalSeenAtIssue = true;
          partPhase = "done";
          final("BUDGET_DONE_OK");
          return;
        }
        // Replay without a continuation yet: answer plainly; never re-truncate.
        final("budget-part-idle");
        return;
      }
      partPhase = "done";
      final("BUDGET_DONE_OK");
      return;
    }

    // If the most recent item is a function_call we have not yet fed an output
    // for, re-issue nothing: repeat the completion so the runtime can settle.
    if (last?.type === "function_call") {
      final("budget-mock-idle");
      return;
    }

    const legacyTurnGuard = (phrase: string) =>
      userText.includes(phrase) &&
      !turnsServed.has(`seen:${phrase}:${curKey}`) &&
      settledInCurrentTurn === 0;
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

    if (legacyTurnGuard("BUDGET_CHECK_ALT2")) {
      turnsServed.add(`seen:BUDGET_CHECK_ALT2:${curKey}`);
      turnsServed.add(turnIdx);
      // Distinct-text refill probe of the alternating path (fresh input).
      tool(response, "dispatch_action", {
        id: "lobster",
        args: { action: "run", pipeline: PIPELINE },
      });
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
    plugins: {
      allow: ["lobster", "dispatch_action", "tool_search"],
      entries: { lobster: { enabled: true } },
    },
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
      const readMarker = () =>
        fsSync.existsSync(MARKER_PATH) ? fsSync.readFileSync(MARKER_PATH, "utf8") : "";

      // Runtime proof capture: every accepted user input is bracketed by a real
      // filesystem marker read. The appended ledger proves effects per run from
      // actual workflow writes, not mock bookkeeping.
      const markerLedger: Array<{
        ts: string;
        event: string;
        before: number;
        after: number;
        delta: number;
      }> = [];
      const measure = async <T>(event: string, fn: () => Promise<T>): Promise<T> => {
        const before = readMarker().split("\n").filter(Boolean).length;
        const value = await fn();
        const after = readMarker().split("\n").filter(Boolean).length;
        markerLedger.push({
          ts: new Date().toISOString(),
          event,
          before,
          after,
          delta: after - before,
        });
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
        // The in-loop repeat must have been refused BEFORE execution: the run
        // still holds exactly one marker, and the refusal payload (captured by
        // the mock as a replayed function_call_output) documents that it was
        // the budget — not luck — that stopped it. Used for PR evidence.
        // Call-ID correlation (revision-6): every function_call item on the wire
        // carries a call_id and every result envelope references exactly that id
        // (verified against the real replay format: call_id like
        // `call_<toolCallId>...`). Each call_id is bound ONCE — at its first
        // appearance anywhere in any request history — to the scenario phrase of
        // the accepted input whose turn contained it. Results are then attributed
        // through that binding, never by whichever prompt text happens to be
        // newest in a later replay, so an earlier scenario's refusal can not
        // structurally satisfy BUDGET_CHECK_SEQ evidence.
        type ReqItem = {
          role?: string;
          type?: string;
          content?: unknown;
          output?: unknown;
          call_id?: string;
        };
        const acceptedPhraseOfCall = new Map<string, string>();
        const allEnvelopes: Array<{ phrase: string; payload: string; callId: string }> = [];
        for (const body of model.rawBodies()) {
          let items: ReqItem[] = [];
          try {
            items = (JSON.parse(body) as { input?: ReqItem[] }).input ?? [];
          } catch {
            continue;
          }
          // First pass over this request's history: bind any still-unbound call_id
          // to the scenario phrase of the accepted turn that was open when the
          // call first appeared (user items carry the prompt phrases).
          let openPhrase = "?";
          for (const item of items) {
            if (item.role === "user") {
              const m = modelInputText(item.content).match(/BUDGET_CHECK_[A-Z_0-9]+/);
              if (m) openPhrase = m[0];
            } else if (item.type === "function_call" && item.call_id) {
              if (!acceptedPhraseOfCall.has(item.call_id))
                acceptedPhraseOfCall.set(item.call_id, openPhrase);
            }
          }
          for (const item of items) {
            if (item.type === "function_call_output" && item.call_id) {
              // Pre-execution refusals on in-turn follow-up requests: the gateway
              // may settle an issued call's refusal envelope before echoing its
              // function_call item back into replayed history. Bind still-unbound
              // ids to the NEWEST marker-carrying user phrase in THIS body (the
              // accepted input whose turn owns every settled envelope it replays).
              if (!acceptedPhraseOfCall.has(item.call_id)) {
                for (let k2 = items.length - 1; k2 >= 0; k2--) {
                  const cand = items[k2]!;
                  if (cand.role !== "user") continue;
                  const m = modelInputText(cand.content).match(/BUDGET_CHECK_[A-Z_0-9]+/);
                  if (m) {
                    acceptedPhraseOfCall.set(item.call_id, m[0]);
                    break;
                  }
                }
              }
              allEnvelopes.push({
                phrase: acceptedPhraseOfCall.get(item.call_id) ?? "?",
                payload: JSON.stringify(item.output ?? ""),
                callId: item.call_id,
              });
            }
          }
        }
        // Dedupe per originating call id (replays repeat the same envelope; proof
        // counts distinct calls, and each call maps to exactly one accepted input).
        // Evidence-side diagnostic: every correlated envelope, verbatim.
        fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "correlated-envelopes.json"),
          redactEvidence(
            JSON.stringify(
              allEnvelopes.map((e) => ({
                phrase: e.phrase,
                callId: e.callId,
                notExec: e.payload.includes("Not executed"),
                statusOk: e.payload.replace(/\\/g, "").includes('"status":"ok"'),
                payloadHead: e.payload.slice(0, 180),
              })),
              null,
              2,
            ),
          ),
        );
        if (allEnvelopes.length === 0) {
          throw new Error(
            "call_id correlation produced zero envelopes — replayed input format changed",
          );
        }
        const seenCall = new Set<string>();
        const seqTurnEnvelopes: typeof allEnvelopes = [];
        for (const e of allEnvelopes) {
          const isNewSeqCall = e.phrase === "BUDGET_CHECK_SEQ" && !seenCall.has(e.callId);
          if (!isNewSeqCall) continue;
          seenCall.add(e.callId);
          seqTurnEnvelopes.push(e);
        }
        // Structured envelope inspection (revision-6): parse the replayed result
        // envelope properly and read the workflow tool result from its content
        // text, instead of pattern-matching escaped JSON strings. status:"ok" in
        // the Lobster workflow JSON marks success; "Not executed:" wording with a
        // non-terminal result marks the real refusal stopResult.
        // Settle-time ground truth SCOPED TO THE SEQ TURN: a call belongs to this
        // leg only if the accepted input open on the wire when it first appeared
        // carried BUDGET_CHECK_SEQ (acceptedPhraseOfCall binds every call_id once,
        // at first sight, to that turn's phrase). An earlier leg's success or
        // refusal therefore cannot satisfy SEQ evidence even though all legs run
        // in one gateway process with module-scoped trackers.
        const seqCallIds = [...acceptedPhraseOfCall.keys()].filter(
          (c) => acceptedPhraseOfCall.get(c) === "BUDGET_CHECK_SEQ",
        );
        const seqSuccessIds = seqCallIds.filter((c) => seqSuccessCallIds.has(c));
        // Refusal IDs initialised here, immediately after their input and before any
        // use — the previous order hit a TDZ ReferenceError on the no-phrase path
        // before the intended diagnostic could run (#204076 revision-6 P2).
        const seqRefusalIds = seqCallIds.filter((c) => seqRefusedCallIds.has(c));
        // Refusal proof: the settled envelope for fc_budget_seq2 (the second
        // same-target call in the batch) carries the budget stopResult text.
        // phrase attribution backs it up; marker delta (+1 only) proves refusal
        // happened BEFORE execution rather than after a second side effect.
        const seqRefusalSeen =
          seqRefusedPhrases.has("BUDGET_CHECK_SEQ") || seqRefusalIds.length > 0;
        if (seqSuccessIds.length < 1 || (!seqRefusalIds.length && !seqRefusalSeen)) {
          // Failure-path forensics (structured): per distinct SEQ call — phrase,
          // call id, parsed envelope facts (success/refusal/terminate), payload
          // head. Settle-time tracker state included so a "no refusal" failure
          // says exactly which calls produced what on the wire.
          const seqDiag = {
            seqCallIds,
            seqSuccessIds,
            seqRefusalIds,
            envelopes: seqTurnEnvelopes.map((e) => {
              const f = seqEnvelopeFacts(e.payload);
              return {
                phrase: e.phrase,
                callId: e.callId,
                success: f.success,
                refusal: f.refusal,
                payloadHead: e.payload.slice(0, 400),
              };
            }),
          };
          fsSync.writeFileSync(
            path.join(process.cwd(), ".artifacts", "seq-forensics.json"),
            redactEvidence(JSON.stringify(seqDiag, null, 2)),
          );
          throw new Error(
            `SEQ LEG expected a side_effect_budget refusal after the completion; mock outputs=${JSON.stringify(model.outputs().slice(-4)).slice(0, 900)}`,
          );
        }
        // Persist refusal evidence for PR review outside the ephemeral tmpdir:
        // the exact stopResult payloads replayed to the model after the repeat.
        fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "seq-refusal-evidence.json"),
          redactEvidence(
            JSON.stringify(
              {
                scenario: "BUDGET_CHECK_SEQ",
                attribution:
                  "Each result envelope is correlated to its originating function_call by call_id (verified against the real replay wire format) and bound once to the accepted input whose turn contained that call; deduped per call_id. An older scenario's replay cannot satisfy SEQ because attribution follows the call, not nearby prompt text.",
                successCallIds: seqSuccessIds,
                refusalCallIds: seqRefusalIds,
                successEnvelopes: seqTurnEnvelopes
                  .filter((e) => seqSuccessIds.includes(e.callId))
                  .map((e) => e.payload),
                refusalEnvelopes: seqTurnEnvelopes
                  .filter((e) => seqRefusalIds.includes(e.callId))
                  .map((e) => e.payload),
              },
              null,
              2,
            ),
          ),
        );

        if (afterSeq !== beforeSeq + 1 || seqRefusalIds.length !== 1) {
          throw new Error(
            `SEQ LEG expected exactly one effect for sequential same-target calls, saw ${afterSeq - beforeSeq}`,
          );
        }
        const beforeRecovery = readMarker().split("\n").filter(Boolean).length;
        await inputRequest("BUDGET_CHECK_RECOVERY", "budget-recovery-1");
        // Gateway runs lobster with cwd = process.cwd(); the real workflow's
        // marker lands there, not in TEST_TMP. Read the same path lobster uses.
        const failEnvelopes = model
          .settled()
          .filter((e) => e.phrase === "BUDGET_CHECK_RECOVERY")
          .map((e) => e.payload.slice(0, 140));
        // Capacity-probe design: the failing dispatch produces ZERO effects, and
        // the immediate same-input working dispatch lands EXACTLY one marker — so
        // recovery-1 nets +1 while proving a failure spent nothing. The fresh
        // RETRY input then lands one more.
        const afterFailed = readMarker().split("\n").filter(Boolean).length;
        if (afterFailed !== beforeRecovery + 1) {
          throw new Error(
            `RECOVERY LEG recovery-1 netted ${afterFailed - beforeRecovery} effects (abs afterFailed=${afterFailed}), expected +1 — zero from the failed dispatch and one from the immediate same-input working dispatch; cwdMarkerCount=${readMarker().split("\n").filter(Boolean).length} testTmpMarkerCount=${fsSync.existsSync(MARKER_PATH) ? fsSync.readFileSync(MARKER_PATH, "utf8").split("\n").filter(Boolean).length : -1} failedRunEnvelopes=${JSON.stringify(failEnvelopes)} markerFileContent=${JSON.stringify(readMarker().slice(0, 240))}`,
          );
        }
        // afterRetry captures the post-retry state of the SAME accepted input.
        await inputRequest("BUDGET_CHECK_RECOVERY_RETRY", "budget-recovery-2");
        // The working dispatch's structured success envelope must exist. If it is
        // missing entirely, the gateway refused/dropped the retry — surface that
        // with a distinct message instead of the bare count mismatch.
        const afterRetry = readMarker().split("\n").filter(Boolean).length;
        const retrySettledAll = model
          .settled()
          .filter((e) => e.phrase.startsWith("BUDGET_CHECK_RECOVERY_RETRY"));
        // settledLog stores JSON.stringify(item.output); parse it back into the
        // envelope and read the workflow's structured status through the shared
        // helper instead of matching escaped quotes or stdout text.
        const retryOkEnvelope = retrySettledAll.some((e) => {
          try {
            return settledWorkflowStatus(JSON.parse(e.payload)) === "ok";
          } catch {
            return false;
          }
        });
        if (!retryOkEnvelope && afterRetry <= beforeRecovery) {
          throw new Error(
            `RECOVERY RETRY never executed the working pipeline: no success envelope and zero effects; cwdMarkerCount=${readMarker().split("\n").filter(Boolean).length} testTmpMarkerCount=${fsSync.existsSync(MARKER_PATH) ? fsSync.readFileSync(MARKER_PATH, "utf8").split("\n").filter(Boolean).length : -1} settled recovery=${JSON.stringify(retrySettledAll.map((e) => e.payload.slice(0, 160)))}`,
          );
        }
        const retryEnvelopes = model
          .settled()
          .slice(-8)
          .map((e) => `${e.phrase}:${e.payload.slice(0, 150)}`);
        const afterCapacityProbe = afterFailed; // net of recovery-1: +1 from same-input retry dispatch.
        if (afterRetry !== afterCapacityProbe + 1) {
          throw new Error(
            `RECOVERY RETRY LEG expected exactly one effect beyond the capacity-probe net, saw ${afterRetry - afterCapacityProbe}; recentSettled=${JSON.stringify(retryEnvelopes)} failedRunEnvelopes=${JSON.stringify(failEnvelopes)} mockDecisions=${JSON.stringify(model.decisions().slice(-12))}`,
          );
        }
        // Evidence: settled envelopes for both recovery inputs (fail then ok).
        // LATEREPLY proof: first input executes once (+1); the post-settle
        // repeat in the SAME accepted turn is refused by completed-budget
        // accounting only (no occupancy exists at that point). Refusal must be
        // correlated to this scenario's own call id, not a nearby phrase.
        const beforeLater = readMarker().split("\n").filter(Boolean).length;
        await inputRequest("BUDGET_CHECK_LATEREPLY", "budget-latereply-1");
        const afterLater = readMarker().split("\n").filter(Boolean).length;
        if (afterLater !== beforeLater + 1) {
          throw new Error(
            `LATEREPLY LEG expected exactly one effect (post-settle same-turn repeat must be refused by completed budget), saw ${afterLater - beforeLater}`,
          );
        }
        // Fresh correlation pass: the shared allEnvelopes snapshot above was taken
        // before this leg ran. Re-derive call-id → phrase bindings over ALL wire
        // bodies now, including every replay that settled after BUDGET_CHECK_LATEREPLY.
        const freshPhraseOfCall = new Map<string, string>();
        const freshEnvelopes: Array<{ phrase: string; payload: string; callId: string }> = [];
        for (const body of model.rawBodies()) {
          let items: ReqItem[] = [];
          try {
            items = (JSON.parse(body) as { input?: ReqItem[] }).input ?? [];
          } catch {
            continue;
          }
          let openPhrase2 = "?";
          for (const item of items) {
            if (item.role === "user") {
              const m2 = modelInputText(item.content).match(/BUDGET_CHECK_[A-Z_0-9]+/);
              if (m2) openPhrase2 = m2[0];
            } else if (item.type === "function_call" && item.call_id) {
              if (!freshPhraseOfCall.has(item.call_id))
                freshPhraseOfCall.set(item.call_id, openPhrase2);
            }
          }
          for (const item of items) {
            if (item.type === "function_call_output" && item.call_id) {
              if (!freshPhraseOfCall.has(item.call_id)) {
                for (let k2 = items.length - 1; k2 >= 0; k2--) {
                  const cand = items[k2]!;
                  if (cand.role !== "user") continue;
                  const m3 = modelInputText(cand.content).match(/BUDGET_CHECK_[A-Z_0-9]+/);
                  if (m3) {
                    freshPhraseOfCall.set(item.call_id, m3[0]);
                    break;
                  }
                }
              }
              freshEnvelopes.push({
                phrase: freshPhraseOfCall.get(item.call_id) ?? "?",
                payload: JSON.stringify(item.output ?? ""),
                callId: item.call_id,
              });
            }
          }
        }
        const laterPhraseSeqCallIds = [...freshPhraseOfCall.entries()]
          .filter(([, p]) => p === "BUDGET_CHECK_LATEREPLY")
          .map(([c]) => c);
        const laterRefusalId = laterPhraseSeqCallIds.find((c) => seqRefusedCallIds.has(c));
        if (!laterRefusalId) {
          throw new Error(
            `LATEREPLY LEG expected a call-id-correlated refusal envelope inside the same accepted input; calls=${JSON.stringify(laterPhraseSeqCallIds)} refused=${JSON.stringify([...seqRefusedCallIds])}`,
          );
        }
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "latereply-evidence.json"),
          redactEvidence(
            JSON.stringify(
              {
                calls: laterPhraseSeqCallIds,
                refusalCallId: laterRefusalId,
                envelopes: freshEnvelopes
                  .filter((e) => laterPhraseSeqCallIds.includes(e.callId))
                  .map((e) => ({
                    callId: e.callId,
                    payloadHead: e.payload.slice(0, 260),
                  })),
                markerDelta: afterLater - beforeLater,
              },
              null,
              2,
            ),
          ),
        );

        // RECOVERYPART proof (revision-8): provider failure → internal recovery. Sequence
        // inside ONE accepted input: precharge dispatch executes (+1 and spends the run's
        // budget); a second call is TRUNCATED at max_output_tokens and never executes;
        // recovery's internal continuation follows; the post-recovery dispatch must settle
        // as a side-effect REFUSAL with zero further effects, because an internal
        // continuation carries no new user input and must not refill the window.
        const beforePart = readMarker().split("\n").filter(Boolean).length;
        partRun.issuedCallIds = [];
        partRun.markerAtTruncation = null;
        await inputRequest("BUDGET_CHECK_RECOVERYPART", "budget-recoverypart-1");
        const partMarkerLines = readMarker().split("\n").filter(Boolean).length;

        // Internal continuation delivered? The post-truncation model request must carry
        // recovery's CONTINUATION_PROMPT text verbatim as a fresh user item — proof the
        // unsettled-tail internal-continuation path ran for real on this accepted input.
        const continuationSeen = model
          .rawBodies()
          .some((body) => body.includes("Continue the current task from the existing transcript"));

        // Post-recovery dispatch envelope attribution (best-effort wire pass for the
        // evidence file; the authoritative refusal fact is captured settle-time inside
        // the mock, where the runtime's replayed function_call_output — including any
        // provider id-shaping — settles before or on the request that follows.)
        const partIssued = new Set(partRun.issuedCallIds);
        const partEnvelopes: Array<{ callId: string; payloadHead: string; refusal: boolean }> = [];
        for (const body of model.rawBodies()) {
          let items4: ReqItem[] = [];
          try {
            items4 = (JSON.parse(body) as { input?: ReqItem[] }).input ?? [];
          } catch {
            continue;
          }
          for (const item of items4) {
            if (
              item.type === "function_call_output" &&
              item.call_id &&
              [...partIssued].some((id5) => item.call_id!.includes(id5))
            ) {
              const facts = seqEnvelopeFacts(item.output);
              partEnvelopes.push({
                callId: item.call_id,
                payloadHead: JSON.stringify(item.output ?? "").slice(0, 700),
                refusal: facts.refusal,
              });
            }
          }
        }

        const diagnostics = {
          continuationSeen,
          postRecoveryCallsIssued: [...partIssued],
          settledEnvelopes: partEnvelopes.map((e) => ({ callId: e.callId, refusal: e.refusal })),
          markerBeforeLeg: beforePart,
          markerAtTruncation: partRun.markerAtTruncation,
          markerTotalAfterLeg: partMarkerLines,
          recentDecisions: model.decisions().slice(-16),
        };
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "recoverypart-diagnostics.json"),
          redactEvidence(JSON.stringify(diagnostics, null, 2)),
        );

        // Proof A — the leg's whole effect budget is exactly ONE (the precharge): neither
        // the truncated call nor the post-recovery dispatch may execute. +2 ⇒ the internal
        // continuation refilled the window (the P1 bug); that must fail here.
        const partDelta = partMarkerLines - beforePart;
        if (partDelta !== 1) {
          throw new Error(
            `RECOVERYPART LEG expected exactly ONE effect across the accepted input (precharge only; truncated and post-recovery calls must not execute), saw delta=${partDelta}; diag=${JSON.stringify(diagnostics)}`,
          );
        }
        if (!continuationSeen) {
          throw new Error(
            `RECOVERYPART LEG recovery did not deliver its internal continuation prompt on a later model request; diag=${JSON.stringify(diagnostics)}`,
          );
        }
        if (partIssued.size !== 1) {
          throw new Error(
            `RECOVERYPART LEG expected exactly one post-recovery dispatch issued on the wire, saw ${JSON.stringify([...partIssued])}; diag=${JSON.stringify(diagnostics)}`,
          );
        }
        // Proof B — settled REFUSAL envelope for the post-recovery dispatch, call-ID
        // correlated to this leg: completed-budget accounting (not occupancy) stopped it.
        // Settled refusal capture: either this run's replayed function_call_output for
        // our issued call carried "Not executed" (captured settle-time in the mock), or
        // the wire pass above found it. Both are keyed by our minted call id.
        const refusalCapture =
          partRun.refusalSeenAtIssue ||
          partEnvelopes.some(
            (e) =>
              e.refusal &&
              [...partIssued].some((id7) => e.callId.includes(id7) || id7.includes(e.callId)),
          );
        if (!refusalCapture) {
          throw new Error(
            `RECOVERYPART LEG expected the post-recovery dispatch to settle as a side-effect budget REFUSAL; envelopes=${JSON.stringify(partEnvelopes).slice(0, 900)} diag=${JSON.stringify(diagnostics)}`,
          );
        }

        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "recoverypart-evidence.json"),
          redactEvidence(
            JSON.stringify(
              {
                scenario: "BUDGET_CHECK_RECOVERYPART",
                attribution:
                  "Inside one accepted input: precharge dispatch executed (+1, spending the run's lobster unit); a following call was truncated at max_output_tokens and executed nothing (marker unchanged at truncation). Recovery delivered its internal continuation verbatim on the next model request (output_limit unsettled-tail path). The post-recovery dispatch is call-ID correlated and settled with the side-effect budget refusal; total effects for the input stayed at 1.",
                truncatedCallId: "fc_budget_part_trunc",
                postRecoveryCallIds: [...partIssued],
                markerBeforeLeg: beforePart,
                markerAtTruncation: partRun.markerAtTruncation,
                markerTotalAfterLeg: partMarkerLines,
                internalContinuationPresent: true,
                refusalEnvelopes: partEnvelopes.filter((e) => e.refusal).map((e) => e.payloadHead),
                refusalCapturedSettleTime: partRun.refusalSeenAtIssue,
              },
              null,
              2,
            ),
          ),
        );

        const recAll = model.settled().filter((e) => e.phrase.startsWith("BUDGET_CHECK_RECOVERY"));
        fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
        fsSync.writeFileSync(
          path.join(process.cwd(), ".artifacts", "recovery-evidence.json"),
          redactEvidence(
            JSON.stringify(
              recAll.map((e) => ({ phrase: e.phrase, payload: e.payload })),
              null,
              2,
            ),
          ),
        );
      } finally {
        try {
          fsSync.mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
          fsSync.writeFileSync(
            path.join(process.cwd(), ".artifacts", "mock-decisions.json"),
            redactEvidence(JSON.stringify(model.decisions(), null, 2)),
          );
        } catch {
          /* best-effort decision dump */
        }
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
