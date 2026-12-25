import { randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkpointText } from "../../../../src/agents/sessions/compaction/checkpoint.test-support.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../../../../src/shared/assistant-error-format.js";
import { closeHttpServer, listenLoopback } from "../../../helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../../helpers/openai-responses-sse.js";
import { createDeferred } from "../../../helpers/promise.js";
import {
  deliveries,
  finalText,
  reply,
  replyText,
  roleTexts,
  startSteeringGateway,
  workUntilSeen,
  writeContextOverflow,
  writeToolCall,
  type ProviderRequest,
  type SteeringGateway,
  type SteeringSession,
} from "./gateway-session-steering.test-support.js";

const SUITE_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 60_000;

function toolResults(request: ProviderRequest): unknown[] {
  return request.input
    .filter((item) => item.type === "function_call_output")
    .map((item) => JSON.parse(item.output ?? "null") as unknown);
}

describe("session input lifecycle", () => {
  let gateway: SteeringGateway;
  beforeAll(async () => {
    gateway = await startSteeringGateway();
  }, SUITE_TIMEOUT_MS);
  afterAll(() => gateway?.close());
  afterEach(() => gateway.assertScriptConsumed());

  it(
    "joins the requester's correction to the active run exactly once",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      const correctionText = "Use the revised figures instead.";
      const work = workUntilSeen(correctionText, "Revised figures used.");
      gateway.model.script(work.turn);
      const original = await session.send("Summarize the original figures.");
      await session.request(0);

      const correction = await session.send(correctionText);
      expect(await session.wait(original.runId)).toMatchObject({
        status: "ok",
        terminalReply: { text: "Revised figures used." },
      });
      expect(await work.seen).toBeGreaterThan(0);
      expect(deliveries(session, correctionText).filter((count) => count > 0)).toEqual([1]);
      expect(session.executedRuns()).toEqual([original.runId]);
      expect(session.executedRuns()).not.toContain(correction.runId);
      const history = await session.history();
      expect(roleTexts(history, "user")).toEqual([
        "Summarize the original figures.",
        correctionText,
      ]);
      expect(history.pendingInputs).toMatchObject({ total: 0 });
    },
  );

  it(
    "runs /followup as its own turn after the active run",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      const first = gateway.held("The first answer.");
      gateway.model.script(first.turn, reply("The followup answer."));
      const original = await session.send("Start the first task.");
      await first.entered;

      const queued = await session.send("/followup Then start a separate task.");
      expect(finalText(await session.chat(queued.runId))).toContain(
        "Your message is queued for a new turn",
      );
      expect(session.requests()).toHaveLength(1);

      first.release();
      expect(await session.wait(original.runId)).toMatchObject({ status: "ok" });
      expect(await session.wait(queued.runId)).toMatchObject({
        status: "ok",
        terminalReply: { text: "The followup answer." },
      });
      expect(session.executedRuns()).toEqual([original.runId, queued.runId]);
      expect(deliveries(session, "Then start a separate task.")).toEqual([0, 1]);
      const history = await session.history();
      expect(roleTexts(history, "assistant")).toEqual([
        "The first answer.",
        "The followup answer.",
      ]);
      expect(history.pendingInputs).toMatchObject({ total: 0 });
    },
  );

  async function moveToBackground(session: SteeringSession, runId: string) {
    expect(
      await gateway.operator.request("chat.background", {
        sessionKey: session.sessionKey,
        sessionId: (await session.history()).sessionId,
        runId,
      }),
    ).toMatchObject({ moved: true });
  }

  it(
    "moves a running Code Mode command and answers a queued followup before it finishes",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session("coding");
      const started = createDeferred<ServerResponse>();
      const server = createServer((_request, response) => started.resolve(response));
      const url = await listenLoopback(server);
      try {
        const command = `node -e "fetch('${url}').then(r => r.text()).then(console.log)"`;
        gateway.model.script(
          async (_request, response) =>
            writeToolCall(
              response,
              "exec",
              {
                code: `return await exec(${JSON.stringify({ command })});`,
                awaitResults: true,
              },
              "exec_0",
            ),
          async (_request, response) =>
            writeToolCall(
              response,
              "exec",
              {
                code: 'return await exec({command: "echo notes-drafted"});',
                awaitResults: true,
              },
              "exec_0",
            ),
          reply("Notes ready."),
          reply("All 37 checks passed."),
          reply("Both checks finished."),
        );
        const original = await session.send("Run checkout tests.");
        const commandOutput = await started.promise;
        const second = await session.send("/followup Are the release notes ready?");
        await session.chat(second.runId);
        await moveToBackground(session, original.runId);
        expect(await session.wait(second.runId)).toMatchObject({ status: "ok" });
        commandOutput.end("37 passed");
        expect(await session.wait(original.runId)).toMatchObject({ status: "ok" });
        const request = session.requests().at(-1);
        expect(request?.input.some((item) => item.output?.includes("37 passed"))).toBe(true);
        expect(roleTexts(await session.history(), "assistant").filter(Boolean)).toEqual([
          "Notes ready.",
          "All 37 checks passed.",
        ]);
        const followup = await session.send("What did the two checks report?");
        expect(await session.wait(followup.runId)).toMatchObject({ status: "ok" });
        const results = session
          .requests()
          .at(-1)
          ?.input.filter((item) => item.type === "function_call_output");
        expect(results?.some((item) => item.output?.includes("37 passed"))).toBe(true);
        expect(results?.some((item) => item.output?.includes("notes-drafted"))).toBe(true);
        expect(new Set(results?.map((item) => item.call_id)).size).toBe(2);
      } finally {
        await closeHttpServer(server);
      }
    },
  );

  it(
    "saves the reminder warning and context usage with a moved answer",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      const answer = gateway.held("I’ll remind you tomorrow.");
      gateway.model.script(answer.turn);
      const run = await session.send("Remind me to call tomorrow.");
      await answer.entered;
      await moveToBackground(session, run.runId);
      answer.release();
      expect(await session.wait(run.runId)).toMatchObject({ status: "ok" });
      const history = await session.history();
      expect(roleTexts(history, "assistant")).toEqual([
        "I’ll remind you tomorrow.\n\nNote: This reply won’t trigger a reminder on its own.",
      ]);
      expect(history.messages.find((message) => message.role === "assistant")).toMatchObject({
        usage: { contextUsage: { state: "available", promptTokens: 1 } },
      });
    },
  );

  it(
    "retries a moved request with the earlier work in context and keeps the newer question separate",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      const prior = gateway.held("");
      const packingRetry = gateway.held("The order is packed.");
      const result = "The pickup code is CEDAR-42.";
      const first = gateway.held("");
      const hours = "The shop closes at six.";
      gateway.model.script(
        prior.turn,
        first.turn,
        packingRetry.turn,
        reply(hours),
        reply(result),
        reply("Use the pickup code at the counter."),
      );
      const packing = await session.send("Pack my order.");
      await prior.entered;
      await moveToBackground(session, packing.runId);
      const original = await session.send("Find my pickup code.");
      await first.entered;
      await moveToBackground(session, original.runId);

      prior.release();
      await packingRetry.entered;
      expect(deliveries(session, "Find my pickup code.")).toEqual([0, 1, 0]);
      const other = await session.send("When does the shop close?");
      expect(await session.finalReply(hours)).toBe(other.runId);
      first.release();
      expect(await session.wait(original.runId)).toMatchObject({ status: "ok" });
      expect(deliveries(session, "Pack my order.")).toEqual([1, 1, 1, 1, 1]);
      expect(deliveries(session, "When does the shop close?")).toEqual([0, 0, 0, 1, 0]);
      expect(roleTexts(await session.history(), "assistant")).toEqual([hours, result]);

      packingRetry.release();
      expect(await session.wait(packing.runId)).toMatchObject({ status: "ok" });
      const followup = await session.send("How do I use the code?");
      expect(await session.wait(followup.runId)).toMatchObject({ status: "ok" });
      expect(JSON.stringify((await session.request(5)).input).match(/CEDAR-42/g)).toHaveLength(1);
    },
  );

  it(
    "keeps queued work when Stop targets only the active run",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      const first = gateway.held("Never delivered.");
      gateway.model.script(first.turn, reply("The queued answer after Stop."));
      const original = await session.send("Start long work that Stop interrupts.");
      await first.entered;
      const queued = await session.send("/followup Queued before the run is stopped.");
      await session.chat(queued.runId);

      expect(
        await gateway.operator.request("chat.abort", {
          sessionKey: session.sessionKey,
          runId: original.runId,
        }),
      ).toMatchObject({ aborted: true, runIds: [original.runId] });
      expect(await session.wait(original.runId)).toMatchObject({
        status: "error",
        stopReason: "rpc",
      });
      expect(session.chatStates(original.runId).at(-1)).toBe("aborted");
      first.release();
      expect(await session.wait(queued.runId)).toMatchObject({
        status: "ok",
        terminalReply: { text: "The queued answer after Stop." },
      });
      expect(session.executedRuns()).toEqual([original.runId, queued.runId]);
      expect(roleTexts(await session.history(), "assistant")).toEqual([
        "The queued answer after Stop.",
      ]);
    },
  );

  it(
    "cancels queued work visibly when Stop targets the whole session",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      const first = gateway.held("Never delivered.");
      gateway.model.script(first.turn);
      const original = await session.send("Start long work that session Stop cancels.");
      await first.entered;
      const queued = await session.send("/followup Queued before the session is stopped.");
      await session.chat(queued.runId);

      const stopped = await gateway.operator.request<{ aborted: boolean; runIds: string[] }>(
        "chat.abort",
        { sessionKey: session.sessionKey },
      );
      expect(stopped.aborted).toBe(true);
      expect(stopped.runIds.toSorted()).toEqual([original.runId, queued.runId].toSorted());
      first.release();
      for (const runId of [original.runId, queued.runId]) {
        expect(await session.wait(runId)).toMatchObject({ status: "error" });
        expect(session.chatStates(runId).at(-1)).toBe("aborted");
      }
      expect(session.requests()).toHaveLength(1);
      expect(gateway.events).toContainEqual(
        expect.objectContaining({
          event: "agent",
          payload: expect.objectContaining({
            runId: queued.runId,
            stream: "lifecycle",
            data: expect.objectContaining({
              status: "cancelled",
              executionStarted: false,
              providerStarted: false,
            }),
          }),
        }),
      );
      const history = await session.history();
      expect(roleTexts(history, "assistant")).toEqual([]);
      expect(history.pendingInputs).toMatchObject({
        total: 1,
        queuedCount: 0,
        items: [{ runId: queued.runId, state: "cancelled" }],
      });
    },
  );

  it.for(["followup", "steer"] as const)(
    "delivers sessions_send to a busy peer by its requested mode (%s)",
    { timeout: TEST_TIMEOUT_MS },
    async (mode) => {
      const peer = gateway.session();
      const requester = gateway.session();
      const note = `Coordination note (${mode}).`;
      const peerTask = `Peer task (${mode}).`;
      const requesterTask = `Requester task (${mode}).`;
      const held = mode === "followup" ? gateway.held("Peer finished its own work.") : undefined;
      const work = mode === "steer" ? workUntilSeen(note, "Peer used the note.") : undefined;
      gateway.model.route(
        peerTask,
        held?.turn ?? work!.turn,
        ...(mode === "followup" ? [reply("Peer handled the note.")] : []),
      );
      let sendResult: unknown;
      gateway.model.route(
        requesterTask,
        async (_request, response) =>
          writeToolCall(response, "sessions_send", {
            sessionKey: peer.sessionKey,
            message: note,
            timeoutSeconds: 0,
            mode,
          }),
        async (request, response) => {
          sendResult = toolResults(request).at(-1);
          replyText(response, "Requester done.");
        },
      );
      const peerRun = await peer.send(peerTask);
      await peer.request(0);
      const requesterRun = await requester.send(requesterTask);
      expect(await requester.wait(requesterRun.runId)).toMatchObject({ status: "ok" });
      expect(sendResult, JSON.stringify(sendResult)).toMatchObject({
        status: "accepted",
        targetDisposition: mode === "followup" ? "queued" : "steered",
        delivery: { status: "skipped" },
      });
      held?.release();
      expect(await peer.wait(peerRun.runId)).toMatchObject({
        status: "ok",
        terminalReply: {
          text: mode === "followup" ? "Peer finished its own work." : "Peer used the note.",
        },
      });

      const noteRun = (sendResult as { runId: string }).runId;
      if (mode === "followup") {
        expect(await peer.wait(noteRun)).toMatchObject({
          status: "ok",
          terminalReply: { text: "Peer handled the note." },
        });
        expect(peer.executedRuns()).toEqual([peerRun.runId, noteRun]);
        expect(deliveries(peer, note)).toEqual([0, 1]);
      } else {
        await work!.seen;
        expect(peer.executedRuns()).toEqual([peerRun.runId]);
        expect(deliveries(peer, note).filter((count) => count > 0)).toEqual([1]);
      }
      expect((await peer.history()).pendingInputs).toMatchObject({ total: 0 });
      expect(requester.executedRuns()).toEqual([requesterRun.runId]);
      expect(roleTexts(await requester.history(), "user")).toEqual([requesterTask]);
    },
  );

  it(
    "returns a subagent's result to its requester in one announcement",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const parent = gateway.session();
      const childTask = "Child task: report the inventory count.";
      let spawned: unknown;
      gateway.model.route(
        "Delegate the inventory count.",
        async (_request, response) =>
          writeToolCall(response, "sessions_spawn", { task: childTask, mode: "run" }),
        async (request, response) => {
          spawned = toolResults(request).at(-1);
          replyText(response, "Delegated the count.");
        },
        reply("The child counted 42 items."),
      );
      gateway.model.route(childTask, reply("Inventory count: 42."));
      const run = await parent.send("Delegate the inventory count.");
      expect(await parent.wait(run.runId)).toMatchObject({ status: "ok" });
      expect(spawned).toMatchObject({ status: "accepted", expectsCompletionMessage: true });

      const announcement = await parent.finalReply("The child counted 42 items.");
      expect(await parent.wait(announcement)).toMatchObject({ status: "ok" });
      expect(parent.executedRuns()).toEqual([run.runId, announcement]);
      expect(deliveries(parent, "Inventory count: 42.")).toEqual([0, 0, 1]);
      const history = await parent.history();
      expect(roleTexts(history, "assistant").filter(Boolean)).toEqual([
        "Delegated the count.",
        "The child counted 42 items.",
      ]);
      expect(history.pendingInputs).toMatchObject({ total: 0 });
    },
  );

  it(
    "answers a message sent during a subagent announcement exactly once",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const parent = gateway.session();
      const childTask = "Child task: summarize the open tickets.";
      const announcementHeld = gateway.held("The child found three open tickets.");
      const question = "Which ticket is most urgent?";
      gateway.model.route(
        "Delegate the ticket summary.",
        async (_request, response) =>
          writeToolCall(response, "sessions_spawn", { task: childTask, mode: "run" }),
        async (_request, response) => replyText(response, "Delegated the summary."),
        announcementHeld.turn,
        reply("Ticket 7 is most urgent."),
      );
      gateway.model.route(childTask, reply("Three open tickets; ticket 7 is blocking."));
      const run = await parent.send("Delegate the ticket summary.");
      expect(await parent.wait(run.runId)).toMatchObject({ status: "ok" });
      await announcementHeld.entered;

      const asked = await parent.send(question);
      announcementHeld.release();
      expect(await parent.wait(asked.runId)).toMatchObject({ status: "ok" });

      expect(deliveries(parent, question).filter((count) => count > 0)).toEqual([1]);
      expect(parent.executedRuns().filter((id) => id.startsWith("announce:"))).toHaveLength(1);
      const history = await parent.history();
      expect(roleTexts(history, "user")).toEqual(["Delegate the ticket summary.", question]);
      expect(roleTexts(history, "assistant").filter(Boolean)).toEqual([
        "Delegated the summary.",
        "The child found three open tickets.",
        "Ticket 7 is most urgent.",
      ]);
      expect(history.pendingInputs).toMatchObject({ total: 0 });
    },
  );
  it(
    "fails an over-window turn once when its one compaction commits nothing",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = gateway.session();
      for (const n of [1, 2]) {
        gateway.model.script(async (request, response) => {
          const inputTokens = Math.ceil(JSON.stringify(request).length / 4);
          writeOpenAiResponsesText(response, {
            text: `Long answer ${n} ${randomBytes(225_000).toString("hex")}`,
            messageId: `long-answer-${n}`,
            responseId: `long-answer-${n}`,
            usage: { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 },
          });
        });
        const earlier = await session.send(`Long question ${n}`);
        expect(await session.wait(earlier.runId)).toMatchObject({ status: "ok" });
      }
      const agentRequests = session.requests().length;
      const summaryRequests = gateway.model.summaryRequests;
      gateway.model.onSummary(async (_request, response) =>
        replyText(response, "Not a checkpoint."),
      );
      const run = await session.send("This question no longer fits.");

      expect(await session.wait(run.runId)).toMatchObject({
        status: "error",
        error: CONTEXT_OVERFLOW_ERROR_MESSAGE,
      });
      expect(session.chatStates(run.runId).filter((state) => state === "error")).toHaveLength(1);
      expect(gateway.model.summaryRequests - summaryRequests).toBe(4);
      expect(session.requests()).toHaveLength(agentRequests);
      expect(session.compaction(run.runId)).toEqual([
        expect.objectContaining({ phase: "start" }),
        expect.objectContaining({ phase: "end", completed: false }),
      ]);
    },
  );
  async function longChat(topic: string) {
    const session = gateway.session();
    for (const n of [1, 2, 3, 4]) {
      gateway.model.script(reply(`${topic} answer ${n} ${"r".repeat(4_096)}`));
      const earlier = await session.send(`${topic} question ${n} ${"u".repeat(4_096)}`);
      expect(await session.wait(earlier.runId)).toMatchObject({ status: "ok" });
    }
    return session;
  }

  it.each(["alone", "after a newer answer"])(
    "recovers a moved request %s when the context overflows",
    { timeout: TEST_TIMEOUT_MS },
    async (scenario) => {
      const session = await longChat(scenario);
      const overlap = scenario !== "alone";
      const release = createDeferred();
      const newer = "What is the return deadline?";
      const deadline = "Friday is the deadline.";
      const result = "Order MOSS-9.";
      const summaries = gateway.model.summaryRequests;
      gateway.model.onSummary(async (_request, response) =>
        replyText(response, checkpointText({ Done: "- Earlier questions were answered." })),
      );
      gateway.model.script(
        async (_request, response) => {
          await release.promise;
          writeContextOverflow(response);
        },
        ...(overlap ? [reply(deadline)] : []),
        reply(result),
      );
      const question = overlap ? "Find my order number." : "Check my order number.";
      const original = await session.send(question);
      try {
        await session.request(4);
        await moveToBackground(session, original.runId);
        if (overlap) {
          const other = await session.send(newer);
          expect(await session.finalReply(deadline)).toBe(other.runId);
          expect(await session.wait(other.runId)).toMatchObject({ status: "ok" });
        }
      } finally {
        release.resolve();
      }
      expect(await session.wait(original.runId)).toMatchObject({ status: "ok" });
      expect(gateway.model.summaryRequests).toBeGreaterThan(summaries);
      expect(deliveries(session, question).at(-1)).toBe(1);
      expect(deliveries(session, newer).at(-1)).toBe(0);
      const answers = overlap ? [deadline, result] : [result];
      expect(roleTexts(await session.history(), "assistant").slice(-answers.length)).toEqual(
        answers,
      );
    },
  );

  it(
    "delivers a correction sent during recovery compaction to the same run once",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = await longChat("Correction");
      const summaryHeld = createDeferred();
      const releaseSummary = createDeferred();
      gateway.model.onSummary(async (_request, response) => {
        summaryHeld.resolve();
        await releaseSummary.promise;
        replyText(response, checkpointText({ Done: "- Earlier questions were answered." }));
      });
      const correctionText = "Correction sent during compaction.";
      const work = workUntilSeen(correctionText, "Answer after compaction.");
      gateway.model.script(async (_request, response) => writeContextOverflow(response), work.turn);
      const original = await session.send("This question overflows the context.");
      await summaryHeld.promise;

      const correction = await session.send(correctionText);
      releaseSummary.resolve();
      expect(await session.wait(original.runId)).toMatchObject({
        status: "ok",
        terminalReply: { text: "Answer after compaction." },
      });
      await work.seen;

      expect(deliveries(session, correctionText).filter((count) => count > 0)).toEqual([1]);
      expect(session.executedRuns()).not.toContain(correction.runId);
      expect(session.executedRuns().at(-1)).toBe(original.runId);
      expect(session.compaction(original.runId)).toEqual([
        expect.objectContaining({ phase: "start" }),
        expect.objectContaining({ phase: "end", completed: true }),
      ]);
      const history = await session.history();
      expect(roleTexts(history, "user").slice(-2)).toEqual([
        "This question overflows the context.",
        correctionText,
      ]);
      expect(history.pendingInputs).toMatchObject({ total: 0 });
    },
  );
});
