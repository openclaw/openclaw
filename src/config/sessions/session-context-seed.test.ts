import { expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { withSessionState } from "../../agents/sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { toolResult } from "../../agents/sessions/session-message-fixtures.test-support.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { readSessionContextSeed } from "./session-context-seed.js";
import { prepareSessionHistoryReadOperation } from "./session-history-read-operation.worker.js";

it("bounds full payload hydration at the native seed worker operation, not its output", async () => {
  await withSessionState("native-seed-read-boundary", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    for (let index = 0; index < 16; index++) {
      manager.appendMessage(
        makeUserMessage("seed-payload-" + index + ":" + "x".repeat(16_384), index),
      );
    }
    manager.appendMessage(makeUserMessage("recent seed request", 20));
    const full = manager.buildSessionContext().messages;
    const request = { maxBytes: 4096, beforeAdmittedUser: false };
    const expectedIdentity = readDatabasePathIdentitySync(scope.storePath);
    const bounded = await prepareSessionHistoryReadOperation({
      kind: "context-messages",
      target: scope,
      expectedIdentity,
      seed: request,
    });
    const unbounded = await prepareSessionHistoryReadOperation({
      kind: "context-messages",
      target: scope,
      expectedIdentity,
    });
    const measure = (run: () => unknown) => {
      const parse = JSON.parse;
      let count = 0;
      let bytes = 0;
      const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
        if (text.includes("seed-payload-")) {
          count++;
          bytes += Buffer.byteLength(text);
        }
        return parse(text, reviver);
      });
      try {
        const result = run();
        return { result, count, bytes };
      } finally {
        spy.mockRestore();
      }
    };
    const baseline = measure(unbounded);
    const candidate = measure(bounded);
    expect(baseline.count).toBe(16);
    // Only the first overflowing row and the first user goal, not all omitted bodies.
    expect(candidate.count).toBe(2);
    expect(candidate.bytes).toBeLessThan(baseline.bytes / 8);
    expect(candidate.result).toMatchObject({
      messages: boundContextEngineAssembly({ messages: full, estimatedTokens: 0 }, 4096, 1024)
        .messages,
      seed: { omittedCount: 16 },
    });
    expect(baseline.result).toMatchObject({ messages: full });
  });
});

it("preserves full-fidelity seed selection, tool pairs, summary and admitted-tail accounting", async () => {
  await withSessionState("native-seed-selection", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    const first = manager.appendMessage(makeUserMessage("old request " + "x".repeat(8192), 1));
    manager.appendMessage(
      makeAgentAssistantMessage({
        content: [
          { type: "toolCall", id: "read", name: "read", arguments: { path: "synthetic.txt" } },
        ],
      }),
    );
    manager.appendMessage(makeUserMessage("interleaved request", 2));
    manager.appendMessage({
      ...toolResult("full result", "read", 3),
      details: { evidence: "retained detail" },
    });
    manager.appendCompaction("preserve this summary", first, 100);
    const branch = manager.branchWithSummary(manager.getLeafId(), "preserve this branch summary");
    manager.branchWithSummary(branch, "");
    manager.appendMessage(makeUserMessage("recent request", 4));
    const admitted: PersistedUserTurnMessage = {
      ...makeUserMessage("admitted request", 5),
      idempotencyKey: "current:user",
    };
    manager.appendMessage(admitted);
    manager.appendMessage(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "current answer" }] }),
    );
    const full = manager.buildSessionContext().messages;
    const current = full.findIndex(
      (message) =>
        message.role === "user" && Reflect.get(message, "idempotencyKey") === "current:user",
    );
    expect(current).toBeGreaterThan(0);
    for (const beforeAdmittedUser of [false, true]) {
      for (const maxBytes of [512, 4096, 65536]) {
        const seed = {
          maxBytes,
          admittedKey: "current:user",
          beforeAdmittedUser,
        };
        const run = await prepareSessionHistoryReadOperation({
          kind: "context-messages",
          target: scope,
          expectedIdentity: readDatabasePathIdentitySync(scope.storePath),
          seed,
        });
        const result = run();
        const history = beforeAdmittedUser
          ? full.slice(0, current)
          : full.filter((_, index) => index !== current);
        const expected = boundContextEngineAssembly(
          { messages: history, estimatedTokens: 0 },
          maxBytes,
        ).messages;
        // The bounded suffix, after any fitting pin candidates from before it, in order.
        const pins = result.messages.slice(0, result.messages.length - expected.length);
        expect(result.messages.slice(pins.length)).toEqual(expected);
        const prior = history.slice(0, history.length - expected.length);
        const pinKeys = new Set(pins.map((message) => JSON.stringify(message)));
        expect(pins).toEqual(prior.filter((message) => pinKeys.has(JSON.stringify(message))));
        const summary = history.findLast((message) => message.role === "compactionSummary");
        // The newest summary is returned beside the messages, so it is not counted as omitted.
        const summaryOmitted =
          summary !== undefined &&
          !result.messages.some((message) => message.role === "compactionSummary");
        expect(result.seed).toMatchObject({
          omittedCount: history.length - result.messages.length - (summaryOmitted ? 1 : 0),
          summary,
        });
        expect(result.seed?.admittedUser).toEqual(beforeAdmittedUser ? full[current] : undefined);
        // Resident memory shares the exact same projection/selection owner.
        expect(readSessionContextSeed(manager.getBranch(), seed)).toEqual({
          messages: result.messages,
          seed: result.seed,
        });
      }
    }
  });
});

it("keeps a large first user goal that fits ahead of the newest turns and names every omitted turn", async () => {
  await withSessionState("native-seed-goal", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    // Over a quarter of the allowance, but it fits.
    const goalText = `GOAL: build the CSV parser ${"g".repeat(1_200)}`;
    const goalId = manager.appendMessage(makeUserMessage(goalText, 1));
    const middle = Array.from({ length: 8 }, (_, index) =>
      manager.appendMessage(makeUserMessage(`middle ${index} ${"x".repeat(1_000)}`, index + 2)),
    );
    const recentId = manager.appendMessage(makeUserMessage("recent request", 20));
    const result = readSessionContextSeed(manager.getBranch(), {
      maxBytes: 3_000,
      beforeAdmittedUser: false,
    });
    expect(result.messages[0]).toMatchObject({ content: goalText });
    expect(result.messages.at(-1)).toMatchObject({ content: "recent request" });
    expect(result.seed?.messageIds[0]).toBe(goalId);
    expect(result.seed?.messageIds.at(-1)).toBe(recentId);
    expect(result.seed?.omittedIds).toEqual(
      middle.filter((id) => !result.seed?.messageIds.includes(id)),
    );
    expect(result.seed?.omittedCount).toBe(result.seed?.omittedIds.length);
  });
});

it("hydrates the newest turns at the full allowance beside a near-cap goal", async () => {
  await withSessionState("native-seed-near-cap-goal", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    const goalText = `GOAL: ${"g".repeat(2_700)}`;
    manager.appendMessage(makeUserMessage(goalText, 1));
    manager.appendMessage(makeUserMessage(`middle ${"x".repeat(2_700)}`, 2));
    manager.appendMessage(makeUserMessage("recent request", 3));
    manager.appendMessage(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "recent answer" }] }),
    );
    const result = readSessionContextSeed(manager.getBranch(), {
      maxBytes: 3_000,
      beforeAdmittedUser: false,
    });
    // The caller's selectHandoff packs goal, recent pins and pointer; the reader must not
    // pre-shrink the recent tail to make room for the goal.
    expect(result.messages.map((message) => Reflect.get(message, "content"))).toEqual([
      goalText,
      "recent request",
      [{ type: "text", text: "recent answer" }],
    ]);
    expect(result.seed?.omittedCount).toBe(1);
  });
});

it("stubs long tool results only for a handoff that asks", async () => {
  await withSessionState("native-seed-tool-receipt", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    manager.appendMessage(makeUserMessage("who finished the deploy?", 1));
    manager.appendMessage(
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id: "log", name: "read", arguments: { path: "log" } }],
      }),
    );
    const receipt = `deploy completed by the release job ${"r".repeat(5_000)}`;
    manager.appendMessage(toolResult(receipt, "log", 2));
    const bodyOf = (stubToolResults?: boolean) =>
      JSON.stringify(
        readSessionContextSeed(manager.getBranch(), {
          maxBytes: 64_000,
          beforeAdmittedUser: false,
          stubToolResults,
        }).messages.find((message) => message.role === "toolResult"),
      );
    // Group participation reads full receipts; a model handoff reads a lookup stub.
    expect(bodyOf()).toContain(receipt);
    expect(bodyOf(true)).not.toContain(receipt);
  });
});

it("keeps the goal and newest reply when an oversized user turn sits between them", async () => {
  await withSessionState("native-seed-oversized-user", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    manager.appendMessage(makeUserMessage("GOAL: short goal", 1));
    manager.appendMessage(makeUserMessage(`pasted log ${"x".repeat(8_000)}`, 2));
    manager.appendMessage(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "the log shows a timeout" }] }),
    );
    const result = readSessionContextSeed(manager.getBranch(), {
      maxBytes: 4_000,
      beforeAdmittedUser: false,
    });
    expect(result.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(result.messages)).toContain("the log shows a timeout");
    expect(result.seed?.omittedCount).toBe(1);
  });
});

it("counts a separately returned compaction summary once", async () => {
  await withSessionState("native-seed-summary-count", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    const first = manager.appendMessage(makeUserMessage("old request", 1));
    manager.appendCompaction("summary of the old work", first, 100);
    for (let index = 0; index < 6; index++) {
      manager.appendMessage(makeUserMessage(`turn ${index} ${"x".repeat(1_000)}`, index + 2));
    }
    const result = readSessionContextSeed(manager.getBranch(), {
      maxBytes: 2_500,
      beforeAdmittedUser: false,
    });
    expect(result.seed?.summary).toMatchObject({ role: "compactionSummary" });
    expect(result.messages.some((message) => message.role === "compactionSummary")).toBe(false);
    // Omitted: user turns only; the summary is delivered beside them, not omitted.
    expect(result.seed?.omittedCount).toBe(result.seed?.omittedIds.length);
  });
});
