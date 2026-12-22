import path from "node:path";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withSessionCleanupStore } from "./cleanup-service-read.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import {
  appendTranscriptEventSync,
  replaceTranscriptEventsSync,
} from "./session-accessor.sqlite-transcript-write.test-support.js";
import { streamSessionEntriesInWorker } from "./session-transcript-read-worker-runtime.js";

const body = "synthetic detail ".repeat(262_144);
// Full validation of all 72 exports took 46s on one CPU with four competing
// processes. Preserve the workload and worker heap limit, with CI headroom.
const MEMORY_EXPORT_TEST_TIMEOUT_MS = 75_000;

it(
  "exports every medium transcript through the production 512 MiB worker",
  async ({ onTestFinished }) => {
    const proof = withOpenClawTestState({ label: "memory-export-working-set" }, async (state) => {
      const requests = Array.from({ length: 72 }, (_, index) => ({
        absPath: "agent:main:chat:medium-" + index,
        options: {
          agentId: "main",
          sessionId: "medium-" + index,
          sessionKey: "agent:main:chat:medium-" + index,
          storePath: path.join(state.sessionsDir(), "sessions.json"),
        },
      }));
      for (const [index, { options }] of requests.entries()) {
        replaceSessionEntrySync(options, { sessionId: options.sessionId, updatedAt: 1 });
        expect(
          replaceTranscriptEventsSync(options, [
            {
              type: "message",
              id: "fixture",
              message: { role: "user", content: "HEAD_" + index + " " + body + " TAIL_" + index },
            },
          ]),
        ).toBe(true);
      }
      // The previous worker retained all projected sources plus all rendered results and OOMed.
      // Verify one transcript before acknowledging its summary, instead of
      // retaining and tokenizing the whole batch in the test process.
      let lines: string[] = [];
      const results = await streamSessionEntriesInWorker(
        requests.map((request) => ({ ...request, pages: true, messages: false })),
        async (index, update) => {
          if ("reset" in update) {
            lines = [];
          } else if ("page" in update) {
            lines.push(...update.page.lines);
          } else {
            const result = update.value;
            if (!("summary" in result) || !result.summary) {
              throw new Error("Synthetic hot source was reported cold");
            }
            // The renderer normalizes spaces, wraps between these short words,
            // and prefixes every wrapped line with the role.
            const content = lines
              .map((line) => {
                if (!line.startsWith("User: ")) {
                  throw new Error("Exported line lost its user role");
                }
                return line.slice("User: ".length);
              })
              .join(" ");
            const expected = "HEAD_" + index + " " + body + "TAIL_" + index;
            expect(content === expected, "complete transcript body").toBe(true);
            expect(result.summary.lineCount).toBe(lines.length);
            lines = [];
          }
        },
      );
      expect(results).toHaveLength(requests.length);
    });
    // Join the test-owned state after a timeout before the next fixture starts.
    onTestFinished(async () => {
      await Promise.allSettled([proof]);
    });
    await proof;
  },
  MEMORY_EXPORT_TEST_TIMEOUT_MS,
);

it("classifies a message-bearing large transcript without retaining its complete raw history", async () => {
  await withOpenClawTestState({ label: "cleanup-working-set" }, async (state) => {
    const options = {
      agentId: "main",
      sessionId: "large-cleanup",
      sessionKey: "agent:main:chat:large-cleanup",
      storePath: path.join(state.sessionsDir(), "sessions.json"),
    };
    replaceSessionEntrySync(options, { sessionId: options.sessionId, updatedAt: 1 });
    for (let index = 0; index < 72; index++) {
      appendTranscriptEventSync(options, { type: "fixture", id: "noise-" + index, body });
    }
    expect(
      appendTranscriptMessageSync(options, {
        eventId: "tail-marker",
        message: { role: "user", content: "Keep this conversation." },
      }),
    ).toMatchObject({ ok: true });
    const snapshot = await withSessionCleanupStore(
      { agentId: "main", storePath: options.storePath },
      (owner) => owner.read(true),
    );
    expect(snapshot.missing).toEqual([]);
    expect(snapshot.store[options.sessionKey]?.sessionId).toBe(options.sessionId);
  });
}, 30_000);

it.each(["mirror facts", "full history"] as const)(
  "reads %s while a long transcript projection is rebuilding",
  async (kind) => {
    const { withTranscriptWriteSequence } = await import("./session-accessor.js");
    await withOpenClawTestState({ label: "mirror-working-set" }, async (state) => {
      const options = {
        agentId: "main",
        sessionId: "long-mirror",
        sessionKey: "agent:main:chat:long-mirror",
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      replaceSessionEntrySync(options, { sessionId: options.sessionId, updatedAt: 1 });
      const count = 48294;
      const targetBytes = 546353783;
      const rowBytes = Math.floor(targetBytes / count);
      const entries = Array.from({ length: count }, (_, index) => {
        const event = {
          type: "message",
          id: "event-" + String(index).padStart(6, "0"),
          parentId: index ? "event-" + String(index - 1).padStart(6, "0") : null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: index % 2 ? "assistant" : "user",
            content: [{ type: "text", text: "" }],
            ...(index === count - 1 ? { idempotencyKey: "existing-last" } : {}),
          },
        };
        const bytes = rowBytes + (index === count - 1 ? targetBytes % count : 0);
        event.message.content[0]!.text = "x".repeat(
          bytes - Buffer.byteLength(JSON.stringify(event)),
        );
        return event;
      });
      expect(replaceTranscriptEventsSync(options, entries)).toBe(true);
      entries.length = 0;
      await withTranscriptWriteSequence(options, async (writer) => {
        if (kind === "mirror facts") {
          const facts = await writer.readMessageFacts({
            idempotencyKeys: ["existing-last", "absent"],
          });
          expect([...facts.existingIdempotencyKeys]).toEqual(["existing-last"]);
          expect(facts.messagesByIdempotencyKey.has("existing-last")).toBe(true);
        } else {
          const events = await writer.readEvents();
          expect(events).toHaveLength(count);
          expect(events.at(-1)).toMatchObject({ message: { idempotencyKey: "existing-last" } });
        }
        const appended = await writer.appendMessageWithMessageSequence({
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Checkpoint completed." }],
            idempotencyKey: "checkpoint-result",
          },
        });
        expect(appended.result?.appended).toBe(true);
      });
    });
  },
  300000,
);
