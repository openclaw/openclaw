// Replay of a production chat (#196732): a background command finished while the run that
// started it was still working. Its completion waited behind that run and then started a second
// turn, which sent the user the same report again. Names, figures and output are synthetic.
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, expect, it } from "vitest";
import {
  createQaBusState,
  createQaChannelTransport,
  createQaGatewayChild,
  startQaBusServer,
} from "../../../../extensions/qa-lab/api.js";
import { closeHttpServer, readRequestText } from "../../../helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesSse as writeSse } from "../../../helpers/openai-responses-sse.js";
import { listenLoopback } from "./gateway-recovery.test-support.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const MODEL = "mock-openai/gpt-5.6-luna";
const CONVERSATION = { id: "exec-completion-active-run", kind: "direct" as const };
const PROMPT = "Please update the overdue-days report and tell me when it is verified.";
// Production: a schema fetch the run never read, 8,571 chars of unrelated JSON after 26 s.
const SCHEMA_FETCH =
  'sleep 1; for i in $(seq 60); do printf \'"cache_ttl_%s": {"anyOf": [{"type": "integer", "minimum": 1}, {"type": "null"}]},\\n\' $i; done';
// Production: the run kept verifying for about 2.5 minutes after the schema fetch exited.
const verify = (seconds: number) =>
  `sleep ${seconds}; echo 'Saved report verified against all 333 candidate rows.'`;
const REPORT = "Overdue-days report updated and verified: 9 customer rows changed.";
// Production: the completion turn re-ran its checks and sent a reworded copy 32 s later.
const RESENT_REPORT = "Overdue-days report updated and verified (rechecked): 9 rows changed.";
const EXIT_NOTICE = "Exec completed";

type Input = {
  type?: string;
  role?: string;
  content?: unknown;
  output?: unknown;
  call_id?: string;
};
type Recorded = { reply: "verify" | "report" | "resend" | "other"; sawExit: boolean };

let sequence = 0;
function respond(item: Record<string, unknown>) {
  const id = `resp_active_run_${++sequence}`;
  return [
    { type: "response.created", response: { id, object: "response", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, object: "response", status: "completed" } },
  ];
}
const execCall = (name: string, command: string, args: Record<string, unknown>) =>
  respond({
    type: "function_call",
    id: `fc_active_run_${++sequence}`,
    call_id: `call_active_run_${sequence}`,
    name,
    arguments: JSON.stringify({ command, timeoutSeconds: 120, ...args }),
  });
const assistant = (text: string) =>
  respond({
    type: "message",
    id: `msg_active_run_${++sequence}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });
const textOf = (item: Input) =>
  typeof item.output === "string"
    ? item.output
    : typeof item.content === "string"
      ? item.content
      : JSON.stringify(item.content ?? "");

/** Scripted from the production run's tool calls; the last turn repeats what that model did. */
async function startReplayProvider(verifySeconds: number) {
  const requests: Recorded[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "gpt-5.6-luna", object: "model" }] }));
        return;
      }
      const raw = await readRequestText(request);
      const body = JSON.parse(raw) as { input?: Input[]; tools?: Array<{ name?: string }> };
      // The Codex runtime exposes OpenClaw's host exec as gateway_exec, as in production.
      const execTool = body.tools?.some((tool) => tool.name === "gateway_exec")
        ? "gateway_exec"
        : "exec";
      const input = body.input ?? [];
      const all = JSON.stringify(input);
      if (!all.includes(PROMPT)) {
        writeSse(response, assistant("QA_UNRELATED_OK"));
        return;
      }
      const sawExit = all.includes(EXIT_NOTICE);
      const outputs = input.filter(
        (item) =>
          item.type === "function_call_output" && item.call_id?.startsWith("call_active_run_"),
      );
      const answer = input.findIndex(
        (item) => item.role === "assistant" && textOf(item).includes(REPORT),
      );
      const exitAfterAnswer =
        answer >= 0 &&
        input
          .slice(answer + 1)
          .some((item) => item.role === "user" && textOf(item).includes(EXIT_NOTICE));
      let reply: Recorded["reply"];
      if (exitAfterAnswer) {
        // The drained completion turn after the answer was already sent.
        reply = "resend";
        writeSse(response, assistant(RESENT_REPORT));
      } else if (outputs.length === 0) {
        reply = "other";
        writeSse(response, execCall(execTool, SCHEMA_FETCH, { yieldMs: 250 }));
      } else if (outputs.length === 1) {
        reply = "verify";
        writeSse(response, execCall(execTool, verify(verifySeconds), { yieldMs: 110_000 }));
      } else {
        reply = "report";
        writeSse(response, assistant(REPORT));
      }
      requests.push({ reply, sawExit });
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end();
    });
  });
  const baseUrl = await listenLoopback(server, "replay provider did not bind");
  return { baseUrl, requests, stop: () => closeHttpServer(server) };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

it.each([
  { runtime: "embedded", verifySeconds: 4 },
  { runtime: "codex", verifySeconds: 4 },
  // Codex confirms a steer within 60 s; this run consumes the exit only after that deadline.
  { runtime: "codex", verifySeconds: 65 },
] as const)(
  "gives a command's exit to the run that started it instead of a second turn ($runtime, $verifySeconds s run)",
  { timeout: 300_000 },
  async ({ runtime, verifySeconds }) => {
    const provider = await startReplayProvider(verifySeconds);
    cleanups.push(() => provider.stop());
    const state = createQaBusState();
    const transport = createQaChannelTransport(state);
    const bus = await startQaBusServer({ state });
    cleanups.push(() => bus.stop());
    const owner = createQaGatewayChild();
    cleanups.push(async () => expect((await owner.stop()).errors).toEqual([]));
    const gateway = await owner.start({
      repoRoot: REPO_ROOT,
      useRepoCli: false,
      providerBaseUrl: `${provider.baseUrl}/v1`,
      providerMode: "mock-openai",
      primaryModel: MODEL,
      alternateModel: MODEL,
      transport,
      transportBaseUrl: bus.baseUrl,
      controlUiEnabled: false,
      ...(runtime === "codex" ? { forcedRuntime: "codex" as const } : {}),
      // Plain function tools; tools.exec.notifyOnExit keeps its default (on).
      mutateConfig: (config: OpenClawConfig) => {
        config.tools = { ...config.tools, codeMode: false, toolSearch: false };
        return config;
      },
    });
    await transport.waitReady({ gateway });

    const reports = () =>
      state
        .getSnapshot()
        .messages.filter(
          (m) => m.direction === "outbound" && m.conversation.id === CONVERSATION.id && !m.deleted,
        )
        .map((m) => m.text)
        .filter((text) => text.includes("Overdue-days report"));
    const evidence = () => JSON.stringify({ reports: reports(), requests: provider.requests });

    await transport.sendInbound({
      accountId: "default",
      conversation: CONVERSATION,
      senderId: "qa-operator",
      text: PROMPT,
    });
    await transport.waitForOutbound({
      conversation: CONVERSATION,
      textIncludes: REPORT,
      timeoutMs: 90_000,
    });
    // On the defect the queued completion starts its turn about a second after the answer.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && reports().length < 2) {
      await sleep(200);
    }

    expect(reports(), evidence()).toEqual([REPORT]);
    expect(
      provider.requests.map((r) => r.reply),
      evidence(),
    ).not.toContain("resend");
    // The starting run read the exit result before it answered.
    expect(provider.requests.find((r) => r.reply === "report")?.sawExit, evidence()).toBe(true);
  },
);
