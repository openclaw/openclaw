import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import {
  appendSessionTranscriptMessageByIdentity,
  readSessionTranscriptEvents,
} from "../plugin-sdk/session-transcript-runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { aggregateSessionTranscriptUsage } from "./session-transcript-derived-readers.js";

const zeroAssistant = {
  role: "assistant",
  provider: "ollama",
  model: "llama3.2",
  usage: {
    input: 0,
    output: 0,
    totalTokens: 0,
    contextUsage: { state: "available" as const, promptTokens: 0, totalTokens: 0 },
  },
};
afterEach(clearRuntimeConfigSnapshot);

it.each([
  ["sqlite", true, true],
  ["artifact", true, true],
  ["artifact", false, true],
  ["artifact", false, false],
] as const)(
  "retains measured zero context from %s transcripts (billing=%s, context=%s)",
  (source, reported, measured) => {
    const usageReport = reported ? { state: "available" } : undefined;
    const snapshot = aggregateSessionTranscriptUsage(
      [
        {
          ...zeroAssistant,
          usage: {
            ...zeroAssistant.usage,
            usageReport,
            contextUsage: measured ? zeroAssistant.usage.contextUsage : undefined,
          },
        },
      ],
      source,
    );
    expect(snapshot).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(snapshot?.totalTokens).toBe(measured ? 0 : undefined);
    expect(snapshot?.totalTokensFresh).toBe(measured ? true : undefined);
    expect(snapshot?.usageReport).toEqual(usageReport);
  },
);

it.each(["sqlite", "artifact"] as const)(
  "preserves unmeasured input across %s transcript rows",
  (source) => {
    const samples = [
      { input: 100, cacheRead: 0 },
      { input: 1000 },
      {
        input: 200,
        cacheRead: 900,
        cacheTelemetry: { state: "unavailable" },
        cacheUnmeasuredInput: 200,
      },
    ];
    const usage = aggregateSessionTranscriptUsage(
      samples.map((sample) => ({ role: "assistant", usage: sample })),
      source,
    );
    expect(usage).toMatchObject({ inputTokens: 1300, cacheRead: 900, cacheUnmeasuredInput: 1200 });
  },
);

it.each(["sqlite", "artifact"] as const)(
  "keeps reported tokens but not a partial price in %s history",
  (source) => {
    const answer = { ...zeroAssistant, usage: { input: 20, output: 4, cost: { total: 0.01 } } };
    const partial = {
      ...answer,
      usage: { input: 6, output: 1, cost: { total: 0, status: "unavailable" } },
    };
    const snapshot = aggregateSessionTranscriptUsage([partial, answer], source);
    expect(snapshot).toMatchObject({ inputTokens: 26, outputTokens: 5, costStatus: "unavailable" });
    expect(snapshot?.costUsd).toBeUndefined();
    expect(aggregateSessionTranscriptUsage([answer], source)?.costUsd).toBe(0.01);
  },
);

it.each([321, 0, undefined])(
  "reads persisted compaction context %s without changing cumulative billing",
  (tokensAfter) =>
    withOpenClawTestState({ prefix: "compaction-usage-", applyEnv: false }, async (state) => {
      const scope = {
        agentId: "main",
        sessionId: "compaction-session",
        sessionKey: "agent:main:compaction",
        storePath: path.join(state.root, "sessions.json"),
      };
      setRuntimeConfigSnapshot({});
      await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 10 });
      const append = (eventId: string, message: Record<string, unknown>) =>
        appendSessionTranscriptMessageByIdentity({ ...scope, eventId, message });
      const identity = { provider: "openai", model: "gpt-5.6-luna" };
      const assistant = (input: number) => ({
        ...identity,
        role: "assistant",
        usage: {
          input,
          output: 10,
          contextUsage: { state: "available", promptTokens: input, totalTokens: input + 10 },
        },
      });
      await append("before", assistant(1000));
      await append("compacted", {
        ...identity,
        role: "custom",
        customType: "openclaw.context-compaction",
        usage: {
          contextUsage:
            tokensAfter === undefined
              ? { state: "unavailable" }
              : { state: "available", promptTokens: tokensAfter, totalTokens: tokensAfter },
        },
      });
      const snapshot = async () =>
        aggregateSessionTranscriptUsage(
          (await readSessionTranscriptEvents(scope)).map((event) =>
            isRecord(event) ? event.message : undefined,
          ),
          "sqlite",
        );
      const compacted = await snapshot();
      expect(compacted).toMatchObject({ inputTokens: 1000, outputTokens: 10 });
      expect(compacted?.usageReport).toBeUndefined();
      expect(compacted?.totalTokens).toBe(tokensAfter);
      expect(compacted?.totalTokensFresh).toBe(tokensAfter === undefined ? undefined : true);
      await append("after", assistant(400));
      expect(await snapshot()).toMatchObject({
        inputTokens: 1400,
        outputTokens: 20,
        totalTokens: 410,
        totalTokensFresh: true,
      });
    }),
);
