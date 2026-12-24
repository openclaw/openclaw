import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import * as sessionEventBatch from "../auto-reply/reply/session-event-batch.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withSystemEventOwner } from "../infra/system-event-ownership.js";
import {
  drainSystemEventEntries,
  enqueueRequiredSystemEventEntry,
} from "../infra/system-events.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { markGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { fillSessionReadQueue, fillWriterQueue } from "./full-queues.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

const PROMPT = "EXEC_COMPLETION_CAPACITY_PROOF";
// Any outcome counts: a finished command must never also be reported as stopped.
const NOTICE = /Exec (?:completed|failed) \(/;

const ENDED_NOTICE = "This turn yielded, but no registered continuation can resume it.";

/** The parts of a model request that carry a notice, without the rest of the chat. */
function noticeItems(body: string) {
  const { input } = JSON.parse(body) as { input: unknown[] };
  return input.map((item) => JSON.stringify(item)).filter((item) => NOTICE.test(item));
}

function readNotice(body: string) {
  if (!body.includes("Exec failed (")) {
    return body.includes("answer 42") ? "result" : "empty result";
  }
  return body.includes("its outcome is unknown") ? "unknown" : "failed";
}

// Each refused read waits two seconds, so this outlasts the save and both wake attempts on main.
const OUTLAST_BOUNDED_WAITS_MS = 12_000;

it.for([
  "wakes a waiting agent once, without a restart",
  "wakes a waiting agent once, when its event queue gets room first",
  "wakes a waiting agent once, after a restart that began before it ended",
  "wakes a waiting agent once, after a restart that began before it ended, with the writer full until shutdown",
  "wakes a waiting agent once, after a restart that began before it ended, with the writer full past its limit",
  "tells a waiting chat once that its run ended, when its wake is refused for over three hours",
  "tells a waiting chat once that its run ended, when both results have their wakes refused for over three hours",
  "tells a waiting chat once that its run ended, when its save is refused for over three hours",
  "is withdrawn when the chat is reset after it ended",
  "is withdrawn when the chat is reset while its wake is refused",
  "is withdrawn when the chat is reset after it ended, with room in the queue",
  "is stopped when the chat is reset while it runs",
  "is stopped when the chat is reset while it runs, with room in the queue",
] as const)(
  "a background command and a full read queue: %s",
  { timeout: 180_000 },
  async (scenario, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const release = path.join(fixture.state.workspaceDir, "release");
        const finished = path.join(fixture.state.workspaceDir, "finished");
        const workdir = path.join(fixture.state.workspaceDir, "old-chat-folder");
        await fs.mkdir(workdir);
        const waiting = createDeferred();
        const commands = scenario.includes("both results") ? 2 : 1;
        let launched = 0;
        let lastTurn = "";
        let yielded = false;
        const notices: string[] = [];
        fixture.providerReplies.reply = (body, response) => {
          if (NOTICE.test(body) && body.includes('"tools"')) {
            notices.push(readNotice(body) + (body.includes(PROMPT) ? "" : " in a new chat"));
          }
          if (body.includes(PROMPT) && body.includes('"tools"')) {
            lastTurn = body;
            if (launched < commands) {
              launched++;
              writeToolCall(response, "exec", {
                command: nodeCommand(`const fs = require("node:fs");
                const timer = setInterval(() => {
                  if (fs.existsSync(${JSON.stringify(release)})) {
                    clearInterval(timer);
                    console.log("answer " + (6 * 7 + ${launched - 1}) + " old-chat-output");
                    fs.writeFileSync(${JSON.stringify(finished)}, "");
                  }
                }, 50); /* old-chat-command */`),
                workdir,
                yieldMs: 10,
                timeoutSeconds: 120,
              });
              return;
            }
            if (!yielded) {
              yielded = true;
              writeToolCall(response, "sessions_yield", {});
              waiting.resolve();
              return;
            }
          }
          writeOpenAiResponsesText(response, {
            text: "Acknowledged.",
            messageId: "exec-reply",
            responseId: "exec-response",
          });
        };
        const { key } = await fixture.sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Command result" },
          { signal },
        );
        await fixture.sender.request(
          "chat.send",
          {
            agentId: "main",
            sessionKey: key,
            message: PROMPT,
            idempotencyKey: "exec-completion-run",
          },
          { signal },
        );
        await withinTest(waiting.promise, signal);
        // The turn must end first, so only the result can start another one.
        await delay(1_500);

        const reset = scenario.includes("is reset");
        const running = scenario.startsWith("is stopped");
        const roomy = scenario.endsWith("with room in the queue");
        const restarts = scenario.includes("after a restart");
        const crowded = scenario.includes("event queue");
        const refused = scenario.includes("three hours");
        const unsaved = scenario.includes("its save is refused");
        const refusedUntilReset = reset && scenario.includes("its wake is refused");
        const pastLimit = scenario.endsWith("past its limit");
        const expected = reset ? [] : [pastLimit ? "unknown" : "result"];
        if (restarts) {
          markGatewayRestartDraining();
        }
        const writer =
          scenario.includes("writer full") || unsaved
            ? await vi.waitFor(() => {
                const chat = loadSessionEntry({ agentId: "main", sessionKey: key });
                expect(chat?.endedAt, "SETUP: the turn never ended").toBeDefined();
                return fillWriterQueue();
              }, 20_000)
            : undefined;
        const events = withSystemEventOwner({ sessionKey: key }, "main");
        if (crowded) {
          for (let index = 0; index < 20; index++) {
            enqueueRequiredSystemEventEntry(`Waiting event ${index}`, events);
          }
        }
        const endedNotices = async () => {
          const { messages } = await fixture.sender.request<{ messages: unknown[] }>(
            "chat.history",
            { sessionKey: key },
            { signal },
          );
          return messages.filter((message) => JSON.stringify(message).includes(ENDED_NOTICE))
            .length;
        };
        const ask = (message: string) =>
          fixture.sender.request(
            "chat.send",
            { agentId: "main", sessionKey: key, message, idempotencyKey: message },
            { signal },
          );
        const enqueue = sessionEventBatch.enqueueBatchedSessionEventForHost;
        using wakes = vi.spyOn(sessionEventBatch, "enqueueBatchedSessionEventForHost");
        if (refused || refusedUntilReset) {
          wakes.mockImplementation((text, options, mode) => {
            if (options.source !== "exec") {
              return enqueue(text, options, mode);
            }
            const cause = new WorkerTaskError("worker task capacity reached", "overloaded");
            return {
              id: randomUUID(),
              cancel: () => false,
              accepted: Promise.resolve({ ok: false, error: cause.message, cause }),
              settled: Promise.resolve({
                status: "failed",
                executionStarted: false,
                delivered: false,
                error: cause.message,
              }),
            };
          });
        }
        let reads =
          roomy || crowded || refused || refusedUntilReset ? undefined : fillSessionReadQueue();
        try {
          if (reads) {
            expect(sessionStoreLane.pool.getSnapshot().pendingTasks).toBe(128);
          }
          if (!running) {
            await fs.writeFile(release, "");
            await vi.waitFor(() => fs.access(finished), 20_000);
          }
          if (crowded) {
            // The saved result now waits for a place, and reads its row again once there is one.
            await delay(3_000);
            reads = fillSessionReadQueue();
            expect(sessionStoreLane.pool.getSnapshot().pendingTasks).toBe(128);
            expect(drainSystemEventEntries(events.sessionKey)).toHaveLength(20);
          }
          if (refused) {
            const now = Date.now.bind(Date);
            let hours = 0;
            {
              using _ = vi.spyOn(Date, "now").mockImplementation(() => now() + hours * 3_600_000);
              // Later refusals must not start the three hours again.
              for (hours of [0, 1, 2]) {
                const before = wakes.mock.calls.length;
                await (unsaved
                  ? delay(5_000)
                  : vi.waitFor(
                      () => expect(wakes.mock.calls.length).toBeGreaterThan(before + 1),
                      20_000,
                    ));
              }
              if (unsaved) {
                expect(wakes).not.toHaveBeenCalled();
              }
              hours = 3.1;
              // An unsaved result is still tried once from memory, as without a full queue.
              await (unsaved
                ? vi.waitFor(() => expect(wakes).toHaveBeenCalled(), 30_000)
                : delay(5_000));
              writer?.release();
              const ended = wakes.mock.calls.length;
              await delay(5_000);
              expect(wakes.mock.calls).toHaveLength(ended);
              // The chat must not wait in silence. This makes the minute sweep due.
              hours = 3.2;
              await vi.waitFor(async () => expect(await endedNotices()).toBe(1), 60_000);
            }
            wakes.mockRestore();
            await ask("Still there?");
            await vi.waitFor(() => expect(lastTurn).toContain("Still there?"), 30_000);
          } else if (restarts) {
            await delay(2_000);
            const restarted = fixture.restart();
            if (writer) {
              // Shutdown waits 1.5 seconds for the save. Closing itself needs room after that.
              await delay(pastLimit ? 6_000 : 1_000);
              writer.release();
            }
            // Reads stay refused until the old Gateway is almost closed.
            await delay(1_000);
            await reads?.release();
            await withinTest(restarted, signal);
          } else if (reset) {
            // A wake waits one second for others, so this reset comes before the delivery.
            await delay(roomy ? 300 : 2_000);
            const renewed = vi.waitFor(
              () => fixture.sender.request("sessions.reset", { key, reason: "new" }, { signal }),
              30_000,
            );
            await delay(1_000);
            await reads?.release();
            await renewed;
            await fs.writeFile(release, "");
            if (refusedUntilReset) {
              expect(wakes).toHaveBeenCalled();
              wakes.mockRestore();
            }
            // Outlasts the longest pause between two attempts this early.
            await delay(refusedUntilReset ? 20_000 : 5_000);
            await expect(
              fs.access(finished).then(
                () => "finished",
                () => "stopped",
              ),
            ).resolves.toBe(running ? "stopped" : "finished");
          } else {
            await delay(OUTLAST_BOUNDED_WAITS_MS);
            expect(notices).toEqual([]);
          }
        } finally {
          writer?.release();
          await reads?.release();
        }
        if (refused) {
          await fixture.restart();
          await delay(3_000);
          // The next turn carries the whole chat, so a late result would show up here.
          await ask("Anything else?");
          await vi.waitFor(() => expect(lastTurn).toContain("Anything else?"), 30_000);
          expect(lastTurn).not.toMatch(/answer \d+/);
          // Reading the history is refused while that turn is still ending.
          await vi.waitFor(async () => expect(await endedNotices()).toBe(1), 30_000);
          return;
        }
        await vi.waitFor(() => expect(notices).toEqual(expected), 30_000);
        if (pastLimit) {
          // The chat may have been reset since, so the notice must not carry anything from it.
          expect(lastTurn).toContain("old-chat-command");
          expect(lastTurn).toContain("old-chat-folder");
          const delivered = noticeItems(lastTurn);
          expect(delivered).toHaveLength(1);
          expect(delivered[0], "the delivered notice must stay general").not.toContain("old-chat-");
        }
        if (!restarts) {
          await fixture.restart();
        }
        await delay(3_000);
        expect(notices).toEqual(expected);
      },
      {
        tools: {
          allow: ["exec", "process", "sessions_yield"],
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
        },
      },
    );
  },
);
