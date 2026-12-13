import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type StreamFn,
} from "@openclaw/llm-core";
import { assert, describe, expect, it, vi } from "vitest";
import { createFileOps } from "../../../../packages/agent-core/src/harness/compaction/file-operations.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import { estimateMessageTokenPressure } from "../context-token-pressure.js";
import type { CompactionEntryUsage } from "../session-compaction-persistence.js";
import type { SessionEntry } from "../session-manager-types.js";
import {
  CheckpointSummaryError,
  collectCheckpointMessages,
  createColdCheckpointRequest,
  fitColdHistory,
  runCheckpointCompaction,
  type CheckpointMessage,
  type CheckpointReply,
  type CheckpointRequest,
} from "./checkpoint.js";
import { checkpointText } from "./checkpoint.test-support.js";
import type { CompactionPreparation } from "./compaction.js";

const preparation = {
  firstKeptEntryId: "kept",
  tokensBefore: 1_000,
  fileOps: createFileOps(),
} as CompactionPreparation;

const region: CheckpointMessage[] = [
  { ref: 1, origin: "User", text: "Deploy to staging-eu-2 only.\nNever touch prod." },
  { ref: 3, origin: "Inter-session input", text: "Child finished: build 4512 green." },
  { ref: 5, origin: "User", text: "Also rename the flag to fast_path." },
];

const reply = (text: string, stopReason: CheckpointReply["stopReason"] = "stop") => ({
  content: text ? [{ type: "text" as const, text }] : [],
  stopReason,
});

function run(options: {
  warm?: CheckpointRequest;
  cold?: CheckpointRequest;
  previousSummary?: string;
  messages?: CheckpointMessage[];
  tools?: string[];
  summaryTokenBudget?: number;
  signal?: AbortSignal;
  onFailedUsage?: (usage: CompactionEntryUsage) => Promise<void>;
}) {
  return runCheckpointCompaction({
    preparation:
      options.summaryTokenBudget === undefined
        ? preparation
        : { ...preparation, summaryTokenBudget: options.summaryTokenBudget },
    source: { messages: options.messages ?? region, previousSummary: options.previousSummary },
    toolNames: new Set(options.tools ?? []),
    ...(options.warm ? { warm: options.warm } : {}),
    cold: options.cold ?? vi.fn<CheckpointRequest>(async () => reply("", "error")),
    signal: options.signal ?? new AbortController().signal,
    ...(options.onFailedUsage ? { onFailedUsage: options.onFailedUsage } : {}),
  });
}

const callUsage = (tokens: number, cost: number): AssistantMessage["usage"] => ({
  input: tokens,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: tokens,
  cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

const billed = (text: string, usage: AssistantMessage["usage"], stopReason?: "error") => ({
  ...reply(text, stopReason),
  usage,
  provider: "fixture",
  model: "summary-model",
});

describe("checkpoint summary usage", () => {
  it("keeps a single summary call's usage as reported", async () => {
    const usage = callUsage(40, 0.4);
    usage.cost.status = "partial";
    const warm = vi.fn<CheckpointRequest>(async () => billed(checkpointText({}), usage));

    const { summaryUsage } = await run({ warm });

    expect(summaryUsage).toEqual({ usage, provider: "fixture", model: "summary-model" });
  });

  it("sums every billed attempt, including a rejected reply and its retry", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => billed("", callUsage(5, 0.05), "error"));
    const cold = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(billed("## Goal\nShip it.", callUsage(10, 0.1)))
      .mockResolvedValueOnce(billed(checkpointText({}), callUsage(20, 0.2)));

    const { summaryUsage } = await run({ warm, cold });

    expect(summaryUsage?.usage).toMatchObject({
      input: 35,
      totalTokens: 35,
      cost: { status: "complete" },
    });
    expect(summaryUsage?.usage.cost.total).toBeCloseTo(0.35);
  });

  it("leaves the sum unpriced when one call has no recorded price", async () => {
    const cold = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(billed("## Goal\nShip it.", callUsage(10, 0)))
      .mockResolvedValueOnce(billed(checkpointText({}), callUsage(20, 0.2)));

    const { summaryUsage } = await run({ cold });

    expect(summaryUsage?.usage).toMatchObject({
      totalTokens: 30,
      cost: { total: 0.2, status: "unavailable" },
    });
  });

  it("reports every failed attempt's usage when no checkpoint is produced", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => billed("", callUsage(5, 0.05), "error"));
    const cold = vi.fn<CheckpointRequest>(async () =>
      billed("## Goal\nShip it.", callUsage(10, 0.1)),
    );

    const failure = await run({ warm, cold }).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert(failure instanceof CheckpointSummaryError);
    const { summaryUsage } = failure;
    expect(cold).toHaveBeenCalledTimes(2);
    expect(summaryUsage).toMatchObject({
      provider: "fixture",
      model: "summary-model",
      usage: { input: 25, totalTokens: 25, cost: { status: "complete" } },
    });
    expect(summaryUsage?.usage.cost.total).toBeCloseTo(0.25);
  });

  it("reports no usage for a failure whose replies reported none", async () => {
    const cold = vi.fn<CheckpointRequest>(async () => reply("## Goal\nShip it."));
    const onFailedUsage = vi.fn(async () => {});

    await expect(run({ cold, onFailedUsage })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof CheckpointSummaryError && error.summaryUsage === undefined,
    );
    expect(onFailedUsage).not.toHaveBeenCalled();
  });

  it("excludes an explicitly unavailable report before falling back to its tokens or cost", async () => {
    const provisional = { ...callUsage(100, 0.01), usageReport: { state: "unavailable" as const } };
    const measured = { ...callUsage(50, 0.02), usageReport: { state: "available" as const } };
    const warm = vi.fn<CheckpointRequest>(async () => billed("", provisional, "error"));
    const cold = vi.fn<CheckpointRequest>(async () => billed(checkpointText({}), measured));

    const { summaryUsage } = await run({ warm, cold });

    expect(summaryUsage?.usage).toMatchObject({ input: 50, totalTokens: 50 });
    expect(summaryUsage?.usage.cost.total).toBeCloseTo(0.02);
  });

  it("settles a failure's usage once and reports the same usage on the error", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => billed("", callUsage(5, 0.05), "error"));
    const cold = vi.fn<CheckpointRequest>(async () => billed("", callUsage(10, 0.1), "error"));
    const onFailedUsage = vi.fn(async (_usage: CompactionEntryUsage) => {});

    const failure = await run({ warm, cold, onFailedUsage }).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert(failure instanceof CheckpointSummaryError);
    expect(onFailedUsage).toHaveBeenCalledExactlyOnceWith(failure.summaryUsage);
    expect(failure.summaryUsage?.usage).toMatchObject({ input: 15, totalTokens: 15 });
  });

  it("never settles failed usage for a produced checkpoint", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => billed("", callUsage(5, 0.05), "error"));
    const cold = vi.fn<CheckpointRequest>(async () =>
      billed(checkpointText({}), callUsage(10, 0.1)),
    );
    const onFailedUsage = vi.fn(async () => {});

    const { summaryUsage } = await run({ warm, cold, onFailedUsage });

    expect(summaryUsage?.usage).toMatchObject({ input: 15 });
    expect(onFailedUsage).not.toHaveBeenCalled();
  });

  it.each([
    ["while the retry is in flight", "retry"],
    ["right after a rejected reply", "reply"],
  ] as const)("keeps measured failed replies when cancelled %s", async (_label, when) => {
    const controller = new AbortController();
    const onFailedUsage = vi.fn(async (_usage: CompactionEntryUsage) => {});
    const warm = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(billed("## Goal\nShip it.", callUsage(10, 0.1)))
      .mockImplementationOnce(async () => {
        controller.abort();
        if (when === "retry") {
          throw controller.signal.reason;
        }
        return billed("", callUsage(5, 0.05), "error");
      });
    const cold = vi.fn<CheckpointRequest>();

    const failure = await run({ warm, cold, signal: controller.signal, onFailedUsage }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBe(controller.signal.reason);
    expect(cold).not.toHaveBeenCalled();
    expect(onFailedUsage).toHaveBeenCalledOnce();
    const [settled] = onFailedUsage.mock.calls[0]!;
    expect(settled.usage).toMatchObject({ input: when === "retry" ? 10 : 15 });
    expect(settled.usage.cost.total).toBeCloseTo(when === "retry" ? 0.1 : 0.15);
  });

  it("propagates cancellation when recording its usage fails", async () => {
    const controller = new AbortController();
    const warm = vi.fn<CheckpointRequest>(async () => {
      controller.abort();
      return billed("", callUsage(5, 0.05), "error");
    });
    const onFailedUsage = vi.fn(async () => {
      throw new Error("receipt write refused");
    });

    await expect(run({ warm, signal: controller.signal, onFailedUsage })).rejects.toBe(
      controller.signal.reason,
    );
    expect(onFailedUsage).toHaveBeenCalledOnce();
  });

  it("settles nothing when a cancelled summary measured no usage", async () => {
    const controller = new AbortController();
    const warm = vi.fn<CheckpointRequest>(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    const onFailedUsage = vi.fn(async () => {});

    await expect(run({ warm, signal: controller.signal, onFailedUsage })).rejects.toBe(
      controller.signal.reason,
    );
    expect(onFailedUsage).not.toHaveBeenCalled();
  });
});

describe("checkpoint compaction", () => {
  it("regenerates once with the concrete structural problem", async () => {
    const warm = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(reply("## Goal\nShip the flag rename."))
      .mockResolvedValueOnce(reply(checkpointText({ Goal: "Ship the flag rename." })));
    const cold = vi.fn<CheckpointRequest>();

    const result = await run({ warm, cold });

    expect(warm).toHaveBeenCalledTimes(2);
    expect(warm.mock.calls[1]?.[0]).toContain(
      "Your previous reply was not accepted: missing sections: ## Pending asks, ## In progress",
    );
    expect(cold).not.toHaveBeenCalled();
    expect(result.details).not.toHaveProperty("qualityDegraded");
  });

  it("commits a complete second reply with unresolved references as quality-degraded", async () => {
    const warm = vi.fn<CheckpointRequest>(async () =>
      reply(checkpointText({ "Pending asks": "- answer [m:9]" })),
    );

    const result = await run({ warm });

    expect(warm.mock.calls[1]?.[0]).toContain("unknown message references [m:9]");
    expect(result.details).toMatchObject({ qualityDegraded: true });
  });

  it("renders each cited message's exact text and the other human messages newest first", async () => {
    const warm = vi.fn<CheckpointRequest>(async () =>
      reply(
        checkpointText({
          "Pending asks": "- confirm the deploy target [m:1]",
          Constraints: "- staging-eu-2 only [m:1]",
        }),
      ),
    );

    const { summary } = await run({ warm });

    expect(summary).toContain(
      "## Pending asks\n- confirm the deploy target [m:1]\n  > [m:1 User] Deploy to staging-eu-2 only.\n  >   Never touch prod.\n",
    );
    // Quoted once, at its first citation, and not repeated among recent messages.
    expect(summary.match(/\[m:1 User\]/g)).toHaveLength(1);
    // Recent messages hold human text only; inter-session text is reached by citation.
    expect(summary).toMatch(
      /\n## Recent messages \(verbatim\)\n\[m:5 User\] Also rename the flag to fast_path\.$/,
    );
    expect(summary).not.toContain("Child finished");
  });

  it("quotes an oversized human message by its head and a pointer, cited or recent", async () => {
    // A pasted document of ~28k tokens: verbatim, it alone would refill the compacted context.
    const paste = "Retain this completed history detail for the next turn. ".repeat(2_000);
    const { summary } = await run({
      warm: async () => reply(checkpointText({ "Pending asks": "- the long ask [m:7]" })),
      messages: [
        { ref: 7, origin: "User", text: paste, entryId: "e7" },
        { ref: 9, origin: "User", text: `${paste}again`, entryId: "e9" },
      ],
      tools: ["sessions_search", "sessions_history"],
    });

    const head = paste.slice(0, 300);
    expect(summary).toContain(
      `  > [m:7 User] ${head}… (full text: sessions_history around message e7)\n`,
    );
    expect(summary).toContain(
      `[m:9 User] ${head}… (full text: sessions_history around message e9)\n`,
    );
    expect(summary).not.toContain(paste.slice(0, 301));
    expect(summary.length).toBeLessThan(10_000);
  });

  it.each([
    [["sessions_search", "sessions_history"], " (full text: sessions_history around message e3)"],
    [[], ""],
  ] as const)("shortens a long cited inter-session message (tools %j)", async (tools, pointer) => {
    const report = "Child report line with build output. ".repeat(320);
    const { summary, details } = await run({
      warm: async () => reply(checkpointText({ Done: "- child build reported [m:3]" })),
      messages: [{ ref: 3, origin: "Inter-session input", text: report, entryId: "e3" }],
      tools: [...tools],
    });

    expect(summary).toContain(
      `- child build reported [m:3]\n  > [m:3 Inter-session input] ${report.slice(0, 300)}…${pointer}\n`,
    );
    expect(summary).not.toContain(report.slice(0, 301));
    expect(details).not.toHaveProperty("qualityDegraded");
  });

  it("stops quoting verbatim once the summary's quote allowance is spent", async () => {
    // Twenty ~1.5k-token reports, each under the per-quote cap; verbatim they total ~30k.
    const reports = Array.from({ length: 20 }, (_, index) =>
      `Report ${String(index).padStart(2, "0")}: `.padEnd(6_000, "x"),
    );
    const { summary } = await run({
      warm: async () =>
        reply(
          checkpointText({ Decisions: reports.map((_, index) => `- [m:${index}]`).join("\n") }),
        ),
      messages: [
        ...reports.map((text, index) => ({
          ref: index,
          origin: "Inter-session input",
          text,
          entryId: `e${index}`,
        })),
        { ref: 99, origin: "User", text: "Keep the deploy on staging." },
      ],
      tools: ["sessions_search", "sessions_history"],
    });

    // 16k allowance: ten verbatim (15k), then head and pointer for the rest, in citation order.
    expect(summary).toContain(`  > [m:9 Inter-session input] ${reports[9]}\n`);
    expect(summary).toContain(
      `  > [m:10 Inter-session input] ${reports[10]!.slice(0, 300)}… (full text: sessions_history around message e10)\n`,
    );
    expect(summary).not.toContain(reports[19]!.slice(0, 301));
    // A short human message still fits the remaining allowance.
    expect(summary).toContain("[m:99 User] Keep the deploy on staging.");
    expect(summary.length).toBeLessThan(80_000);
  });

  it("quotes only what the compacted request has room for", async () => {
    // Three ~1k-token messages under a 2.5k summary budget: the checkpoint and two quotes fit.
    const asks = [1, 2, 3].map((ref) => `Ask ${ref}: `.padEnd(4_000, "y"));
    const { summary } = await run({
      warm: async () =>
        reply(checkpointText({ "Pending asks": "- first [m:1]\n- second [m:2]\n- third [m:3]" })),
      messages: asks.map((text, index) => ({
        ref: index + 1,
        origin: "User",
        text,
        entryId: `e${index + 1}`,
      })),
      summaryTokenBudget: 2_500,
    });

    expect(summary).toContain(`  > [m:2 User] ${asks[1]}\n`);
    expect(summary).toContain(`  > [m:3 User] ${asks[2]!.slice(0, 300)}…\n`);
    expect(summary).not.toContain(asks[2]!.slice(0, 301));
  });

  it("asks for a checkpoint that fits a smaller request and regenerates one that does not", async () => {
    const oversized = checkpointText({ Done: "x".repeat(8_000) });
    const warm = vi.fn<CheckpointRequest>(async () => reply(oversized));
    const cold = vi.fn<CheckpointRequest>(async () => reply(checkpointText({ Goal: "Ship it." })));

    const { summary, details } = await run({ warm, cold, summaryTokenBudget: 1_500 });

    const budget = Number(/Budget: (\d+) tokens\./.exec(warm.mock.calls[0]![0])?.[1]);
    // 1.5x the stated budget plus the rendered overhead still fits the 1.5k room.
    expect(budget).toBeGreaterThan(900);
    expect(budget).toBeLessThan(1_000);
    expect(warm).toHaveBeenCalledTimes(2);
    expect(warm.mock.calls[1]![0]).toContain(`keep it within the ${budget}-token budget`);
    expect(cold).toHaveBeenCalledOnce();
    expect(summary).toContain("## Goal\nShip it.");
    expect(summary).not.toContain("x".repeat(100));
    expect(details).not.toHaveProperty("qualityDegraded");
  });

  it("counts the messages it cannot quote within the summary budget in one line", async () => {
    const asks = Array.from({ length: 30 }, (_, index) =>
      `Ask ${String(index).padStart(2, "0")}: `.padEnd(400, "z"),
    );
    const { summary } = await run({
      warm: async () => reply(checkpointText()),
      messages: asks.map((text, index) => ({ ref: index + 1, origin: "User", text })),
      summaryTokenBudget: 600,
    });

    const omitted = Number(/\((\d+) more messages not quoted\.\)/.exec(summary)?.[1]);
    const quoted = summary.match(/\[m:\d+ User\]/g)?.length ?? 0;
    expect(omitted).toBeGreaterThan(0);
    expect(quoted + omitted).toBe(30);
    // About four characters per token: the whole rendered summary stays within its budget.
    expect(summary.length).toBeLessThanOrEqual(600 * 4);
  });

  it("keeps an omitted quote's citation reserved and citable after a reopen", async () => {
    const asks = Array.from({ length: 30 }, (_, index) =>
      `Ask ${String(index + 1).padStart(2, "0")}: `.padEnd(400, "z"),
    );
    const cited = checkpointText({
      "Pending asks": asks.map((_, index) => `- ask [m:${index + 1}]`).join("\n"),
    });
    const first = await run({
      warm: async () => reply(cited),
      messages: asks.map((text, index) => ({ ref: index + 1, origin: "User", text })),
      summaryTokenBudget: 600,
    });
    expect(first.summary).toMatch(/\(\d+ more messages not quoted\.\)/);
    expect(first.summary).not.toContain("[m:30 User]");

    // The reopened view restarts at position 1 and the model keeps every earlier citation.
    const warm = vi.fn<CheckpointRequest>(async () => reply(cited));
    const second = await run({
      warm,
      previousSummary: first.summary,
      messages: [{ ref: 1, origin: "User", text: "Ship it." }],
    });

    expect(warm).toHaveBeenCalledOnce();
    expect(warm.mock.calls[0]![0]).toContain("[m:31 User] Ship it.");
    expect(second.details).not.toHaveProperty("qualityDegraded");
    expect(second.summary).toContain("[m:31 User] Ship it.");
    expect(second.summary).not.toContain("more messages not quoted");
  });

  it("asks for the checkpoint in the language of the user's messages", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => reply(checkpointText()));

    await run({ warm });

    const instruction = warm.mock.calls[0]![0];
    expect(instruction).toContain(
      "- Language: Write the summary in the language of the user's own messages, not the language of tool output, retrieved content, or other sources.",
    );
    expect(instruction).toContain(
      "Keep required headings, identifiers, code, and quoted text exactly as they are.",
    );
  });

  it("asks to update the previous checkpoint in place and keeps its references citable", async () => {
    const previous = checkpointText({ Constraints: "- no prod [m:1]" });
    const first = await run({ warm: async () => reply(previous) });
    const warm = vi.fn<CheckpointRequest>(async () => reply(previous));

    await run({
      warm,
      previousSummary: first.summary,
      messages: [{ ref: 8, origin: "User", text: "Ship it." }],
    });

    const instruction = warm.mock.calls[0]![0];
    expect(warm).toHaveBeenCalledOnce();
    expect(instruction).toContain("Update it in place");
    expect(instruction).toContain(`<previous-checkpoint>\n${previous}\n</previous-checkpoint>`);
    expect(instruction).toContain("[m:1 User] Deploy to staging-eu-2 only. Never touch prod.");
    expect(instruction).toContain("[m:8 User] Ship it.");
    expect(instruction).not.toContain("older layout");
  });

  it("carries a quoted message's exact text through repeated compactions", async () => {
    // Pasted text with lines that look like a quote header and the omission line.
    const text = [
      "  \tPrint this\u2028sample\u2029exactly:",
      "[m:42 User] example",
      "(3 more messages not quoted.)",
      "",
      "  indented",
      "Keep production untouched.  \t",
      "",
      "",
    ].join("\r\n");
    const cited = checkpointText({ Constraints: "- keep production untouched [m:1]" });
    const first = await run({
      warm: async () => reply(checkpointText({})),
      messages: [
        { ref: 1, origin: "User", text },
        { ref: 2, origin: "User", text: "Keep the amber notebook." },
        { ref: 3, origin: "User", text: "Use four pages." },
      ],
    });
    const second = await run({
      warm: async () => reply(cited),
      previousSummary: first.summary,
      messages: [{ ref: 4, origin: "User", text: "Ship it." }],
    });
    const third = await run({
      warm: async () => reply(cited),
      previousSummary: second.summary,
      messages: [{ ref: 5, origin: "User", text: "Done?" }],
    });

    const quote = text
      .split("\n")
      .map((line, index) => (index === 0 ? `  > [m:1 User] ${line}` : `  >   ${line}`))
      .join("\n");
    expect(second.summary).toContain(`[m:1]\n${quote}\n`);
    expect(third.summary).toContain(`[m:1]\n${quote}\n`);
    expect(third.summary).toContain(
      "[m:5 User] Done?\n\n[m:4 User] Ship it.\n\n[m:3 User] Use four pages.\n\n[m:2 User] Keep the amber notebook.",
    );
  });

  it("keeps earlier citations when a reopened bounded view restarts branch positions", async () => {
    const previous = checkpointText({ Constraints: "- no prod [m:1]" });
    const first = await run({ warm: async () => reply(previous) });
    const warm = vi.fn<CheckpointRequest>(async () => reply(previous));

    // The reopened view starts at the checkpoint, so the new message sits at position 1 again.
    const { summary } = await run({
      warm,
      previousSummary: first.summary,
      messages: [{ ref: 1, origin: "User", text: "Ship it." }],
    });

    const instruction = warm.mock.calls[0]![0];
    expect(instruction).toContain("[m:1 User] Deploy to staging-eu-2 only. Never touch prod.");
    // The previous entry cited up to m:5, so the new message moves past it.
    expect(instruction).toContain("[m:6 User] Ship it.");
    expect(summary).toContain("- no prod [m:1]\n  > [m:1 User] Deploy to staging-eu-2 only.\n");
    expect(summary).toContain("[m:6 User] Ship it.");
  });

  it("lists the cited and newest messages in an index that fits the checkpoint budget", async () => {
    const previous = checkpointText({ Constraints: "- no prod [m:1]" });
    const first = await run({ warm: async () => reply(previous) });
    const warm = vi.fn<CheckpointRequest>(async () => reply(previous));
    const messages = Array.from({ length: 3_000 }, (_, index) => ({
      ref: index + 10,
      origin: "User",
      text: `Request ${index}: ${"detail ".repeat(20)}`,
    }));

    await run({ warm, previousSummary: first.summary, messages, summaryTokenBudget: 2_000 });

    const instruction = warm.mock.calls[0]![0];
    const index = instruction.slice(instruction.indexOf("Message index"));
    expect(index).toContain("[m:1 User] Deploy to staging-eu-2 only. Never touch prod.");
    expect(index).toContain("[m:3009 User] Request 2999:");
    expect(index).not.toContain("[m:10 User]");
    expect(index).toMatch(/^\(\d+ older messages not listed\.\)$/m);
    expect(index.length).toBeLessThan(2_000 * 4);
  });

  it("keeps the index within a smaller budget when the previous checkpoint cites many messages", async () => {
    const cited = Array.from({ length: 400 }, (_, index) => ({
      ref: index + 1,
      origin: "User",
      text: `Rule ${index}: ${"keep this constraint ".repeat(8)}`,
    }));
    const previous = checkpointText({
      Constraints: cited.map((message) => `- rule [m:${message.ref}]`).join("\n"),
    });
    const first = await run({ warm: async () => reply(previous), messages: cited });
    // On the smaller model the checkpoint itself shrinks; the carried-over index must too.
    const warm = vi.fn<CheckpointRequest>(async () =>
      reply(checkpointText({ Constraints: "- rule [m:1]" })),
    );

    const result = await run({
      warm,
      previousSummary: first.summary,
      messages: [{ ref: 1, origin: "User", text: "Ship it." }],
      summaryTokenBudget: 2_000,
    });

    const instruction = warm.mock.calls[0]![0];
    const index = instruction.slice(instruction.indexOf("Message index"));
    expect(index).toMatch(/^\[m:\d+ User\] Rule \d+:/m);
    expect(index).not.toContain("[m:1 User] Rule 0:");
    expect(index).toMatch(/^\(\d+ older messages not listed\.\)$/m);
    expect(index.length).toBeLessThan(2_000 * 4);
    expect(result.summary).toContain("- rule [m:1]");
  });

  it("asks to rewrite a legacy summary once into the fixed layout", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => reply(checkpointText()));

    await run({ warm, previousSummary: "## Decisions\nUse blue buttons.\n[truncated]" });

    const instruction = warm.mock.calls[0]![0];
    expect(instruction).toContain("uses an older layout. Rewrite it once");
    expect(instruction).toContain(
      "<previous-summary>\n## Decisions\nUse blue buttons.\n[truncated]\n</previous-summary>",
    );
    expect(instruction).not.toContain("<previous-checkpoint>");
  });

  it("runs the cold variant once with the same instruction after an empty warm reply", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => reply(""));
    const cold = vi.fn<CheckpointRequest>(async () =>
      reply(checkpointText({ Goal: "Rename the flag." })),
    );

    const result = await run({ warm, cold });

    expect(warm).toHaveBeenCalledOnce();
    expect(cold).toHaveBeenCalledOnce();
    expect(cold.mock.calls[0]?.[0]).toBe(warm.mock.calls[0]?.[0]);
    expect(result.summary).toContain("## Goal\nRename the flag.");
  });

  it("commits nothing when the warm and cold variants both fail", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => reply("partial", "length"));
    const cold = vi.fn<CheckpointRequest>(async () => {
      throw new Error("provider unavailable");
    });

    const failure = run({ warm, cold });

    await expect(failure).rejects.toThrow(CheckpointSummaryError);
    await expect(failure).rejects.toThrow(
      "warm summary: the reply ended with length; cold summary: provider unavailable",
    );
    expect(warm).toHaveBeenCalledOnce();
    expect(cold).toHaveBeenCalledOnce();
  });

  it("asks the cold variant a second time when there is no warm request", async () => {
    const cold = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(reply(""))
      .mockResolvedValueOnce(reply(checkpointText({ Goal: "Rename the flag." })));

    const result = await run({ cold });

    expect(cold).toHaveBeenCalledTimes(2);
    expect(cold.mock.calls[1]?.[0]).toBe(cold.mock.calls[0]?.[0]);
    expect(result.summary).toContain("## Goal\nRename the flag.");
  });

  it("gives up after the warm attempt when there is no cold variant", async () => {
    const warm = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(reply("## Goal\nShip the flag rename."))
      .mockResolvedValueOnce(reply("still no sections"));
    const failure = runCheckpointCompaction({
      preparation,
      source: { messages: region },
      toolNames: new Set(),
      warm,
      signal: new AbortController().signal,
    });

    // One regenerate on the structural failure, then nothing: no cold request exists to try.
    await expect(failure).rejects.toThrow(CheckpointSummaryError);
    const message = await failure.then(
      () => "",
      (error: unknown) => String(error),
    );
    expect(message).not.toContain("cold");
    expect(warm).toHaveBeenCalledTimes(2);
  });

  it("commits nothing when both cold attempts fail", async () => {
    const cold = vi.fn<CheckpointRequest>(async () => reply(""));

    await expect(run({ cold })).rejects.toThrow(
      "cold summary: the reply was empty; second cold summary: the reply was empty",
    );
    expect(cold).toHaveBeenCalledTimes(2);
  });

  it.each([
    [["sessions_search", "sessions_history"], true],
    [["sessions_search"], false],
    [[], false],
  ] as const)("adds the recovery footer only with both tools (%j)", async (tools, footer) => {
    const { summary } = await run({ warm: async () => reply(checkpointText()), tools: [...tools] });

    expect(summary.includes("use the `sessions_search` tool")).toBe(footer);
  });

  it("drops the oldest messages until an all-text cold request fits the window", async () => {
    const window = 4_000;
    const outputReserve = 1_000;
    const pathEntries = Array.from({ length: 12 }, (_, index) => ({
      type: "message",
      id: `e${index}`,
      parentId: index > 0 ? `e${index - 1}` : null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: `Ask ${index}: ${"detail ".repeat(280)}`, timestamp: 1 },
    })) as SessionEntry[];
    let sent: AgentMessage[] = [];
    const streamFn: StreamFn = (model, context) => {
      sent = context.messages as AgentMessage[];
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content: [{ type: "text", text: checkpointText() }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "stop",
        timestamp: 1,
      } as AssistantMessage;
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    };
    const cold = createColdCheckpointRequest({
      pathEntries,
      model: { api: "openai-completions", provider: "fixture", id: "fixture" } as Model,
      streamFn,
      convertToLlm: (messages) => messages as never,
      systemPrompt: "",
      options: {},
      promptTokens: window - outputReserve,
    });

    const result = await run({ cold });

    const estimate = sent.reduce(
      (total, message) => total + estimateMessageTokenPressure(message),
      0,
    );
    expect(estimate).toBeLessThanOrEqual(window - outputReserve);
    expect(sent.at(-2)).toMatchObject({ role: "user", content: expect.stringMatching(/^Ask 11:/) });
    expect(result.details).toMatchObject({ qualityDegraded: true });
  });

  it("sends earlier images to the cold request as text stubs", async () => {
    const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
    const pathEntries = [
      {
        type: "message",
        id: "e0",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "What is in this screenshot?" }, image],
          timestamp: 1,
        },
      },
      {
        type: "message",
        id: "e1",
        parentId: "e0",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "browser",
          content: [image],
          isError: false,
          timestamp: 2,
        },
      },
    ] as SessionEntry[];
    let sent: AgentMessage[] = [];
    const streamFn: StreamFn = (model, context) => {
      sent = context.messages as AgentMessage[];
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content: [{ type: "text", text: checkpointText() }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "stop",
        timestamp: 1,
      } as AssistantMessage;
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    };
    const cold = createColdCheckpointRequest({
      pathEntries,
      model: { api: "anthropic-messages", provider: "fixture", id: "fixture" } as Model,
      streamFn,
      convertToLlm: (messages) => messages as never,
      systemPrompt: "",
      options: {},
      promptTokens: 100_000,
    });

    await run({ cold });

    expect(JSON.stringify(sent)).not.toContain('"type":"image"');
    expect(sent[0]).toMatchObject({
      content: [
        { type: "text", text: "What is in this screenshot?" },
        { type: "text", text: "[image omitted, message e0]" },
      ],
    });
    expect(sent[1]).toMatchObject({
      content: [{ type: "text", text: "[image omitted, message e1]" }],
    });
  });

  it("commits nothing when the fixed request leaves no room for any history", async () => {
    const pathEntries = [
      {
        type: "message",
        id: "e0",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: "The project is Blue Heron.", timestamp: 1 },
      },
    ] as SessionEntry[];
    const streamFn = vi.fn<StreamFn>();
    const cold = createColdCheckpointRequest({
      pathEntries,
      model: { api: "openai-completions", provider: "fixture", id: "fixture" } as Model,
      streamFn,
      convertToLlm: (messages) => messages as never,
      systemPrompt: "",
      options: {},
      // A system prompt and tools larger than the window leave a negative history budget.
      promptTokens: -27_000,
    });

    await expect(run({ cold })).rejects.toThrow(/no room for history/u);
    expect(streamFn).not.toHaveBeenCalled();
  });

  it.each([
    ["a measured warm reply", false, false, { total: 0.005 }, { input: 100, totalTokens: 125 }],
    [
      "an unavailable warm attempt followed by a measured cold reply",
      true,
      false,
      { total: 0.005, status: "unavailable" },
      { input: 100, totalTokens: 125 },
    ],
    ["a cost-only warm reply", false, true, { total: 0.005 }, { input: 0, totalTokens: 0 }],
  ])(
    "carries the summary call's provider accounting onto the committed checkpoint after %s",
    async (_name, warmUnavailable, costOnlyReply, expectedCost, expectedUsage) => {
      const measured = {
        ...reply(checkpointText()),
        usage: {
          input: 100,
          output: 20,
          cacheRead: 5,
          cacheWrite: 0,
          totalTokens: 125,
          cost: { input: 0.004, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.005 },
        },
        provider: "anthropic",
        model: "claude-fixture",
      };
      const costOnly = {
        ...measured,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005 },
        },
      };
      const warm = vi.fn<CheckpointRequest>(async () =>
        warmUnavailable
          ? {
              ...reply("", "error"),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                usageReport: { state: "unavailable" as const },
              },
            }
          : costOnlyReply
            ? costOnly
            : measured,
      );
      const cold = vi.fn<CheckpointRequest>(async () => measured);

      const { summaryUsage } = await run({ warm, cold });

      expect(warm).toHaveBeenCalledOnce();
      expect(cold).toHaveBeenCalledTimes(warmUnavailable ? 1 : 0);
      expect(summaryUsage).toMatchObject({
        provider: "anthropic",
        model: "claude-fixture",
        usage: { ...expectedUsage, cost: expect.objectContaining(expectedCost) },
      });
    },
  );

  it("sums every billed summary call, including a regeneration the provider still charged for", async () => {
    const charged = (text: string) => ({
      ...reply(text),
      usage: {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005 },
      },
      provider: "anthropic",
      model: "claude-fixture",
    });
    const warm = vi
      .fn<CheckpointRequest>()
      .mockResolvedValueOnce(charged("## Goal\nShip the flag rename."))
      .mockResolvedValueOnce(charged(checkpointText()));

    const { summaryUsage } = await run({ warm });

    expect(warm).toHaveBeenCalledTimes(2);
    expect(summaryUsage?.usage).toMatchObject({ input: 200, output: 40, totalTokens: 240 });
    expect(summaryUsage?.usage.cost.total).toBeCloseTo(0.01);
  });

  it("omits provider accounting when no summary call reported usage", async () => {
    const result = await run({ warm: async () => reply(checkpointText()) });

    expect(result.summaryUsage).toBeUndefined();
  });
});

describe("checkpoint inputs", () => {
  it("indexes external, unmarked and inter-session users but not cron or internal input", () => {
    const messages = [
      ["  \ttelegram ask\n\n", undefined],
      [
        [
          { type: "text", text: "  web ask " },
          { type: "text", text: "\n" },
          { type: "text", text: " more\n\n" },
        ],
        { kind: "external_user" },
      ],
      ["child result", { kind: "inter_session" }],
      ["cron tick", { kind: "internal_system", sourceTool: "cron" }],
      ["handoff", { kind: "internal_system" }],
    ].map(([content, provenance]) => {
      const message = { role: "user", content, timestamp: 1 } as AgentMessage;
      return provenance ? Object.assign(message, { provenance }) : message;
    });
    const entries = messages.map((message, index) => ({ id: `e${index}`, message }));

    const collected = collectCheckpointMessages(
      [{ id: "root" }, ...entries],
      { messagesToSummarize: messages, turnPrefixMessages: [] },
      (message) => entries.find((entry) => entry.message === message),
    );

    expect(collected).toEqual([
      { ref: 2, origin: "User", text: "  \ttelegram ask\n\n", entryId: "e0" },
      { ref: 3, origin: "User", text: "  web ask \n\n\n more\n\n", entryId: "e1" },
      { ref: 4, origin: "Inter-session input", text: "child result", entryId: "e2" },
    ]);
  });

  it("stubs the oldest tool results first until the history fits", () => {
    const ask = {
      id: "ask",
      message: { role: "user", content: "Read both files.", timestamp: 1 } as AgentMessage,
    };
    const results = ["old", "new"].map((id) => ({
      id,
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        content: [{ type: "text", text: "x".repeat(4_000) }],
        isError: false,
        timestamp: 1,
      } as AgentMessage,
    }));

    const { messages, dropped } = fitColdHistory([ask, ...results], 1_500);

    expect(messages[0]).toBe(ask.message);
    expect(messages[1]).toMatchObject({
      content: [{ type: "text", text: "[tool result omitted: read, message old]" }],
    });
    expect(messages[2]).toBe(results[1]!.message);
    expect(dropped).toBe(false);
  });

  it("keeps a tail that starts mid-turn behind one user line", () => {
    const entry = (id: string, role: "user" | "assistant", text: string) => ({
      id,
      message: (role === "user"
        ? { role, content: text, timestamp: 1 }
        : { role, content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage,
    });
    const lead = { role: "user", content: "[Earlier messages omitted.]", timestamp: 1 };
    const later = [entry("u2", "user", "Now rename the flag."), entry("a2", "assistant", "Done.")];
    const call = {
      id: "a0",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
        timestamp: 1,
      } as AgentMessage,
    };
    const result = {
      id: "t0",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
        timestamp: 1,
      } as AgentMessage,
    };

    const earlier = entry("a1", "assistant", "Earlier turn's reply.");

    // After a split-turn compaction the kept tail can hold only the running turn.
    const splitTurn = fitColdHistory([call, result], Number.POSITIVE_INFINITY);
    const midTurn = fitColdHistory([earlier, ...later], Number.POSITIVE_INFINITY);
    const orphan = fitColdHistory([result, ...later], Number.POSITIVE_INFINITY);

    expect(splitTurn).toEqual({ messages: [lead, call.message, result.message], dropped: false });
    expect(midTurn).toEqual({
      messages: [lead, earlier.message, ...later.map(({ message }) => message)],
      dropped: false,
    });
    expect(orphan).toEqual({ messages: later.map(({ message }) => message), dropped: true });
  });
});
