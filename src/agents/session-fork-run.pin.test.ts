import { describe, expect, it } from "vitest";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { buildSystemPromptRouteKey } from "./embedded-agent-runner/session-prompt-state.js";
import { readSessionForkPin } from "./session-fork-run.js";
import { withSessionState } from "./sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";

const model = { provider: "openai", model: "gpt-5.6" };
const routeKey = JSON.stringify(["openai", "gpt-5.6"]);

describe("readSessionForkPin checkpoint custody", () => {
  it.each([undefined, "deployment-a"])(
    "keeps a captured checkpoint loadable after an append (wire model %s)",
    async (wireModel) => {
      const endpoint = { api: "openai-responses", baseUrl: "https://router.example/v1" };
      const target = wireModel ? { id: wireModel, ...endpoint } : { id: model.model };
      try {
        await withSessionState("fork-pin-append", async ({ scope }) => {
          const writer = SessionManager.open(scope);
          await writer.appendCustomEntryAsync("openclaw.system-prompt", {
            routeKey: wireModel
              ? buildSystemPromptRouteKey({ ...model, ...endpoint, wireModel })
              : routeKey,
            historyId: null,
            boundaryCount: 0,
            prefix: "Pinned system prompt",
            tools: [],
            catalogWebSearchCategories: ["company", "people"],
          });
          await writer.appendMessageAsync({ role: "user", content: "hello", timestamp: 1 });
          const { anchor } = await writer.appendMessageWithTranscriptAnchorAsync({
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.6",
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2,
          });
          if (!anchor) {
            throw new Error("expected a persisted transcript anchor");
          }
          await waitForSessionTranscriptProjection(scope);
          const signal = new AbortController().signal;
          // The fork holds a model view captured at this point in the transcript.
          const fork = SessionManager.open(scope);
          await expect(readSessionForkPin(fork, anchor, model, signal)).resolves.toMatchObject({
            prefix: "Pinned system prompt",
            target,
            catalogWebSearchCategories: ["company", "people"],
          });

          const parent = SessionManager.openAsync(scope);
          await (await parent).appendMessageAsync({ role: "user", content: "later", timestamp: 3 });
          await waitForSessionTranscriptProjection(scope);

          await expect(readSessionForkPin(fork, anchor, model, signal)).resolves.toMatchObject({
            prefix: "Pinned system prompt",
            target,
            catalogWebSearchCategories: ["company", "people"],
          });
          await expect(
            readSessionForkPin(fork, anchor, { provider: "openai", model: "gpt-4" }, signal),
          ).resolves.toBeUndefined();
        });
      } finally {
        closeOpenClawAgentDatabasesForTest();
      }
    },
  );
});
