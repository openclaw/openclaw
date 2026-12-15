import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  findTranscriptEvent,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { parseUsageCostTranscriptRecord } from "../../infra/session-cost-usage-pricing.js";
import { scanMemoryUsageCostRollup } from "../../infra/session-cost-usage-rollup-scan.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { SessionManager } from "../sessions/session-manager.js";
import { persistAcpTurnTranscript, persistCliTurnTranscript } from "./transcript-persistence.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-coordination-fallback-");

async function createSession(body = "Write the report", subagent = false) {
  const cwd = sessionDirs.make();
  const sessionId = "test-session";
  const sessionEntry = { sessionId, updatedAt: Date.now() };
  const common = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${subagent ? "subagent:" : ""}${sessionId}`,
    storePath: path.join(cwd, "openclaw-agent.sqlite"),
    body,
    sessionEntry,
    sessionAgentId: "main",
    sessionCwd: cwd,
    config: {},
  };
  await upsertSessionEntryCore(common, sessionEntry);
  return { ...common, sessionStore: { [common.sessionKey]: sessionEntry } };
}

function assistantMessage(text: string) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

type TranscriptContext = Omit<Parameters<typeof persistCliTurnTranscript>[0], "result">;

function persist(runtime: string, common: TranscriptContext, finalText: string, hidden = false) {
  return runtime === "CLI"
    ? persistCliTurnTranscript({
        ...common,
        result: { payloads: [{ text: finalText }], meta: { durationMs: 0 } },
        skipUserTurn: hidden,
      })
    : persistAcpTurnTranscript({
        ...common,
        finalText,
        terminalOutcome: { reason: "completed", status: "ok" },
        prepareAssistantTranscriptMessage: hidden
          ? (message) => ({ ...message, display: true })
          : undefined,
      });
}

it.each([
  { runtime: "CLI", sourceTool: "sessions_send" },
  { runtime: "ACP", sourceTool: "sessions_send" },
  { runtime: "CLI", sourceTool: "subagent_settle", privateCompletion: true as const },
  { runtime: "ACP", sourceTool: "subagent_settle", privateCompletion: true as const },
])("hides $runtime $sourceTool fallback", async ({ runtime, sourceTool, privateCompletion }) => {
  const common = {
    ...(await createSession("Review the worker result")),
    privateCompletion,
    inputProvenance: {
      kind: "inter_session" as const,
      sourceTool,
      sourceRole: "subagent" as const,
    },
  };
  await persist(runtime, common, "Report received", true);
  const messages = SessionManager.open(common).buildSessionContext().messages;
  expect(messages).toHaveLength(runtime === "CLI" ? 1 : 2);
  expect(messages.at(-1)).toMatchObject(assistantMessage("Report received"));
  expect(messages.every((message) => Reflect.get(message, "display") === false)).toBe(true);
});

it.each(["CLI", "ACP"] as const)("recovers full %s answer after a later turn", async (runtime) => {
  const runId = `run-${runtime.toLowerCase()}-final`;
  const common = await createSession(undefined, true);
  const finalText = `${"line of the child report\n".repeat(400)}END-MARKER`;
  for (const turn of [
    { runId, finalText },
    { runId: `${runId}-later`, finalText: "A different turn's answer" },
  ]) {
    await persist(runtime, { ...common, runId: turn.runId }, turn.finalText);
  }
  const found = await findTranscriptEvent(common, { kind: "visible-final", runId });
  expect(found?.event).toMatchObject({
    message: { ...assistantMessage(finalText), __openclaw: { runId } },
  });
});

it.each([
  {
    name: "partial zero",
    cost: { total: 0 },
    costStatus: "unavailable" as const,
    status: "partial",
  },
  {
    name: "partial amount",
    cost: { total: 0.4 },
    costStatus: "unavailable" as const,
    status: "partial",
  },
  {
    name: "explicit unavailable amount",
    cost: { total: 0.4, status: "unavailable" as const },
    costStatus: "unavailable" as const,
    status: "unavailable",
  },
  {
    name: "missing amount",
    cost: undefined,
    costStatus: "unavailable" as const,
    status: "unavailable",
  },
  {
    name: "complete amount",
    cost: { total: 0.4 },
    costStatus: "complete" as const,
    status: undefined,
  },
])(
  "persists $name without upgrading its monetary completeness",
  async ({ cost, costStatus, status }) => {
    const common = await createSession();
    await persistCliTurnTranscript({
      ...common,
      result: {
        payloads: [{ text: "Finished the report." }],
        meta: {
          durationMs: 1,
          agentMeta: {
            sessionId: common.sessionId,
            provider: "synthetic-cli",
            model: "fixture",
            diagnosticUsage: { input: 150, output: 0, total: 150, cost, costStatus },
            lastCallUsage: { input: 20, output: 2, total: 22 },
          },
        },
      },
    });
    const message = SessionManager.open(common).buildSessionContext().messages.at(-1);
    if (!message || message.role !== "assistant") {
      throw new Error("Missing persisted assistant row");
    }
    const persistedCost = message.usage.cost;
    if (!persistedCost) {
      throw new Error("Missing persisted cost metadata");
    }
    expect(persistedCost.total).toBe(cost?.total ?? 0);
    expect(persistedCost.status).toBe(status);
    expect(message.usage.contextUsage).toEqual({
      state: "available",
      promptTokens: 20,
      totalTokens: 22,
    });
  },
);

it.each([
  { available: false, total: 0 },
  { available: false, total: 0.4 },
  { available: true, total: 0 },
])("retains cost without inventing measured tokens: %j", async ({ available, total }) => {
  const common = await createSession();
  await persistCliTurnTranscript({
    ...common,
    result: {
      payloads: [{ text: "Finished the report." }],
      meta: {
        durationMs: 1,
        agentMeta: {
          sessionId: common.sessionId,
          provider: "synthetic-cli",
          model: "fixture",
          diagnosticUsage: {
            ...(available ? { input: 0, output: 0, total: 0 } : {}),
            usageReport: { state: available ? "available" : "unavailable" },
            cost: { total, status: available ? "complete" : "partial" },
            costStatus: available ? "complete" : "unavailable",
          },
        },
      },
    },
  });
  const message = SessionManager.open(common).buildSessionContext().messages.at(-1);
  if (!message || message.role !== "assistant") {
    throw new Error("Missing persisted assistant row");
  }
  expect(message.usage.usageReport?.state).toBe(available ? "available" : "unavailable");
  const event = { type: "message", id: "cost-only", parentId: null, message };
  const parsed = parseUsageCostTranscriptRecord(event);
  expect(parsed?.usage === undefined).toBe(!available);
  expect(parsed?.costTotal).toBe(total);
  const eventJson = JSON.stringify(event);
  const rollup = await scanMemoryUsageCostRollup({
    file: {
      kind: "sqlite",
      filePath: "persisted-fixture",
      sourcePath: "persisted-fixture",
      sessionId: common.sessionId,
      size: Buffer.byteLength(eventJson),
      mtimeMs: 1,
      maxSeq: 1,
      eventCount: 1,
    },
    events: [{ seq: 1, eventJson }],
    pricingFingerprint: "fixture",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
  });
  expect(rollup.parsedRecords).toBe(available ? 1 : 0);
  expect(rollup.countedRecords).toBe(available ? 1 : 0);
  const bucket = Object.values(rollup.rollup.buckets)[0];
  expect(bucket?.totals).toMatchObject({
    totalTokens: 0,
    totalCost: total,
    missingCostEntries: available ? 0 : 1,
  });
});
