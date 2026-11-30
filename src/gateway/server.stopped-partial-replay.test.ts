import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createAgentRunDirectAbortError } from "../agents/run-termination.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import {
  getRpcSource,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../shared/transcript-only-openclaw-assistant.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";

it.for(["chat.abort", "controller cancellation", "sessions.reset"] as const)(
  "persists a streamed partial once after %s",
  async (stop, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async ({ sender, events, providerRequests, providerReplies }) => {
        const firstPrompt = "Give the stopped reply";
        const nextPrompt = "Please continue the stopped reply";
        const partial = "Streamed partial reply";
        let held = false;
        providerReplies.reply = (body, response) => {
          if (
            held ||
            !body.includes(firstPrompt) ||
            body.includes("Generate a concise session title")
          ) {
            writeOpenAiResponsesText(response, {
              text: "Done.",
              messageId: "continued",
              responseId: "second",
            });
            return;
          }
          held = true;
          const item = { type: "message", id: "stopped-message", role: "assistant" };
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "keep-alive",
          });
          for (const event of [
            { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
            {
              type: "response.output_text.delta",
              item_id: item.id,
              output_index: 0,
              content_index: 0,
              delta: partial,
            },
          ]) {
            response.write("data: " + JSON.stringify(event) + "\n\n");
          }
        };
        const { key: sessionKey } = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", visibility: "shared", label: "Stopped reply" },
          { signal },
        );
        const target = { agentId: "main", sessionKey };
        const runId = "held-stopped-reply";
        await sender.request(
          "chat.send",
          { ...target, message: firstPrompt, idempotencyKey: runId },
          { signal },
        );
        await vi.waitFor(
          () => {
            expect(
              events.sender.some(
                ({ event, payload }) =>
                  event === "chat" &&
                  (payload as { runId?: string })?.runId === runId &&
                  JSON.stringify(payload).includes(partial),
              ),
            ).toBe(true);
          },
          { timeout: 20_000 },
        );
        if (stop === "sessions.reset") {
          await expect(
            sender.request("sessions.reset", { agentId: "main", key: sessionKey }, { signal }),
          ).resolves.toMatchObject({ ok: true });
          const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
          assert.isDefined(entry);
          const transcript = await loadTranscriptEvents({
            ...target,
            sessionId: entry.sessionId,
            storePath,
          });
          const boundary = transcript.findIndex(
            (event) => asOptionalRecord(event)?.type === "reset",
          );
          expect(boundary).toBeGreaterThan(-1);
          const partialRows = transcript.filter(
            (event) =>
              asOptionalRecord(event)?.type === "message" &&
              JSON.stringify(event).includes(partial),
          );
          expect(partialRows).toHaveLength(1);
          expect(transcript.indexOf(partialRows[0]!)).toBeLessThan(boundary);
          return;
        }
        if (stop === "controller cancellation") {
          const source = getRpcSource(runId);
          assert.isDefined(source);
          expect(requestRpcSourceCancellation(source, createAgentRunDirectAbortError())).toBe(true);
        } else {
          await sender.request("chat.abort", { ...target, runId }, { signal });
        }
        await vi.waitFor(
          async () => {
            const { messages } = await sender.request<{ messages: unknown[] }>(
              "chat.history",
              { ...target, limit: 50 },
              { signal },
            );
            const history = JSON.stringify(messages);
            expect(history).toContain(partial);
            expect(history).not.toContain(STOPPED_PARTIAL_MODEL_TAG);
          },
          { timeout: 10_000 },
        );
        await sender.request(
          "chat.send",
          { ...target, message: nextPrompt, idempotencyKey: "continue-stopped" },
          { signal },
        );
        await vi.waitFor(
          () => {
            const request = providerRequests.findLast((body) => body.includes(nextPrompt));
            expect(request).toBeDefined();
            const { input } = JSON.parse(request!) as {
              input: Array<{ role?: string; content?: unknown }>;
            };
            const texts = input.map((item) => JSON.stringify(item.content ?? ""));
            const at = texts.findIndex(
              (text, index) => input[index]?.role === "assistant" && text.includes(partial),
            );
            expect(texts.filter((text) => text.includes(partial))).toHaveLength(1);
            expect(input[at + 1]?.role).toBe("assistant");
            expect(texts[at + 1]).toContain(STOPPED_PARTIAL_MODEL_TAG);
            expect(
              texts.findIndex(
                (text, index) => input[index]?.role === "user" && text.includes(firstPrompt),
              ),
            ).toBeLessThan(at);
            expect(at + 1).toBeLessThan(texts.findIndex((text) => text.includes(nextPrompt)));
          },
          { timeout: 20_000 },
        );
      },
    );
  },
);
