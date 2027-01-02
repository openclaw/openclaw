import assert from "node:assert/strict";
import { buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type StreamFn,
  type Tool,
} from "@openclaw/llm-core";
import { REPETITIVE_OUTPUT_ERROR_CODE } from "@openclaw/llm-core/types";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringTokenPressure,
} from "@openclaw/normalization-core/cjk-chars";
import { describe, expect, it, vi } from "vitest";
import { parseCompactionDetails } from "../../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import {
  collectCompactionPreparationEntryFact,
  prepareCompactionEntryFacts,
} from "../../../../packages/agent-core/src/harness/compaction/compaction-preparation.js";
import {
  createFileOps,
  mergeSummaryFileOperations,
} from "../../../../packages/agent-core/src/harness/compaction/file-operations.js";
import { convertToLlm } from "../../../../packages/agent-core/src/harness/messages.js";
import {
  LEGACY_MISSING_TOOL_RESULT_TEXT,
  makeMissingToolResult,
} from "../../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import {
  prepareModelPromptProjection,
  projectRecordedModelPrompt,
} from "../../../sessions/user-turn-transcript.message.js";
import { SYSTEM_PROMPT_UPDATE_HEADER } from "../../embedded-agent-runner/session-prompt-update.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { estimateMessageTokenPressure } from "../context-token-pressure.js";
import type { SessionEntry } from "../session-manager-types.js";
import {
  CheckpointSummaryError,
  collectCheckpointMessages,
  createColdCheckpointRequest,
  fitColdHistory,
  runCheckpointCompaction,
  withCheckpointRecovery,
  type CheckpointMessage,
  type CheckpointReply,
  type CheckpointRequest,
} from "./checkpoint.js";
import { checkpointText } from "./checkpoint.test-support.js";
import type { CompactionPreparation } from "./compaction.js";
import { prepareAgentCompactionWork } from "./preparation.js";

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
  signal?: AbortSignal;
  warm?: CheckpointRequest;
  cold?: CheckpointRequest;
  previousSummary?: string;
  messages?: CheckpointMessage[];
  tools?: string[];
  summaryTokenBudget?: number;
  fileOps?: CompactionPreparation["fileOps"];
  unseenImageMessages?: string[];
  lastingFacts?: boolean;
}) {
  return runCheckpointCompaction({
    preparation: {
      ...preparation,
      summaryTokenBudget: options.summaryTokenBudget,
      fileOps: options.fileOps ?? preparation.fileOps,
    },
    source: {
      messages: options.messages ?? region,
      previousSummary: options.previousSummary,
      unseenImageMessages: options.unseenImageMessages,
    },
    toolNames: new Set(options.tools ?? []),
    lastingFacts: options.lastingFacts,
    ...(options.warm ? { warm: options.warm } : {}),
    cold: options.cold ?? vi.fn<CheckpointRequest>(async () => reply("", "error")),
    signal: options.signal ?? new AbortController().signal,
  });
}

describe("checkpoint compaction", () => {
  it("keeps each failed summary request paired with its responding API", async () => {
    const warm = async () => ({
      ...reply("", "error"),
      api: "openai-completions",
      errorMessage: "busy",
      errorBody: JSON.stringify({ message: "busy", param: "reasoning.summary" }),
    });
    const cold = async () => ({
      ...reply("", "error"),
      api: "openai-responses",
      errorMessage: "try xhigh",
      errorBody: JSON.stringify({ message: "try xhigh", param: "reasoning.effort" }),
      requestKey: "cold-request",
    });
    await expect(run({ warm, cold })).rejects.toMatchObject({
      hasRequestFailure: true,
      requestFailures: [
        {
          message: "busy",
          responseApi: "openai-completions",
          rejection: { message: "busy", param: "reasoning.summary" },
        },
        {
          message: "try xhigh",
          responseApi: "openai-responses",
          rejection: { message: "try xhigh", param: "reasoning.effort" },
          requestKey: "cold-request",
        },
      ],
    });
  });

  it("keeps the SDK response status and projected field when a checkpoint throws", async () => {
    const rejection = { message: "Reasoning is required.", param: "reasoning.summary" };
    const warm: CheckpointRequest = async () => {
      throw Object.assign(new Error(rejection.message), {
        response: { status: 429, data: { status: 400, error: rejection } },
      });
    };
    const effort = { message: "Supported values are: low.", param: "reasoning.effort" };
    const cold: CheckpointRequest = async () => {
      throw Object.assign(new Error(effort.message), {
        param: effort.param,
        body: { error: rejection },
      });
    };
    await expect(run({ warm, cold })).rejects.toMatchObject({
      requestFailures: [
        { status: 429, message: rejection.message, rejection },
        { message: effort.message, rejection: effort },
      ],
    });
  });

  it("keeps aborted requests visible without treating their text as a provider rejection", async () => {
    const message = "Unsupported reasoning effort. Supported values are: low.";
    const cold = async () => ({ ...reply("", "aborted"), errorMessage: message });
    await expect(run({ cold })).rejects.toMatchObject({
      hasRequestFailure: true,
      requestFailures: [
        { message, aborted: true },
        { message, aborted: true },
      ],
    });
  });

  it("replays merged file operations even when successive model replies omit them", async () => {
    const fileOps = createFileOps();
    fileOps.edited.add("src/first.ts");
    fileOps.read.add("docs/reference.md");
    const warm = vi.fn<CheckpointRequest>(async () =>
      reply(checkpointText({ Done: "- Applied the prepared patch." })),
    );
    const summaryTokenBudget = 600;
    const tools = ["sessions_search", "sessions_history"];

    const first = await run({ warm, fileOps, summaryTokenBudget, tools });
    const firstDetails = parseCompactionDetails(first.details);
    assert.ok(firstDetails);
    const nextFileOps = createFileOps();
    mergeSummaryFileOperations(nextFileOps, firstDetails);
    nextFileOps.written.add("src/second.ts");
    const second = await run({
      warm,
      fileOps: nextFileOps,
      previousSummary: first.summary,
      summaryTokenBudget,
      tools,
    });

    expect(first.summary).toContain("<modified-files>\nsrc/first.ts\n</modified-files>");
    expect(second.details).toMatchObject({
      readFiles: ["docs/reference.md"],
      modifiedFiles: ["src/first.ts", "src/second.ts"],
    });
    expect(second.summary).toContain("<read-files>\ndocs/reference.md\n</read-files>");
    expect(second.summary).toContain(
      "<modified-files>\nsrc/first.ts\nsrc/second.ts\n</modified-files>",
    );
    expect(second.summary.split("## Recorded file operations")).toHaveLength(2);
    expect(second.summary.endsWith("Do not guess.")).toBe(true);
    expect(warm).toHaveBeenCalledTimes(2);
    expect(warm.mock.calls[1]?.[0]).not.toContain("## Recorded file operations");
    for (const { summary } of [first, second]) {
      expect(
        estimateMessageTokenPressure({ role: "user", content: summary, timestamp: 0 }),
      ).toBeLessThanOrEqual(summaryTokenBudget);
    }
  });

  it("keeps file details when the rendered section would take too much summary budget", async () => {
    const fileOps = createFileOps();
    const path = "src/" + "long-file-name-".repeat(35) + ".ts";
    fileOps.edited.add(path);
    const warm = vi.fn<CheckpointRequest>(async () => reply(checkpointText({})));
    const summaryTokenBudget = 300;

    const { summary, details } = await run({ warm, fileOps, summaryTokenBudget });

    expect(details).toMatchObject({ modifiedFiles: [path] });
    expect(summary).not.toContain("## Recorded file operations");
    expect(
      estimateMessageTokenPressure({ role: "user", content: summary, timestamp: 0 }),
    ).toBeLessThanOrEqual(summaryTokenBudget);
  });

  it("names removed images without a completed reply, without carrying the note into the next summary", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => reply(checkpointText({})));
    const ids = Array.from({ length: 12 }, (_, index) => `photo-${index}`);

    const first = await run({ warm, unseenImageMessages: ids });
    const second = await run({ warm, previousSummary: first.summary });

    expect(first.summary).toContain("[images omitted, 2 earlier messages]");
    expect(first.summary).not.toContain("message photo-1]");
    expect(first.summary).toContain("[image omitted, message photo-11]");
    expect(warm.mock.calls[1]![0]).not.toContain("image omitted");
    expect(second.summary).not.toContain("image omitted");
  });

  it.each([
    ["with", "\n\n## Lasting facts\n- Allergic to peanuts."],
    ["without", ""],
  ])("accepts a checkpoint %s the optional lasting facts", async (_name, facts) => {
    const warm = vi.fn<CheckpointRequest>(async () => reply(`${checkpointText({})}${facts}`));
    const { summary } = await run({ warm, lastingFacts: true });
    expect(warm).toHaveBeenCalledOnce();
    expect(warm.mock.calls[0]![0]).toContain("## Lasting facts");
    expect(summary.includes("Allergic to peanuts.")).toBe(facts !== "");
  });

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
    expect(summary.match(/\[m:1 User\]/g)).toHaveLength(1);
    expect(summary).toMatch(
      /\n## Recent messages \(verbatim\)\n\[m:5 User\] Also rename the flag to fast_path\.$/,
    );
    expect(summary).not.toContain("Child finished");
  });

  it("keeps the held checkpoint intact when recovery guidance would exceed the request budget", async () => {
    const held = await run({
      warm: async () => reply(checkpointText({ Next: "Use the ledger." })),
      messages: [{ ref: 7, origin: "User", text: "archive ".repeat(2_000), entryId: "e7" }],
    });
    const tools = new Set(["sessions_search", "sessions_history"]);
    expect(held.summary).not.toContain("sessions_history");
    expect(
      withCheckpointRecovery(
        held,
        tools,
        (candidate) => candidate.summary.length <= held.summary.length,
      ),
    ).toBe(held);
    expect(withCheckpointRecovery(held, new Set(["sessions_history"]), () => true)).toBe(held);
    expect(withCheckpointRecovery(held, tools, () => true).summary).toContain(
      "use the `sessions_search` tool",
    );
    expect(held.summary).not.toContain("sessions_search");
  });

  it("quotes an oversized human message by its head and a pointer, cited or recent", async () => {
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

    expect(summary).toContain(`  > [m:9 Inter-session input] ${reports[9]}\n`);
    expect(summary).toContain(
      `  > [m:10 Inter-session input] ${reports[10]!.slice(0, 300)}… (full text: sessions_history around message e10)\n`,
    );
    expect(summary).not.toContain(reports[19]!.slice(0, 301));
    expect(summary).toContain("[m:99 User] Keep the deploy on staging.");
    expect(summary.length).toBeLessThan(80_000);
  });

  const longOpening = `Never touch prod. ${"Background detail. ".repeat(2_000)}`;
  it.each([
    ["normal", "Never touch prod. ".repeat(60).trim(), "Never touch prod. ".repeat(60).trim()],
    [
      "very long",
      longOpening,
      `${longOpening.slice(0, 300)}… (full text: sessions_history around message e1)`,
    ],
  ])("keeps a %s first message when later ones fill two summaries", async (_, text, quote) => {
    const requests = (from: number) =>
      Array.from({ length: 40 }, (_unused, index) => ({
        ref: from + index,
        origin: "User",
        text: `Request ${from + index}: `.padEnd(4_000, "x"),
        entryId: `e${from + index}`,
      }));
    const tools = ["sessions_search", "sessions_history"];
    const opening = { ref: 1, origin: "User", text, entryId: "e1" };
    const resent = { ...opening, ref: 42, entryId: "e42" };
    const first = await run({
      warm: async () => reply(checkpointText()),
      messages: [opening, ...requests(2), resent],
      tools,
    });
    expect(first.summary).toContain(`\n[m:1 User] ${quote}\n`);
    expect(first.summary.match(/User\] Never touch prod\./g)).toHaveLength(1);

    const cited = await run({
      warm: async () => reply(checkpointText({ Constraints: "- rule [m:42]" })),
      messages: [opening, resent],
      tools: [],
    });
    expect(cited.summary).toMatch(/- rule \[m:42\]\n {2}> \[m:42 User\] Never touch prod\./);
    expect(cited.summary).toContain("\n[m:1 User] Never touch prod.");

    const later = requests(50);
    const second = await run({
      warm: async () =>
        reply(
          checkpointText({
            Constraints: [...later.map(({ ref }) => `- rule [m:${ref}]`), "- rule [m:01]"].join(
              "\n",
            ),
          }),
        ),
      previousSummary: first.summary,
      messages: later,
      tools,
    });
    expect(second.summary).toContain(`- rule [m:01]\n  > [m:1 User] ${quote}\n`);
    expect(second.summary.match(/\[m:1 User\]/g)).toHaveLength(1);
  });

  it("quotes only what the compacted request has room for", async () => {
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

  // The rendered summary reserves a heading and a five-digit omission count outside the reply.
  const recentMessageOverhead = estimateStringTokenPressure(
    "## Recent messages (verbatim)\n\n(99999 more messages not quoted.)",
  );
  it("avoids every request when even the mandatory headings cannot fit", async () => {
    const warm = vi.fn<CheckpointRequest>(async () => reply("", "error"));
    const cold = vi.fn<CheckpointRequest>(async () => reply(checkpointText()));
    const compact = (room: number, signal?: AbortSignal) =>
      run({ warm, cold, signal, summaryTokenBudget: recentMessageOverhead + room });

    const reason = new Error("Cancelled before compaction");
    await expect(compact(0, AbortSignal.abort(reason))).rejects.toBe(reason);
    for (const room of [-1, 0, 1, 2]) {
      const failure = compact(room);
      await expect(failure).rejects.toThrow(CheckpointSummaryError);
      await expect(failure).rejects.toMatchObject({
        message: expect.stringContaining("checkpoint headings cannot fit"),
        hasRequestFailure: false,
      });
    }
    expect(warm).not.toHaveBeenCalled();
    expect(cold).not.toHaveBeenCalled();

    const target = Math.ceil(estimateStringTokenPressure(checkpointText()) / 1.5);
    const { summary } = await compact(Math.ceil(target * 1.5));
    expect(warm).toHaveBeenCalledOnce();
    expect(cold).toHaveBeenCalledOnce();
    expect(cold.mock.calls[0]?.[0]).toContain(`Budget: ${target} tokens.`);
    expect(summary).toContain(checkpointText());
  });

  it.each([
    { summaryTokenBudget: undefined, target: 6_000, limit: 9_000 },
    { summaryTokenBudget: recentMessageOverhead + 4_500, target: 3_000, limit: 4_500 },
  ])(
    "requests $target tokens and accepts a rewrite at exactly $limit tokens",
    async ({ summaryTokenBudget, target, limit }) => {
      const atLimit = checkpointText().padEnd(limit * CHARS_PER_TOKEN_ESTIMATE, ".");
      const overLimit = atLimit + ".";
      expect(estimateStringTokenPressure(atLimit)).toBe(limit);
      expect(estimateStringTokenPressure(overLimit)).toBe(limit + 1);
      const warm = vi
        .fn<CheckpointRequest>()
        .mockResolvedValueOnce(reply(overLimit))
        .mockResolvedValueOnce(reply(atLimit));

      const { summary } = await run({ warm, summaryTokenBudget });

      expect(warm.mock.calls[0]?.[0]).toContain(`Budget: ${target} tokens.`);
      expect(warm).toHaveBeenCalledTimes(2);
      expect(summary).toContain(atLimit);
      expect(summary).not.toContain(overLimit);
    },
  );

  it("asks for a checkpoint that fits a smaller request and regenerates one that does not", async () => {
    const oversized = checkpointText({ Done: "x".repeat(8_000) });
    const warm = vi.fn<CheckpointRequest>(async () => reply(oversized));
    const cold = vi.fn<CheckpointRequest>(async () => reply(checkpointText({ Goal: "Ship it." })));

    const { summary, details } = await run({ warm, cold, summaryTokenBudget: 1_500 });

    const budget = Number(/Budget: (\d+) tokens\./.exec(warm.mock.calls[0]![0])?.[1]);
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

    const { summary } = await run({
      warm,
      previousSummary: first.summary,
      messages: [{ ref: 1, origin: "User", text: "Ship it." }],
    });

    const instruction = warm.mock.calls[0]![0];
    expect(instruction).toContain("[m:1 User] Deploy to staging-eu-2 only. Never touch prod.");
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

    await expect(failure).rejects.toThrow(CheckpointSummaryError);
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

  it.each(["fits", "oversized", "retired-large"])(
    "fits cold document input without changing the caption (%s)",
    async (mode) => {
      const oversized = mode === "oversized";
      const update = `${SYSTEM_PROMPT_UPDATE_HEADER}\n\n## AGENTS.md\n${"superseded rule".repeat(4000)}`;
      const message = prepareModelPromptProjection(
        {
          role: "user",
          content: "Review this file",
          timestamp: Date.parse("2026-01-01T00:00:00Z"),
        },
        oversized ? "Document fact Q7".repeat(4000) : "Review this file\nDocument fact Q7",
      );
      if (!message) {
        throw new Error("Expected a frozen document projection");
      }
      const doc: SessionEntry = {
        type: "message",
        id: "doc",
        parentId: "earlier",
        timestamp: new Date(message.timestamp).toISOString(),
        message,
      };
      const rebuild: SessionEntry = {
        type: "custom",
        id: "rebuild",
        parentId: "carrier",
        timestamp: "2026-01-01T00:00:01.000Z",
        customType: "openclaw.system-prompt",
        data: { restart: true },
      };
      const pathEntries: SessionEntry[] = [
        {
          type: "message",
          id: "earlier",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: "Earlier context", timestamp: 0 },
        },
        doc,
      ];
      if (mode === "retired-large") {
        pathEntries.push(
          {
            type: "custom_message",
            id: "carrier",
            parentId: "doc",
            timestamp: doc.timestamp,
            customType: "openclaw.runtime-context",
            content: update,
            display: false,
            details: {
              source: "openclaw-runtime-context",
              runtimeContextCarrier: true,
              fragments: [{ kind: "runtime-instruction", text: update }],
            },
          },
          rebuild,
        );
        const settings = { enabled: true, keepRecentTokens: 1, reserveTokens: 1000 };
        const preflight = prepareCompactionEntryFacts(
          pathEntries.map((entry, index) => collectCompactionPreparationEntryFact(entry, index)),
          settings,
        );
        expect(preflight).toMatchObject({ ok: true, value: { firstKeptEntryId: "doc" } });
        const work = prepareAgentCompactionWork(pathEntries, {
          itemId: "cut",
          mode: "manual",
          settings,
          requestBudget: {
            contextWindow: 4096,
            reserveTokens: 1000,
            fixedTokens: 100,
            pendingTokens: 0,
          },
        });
        if (work.status !== "prepared") {
          throw new Error("Expected a document turn to retain");
        }
        const retained = work.projectReplacement(work.preparation, "Earlier context");
        expect(retained.map((m) => projectRecordedModelPrompt(m))).toContainEqual(
          expect.objectContaining({ role: "user", content: "Review this file\nDocument fact Q7" }),
        );
      }
      const cold = createColdCheckpointRequest({
        pathEntries,
        model: { api: "openai-completions", provider: "fixture", id: "fixture" } as Model,
        streamFn: (model, context) => {
          expect(JSON.stringify(context.messages)).not.toContain("superseded rule");
          expect(context.messages[0]).toMatchObject({ content: "Earlier context" });
          expect(context.messages[1]).toMatchObject({
            content: oversized
              ? expect.stringMatching(/Document fact Q7.*characters omitted/s)
              : "Review this file\nDocument fact Q7",
          });
          const stream = createAssistantMessageEventStream();
          const response = {
            role: "assistant",
            content: [{ type: "text", text: checkpointText() }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            stopReason: "stop",
            timestamp: 1,
          } as AssistantMessage;
          stream.push({ type: "done", reason: "stop", message: response });
          stream.end(response);
          return stream;
        },
        convertToLlm: (messages) =>
          messages.map((item) => {
            const projected = projectRecordedModelPrompt(item);
            if (projected.role !== "user") {
              throw new Error("Expected only user messages in this checkpoint");
            }
            return projected;
          }),
        systemPrompt: "",
        options: {},
        promptTokens: 4000,
      });
      const entry = { id: "doc" };
      const messages = collectCheckpointMessages(
        [entry],
        { messagesToSummarize: [message], turnPrefixMessages: [] },
        () => entry,
      );
      const { summary } = await run({ cold, messages });
      expect(summary).toContain("Review this file");
      expect(summary).not.toContain("Document fact Q7");
      expect(message.content).toBe("Review this file");
    },
  );

  it.each([
    ["native", undefined, ["user", "assistant", "toolResult", "assistant", "user"]],
    [
      "text-only",
      { supportsTools: false },
      ["user", "assistant", "assistant", "toolResult", "user"],
    ],
    [
      "strict message keys",
      { strictMessageKeys: true },
      ["user", "assistant", "assistant", "toolResult", "user"],
    ],
  ] as const)(
    "pairs a result recorded after a delivery message with its call for %s replay",
    async (_label, compat, roles) => {
      const messages: AgentMessage[] = [
        { role: "user", content: "Send the screenshot.", timestamp: 1 },
        makeAgentAssistantMessage({
          content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
          stopReason: "toolUse",
          timestamp: 2,
        }),
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "Screenshot sent." }],
          timestamp: 3,
        }),
        {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          content: [{ type: "text", text: "REAL_RESULT" }],
          isError: false,
          timestamp: 4,
        },
      ];
      const pathEntries = messages.map((message, index) => ({
        type: "message",
        id: `e${index}`,
        parentId: index > 0 ? `e${index - 1}` : null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message,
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
          timestamp: 5,
        } as AssistantMessage;
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
        return stream;
      };
      const cold = createColdCheckpointRequest({
        pathEntries,
        model: { api: "openai-completions", provider: "fixture", id: "fixture", compat } as Model,
        streamFn,
        convertToLlm: (history) => history as never,
        systemPrompt: "",
        options: {},
        promptTokens: 100_000,
      });

      await run({ cold });

      expect(sent.map((message) => message.role)).toEqual(roles);
      expect(sent.filter((message) => message.role === "toolResult")).toHaveLength(1);
    },
  );

  async function sendCold(
    messages: AgentMessage[],
    options: {
      api?: "openai-completions" | "anthropic-messages";
      compat?: Record<string, unknown>;
      tools?: string[];
      parameters?: Record<string, Record<string, unknown>>;
      promptTokens?: number;
      largerReply?: { maxTokens: number; promptTokens: number };
      onMaxTokens?: (maxTokens: number | undefined) => void;
      replies?: string[];
      refusal?: string;
    } = {},
  ) {
    const pathEntries = messages.map((message, index) => ({
      type: "message",
      id: `e${index}`,
      parentId: index > 0 ? `e${index - 1}` : null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message,
    })) as SessionEntry[];
    let sent: AgentMessage[] = [];
    const streamFn: StreamFn = (model, context, streamOptions) => {
      sent = context.messages as AgentMessage[];
      options.onMaxTokens?.(streamOptions?.maxTokens);
      const { refusal } = options;
      options.refusal = undefined;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content: [{ type: "text", text: options.replies?.shift() ?? checkpointText() }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: refusal ? "error" : "stop",
        ...(refusal ? { errorMessage: refusal } : {}),
        timestamp: 9,
      } as AssistantMessage;
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    };
    const cold = createColdCheckpointRequest({
      pathEntries,
      model: {
        api: options.api ?? "openai-completions",
        provider: "fixture",
        id: "fixture",
        compat: options.compat,
      } as Model,
      streamFn,
      convertToLlm: (history) => history as never,
      systemPrompt: "",
      tools: options.tools?.map(
        (name) =>
          ({ name, description: name, parameters: options.parameters?.[name] ?? {} }) as Tool,
      ),
      options: { maxTokens: 16_000 },
      promptTokens: options.promptTokens ?? 100_000,
      largerReply: options.largerReply,
    });
    await run({ cold });
    return sent;
  }

  const toolCall = (name: string, timestamp: number) =>
    makeAgentAssistantMessage({
      content: [{ type: "toolCall", id: "call_1", name, arguments: {} }],
      stopReason: "toolUse",
      timestamp,
    });
  const toolOutput = (
    name: string,
    text: string,
    timestamp: number,
  ): Extract<AgentMessage, { role: "toolResult" }> => ({
    role: "toolResult",
    toolCallId: "call_1",
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp,
  });

  function coldPayload(messages: AgentMessage[]) {
    const model: Model<"openai-completions"> = {
      api: "openai-completions",
      provider: "fixture",
      id: "fixture",
      name: "Fixture",
      baseUrl: "https://example.com/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 4_096,
    };
    const request = buildOpenAICompletionsParams(
      model,
      { messages: convertToLlm(messages) },
      undefined,
    );
    return request.messages;
  }

  it.each(["call_1", "", " call_1 "])(
    "sends the inferred legacy result ID %j without changing stored history",
    async (toolCallId) => {
      const output = { ...toolOutput("read", "COMPLETED_OUTPUT", 4), toolCallId };
      const sent = await sendCold([
        { role: "user", content: "Read the file.", timestamp: 1 },
        toolCall("read", 2),
        { role: "user", content: "FOLLOW_UP", timestamp: 3 },
        output,
      ]);
      const payload = coldPayload(sent);
      const results = payload.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "role" in message &&
          message.role === "tool",
      );
      expect(results).toEqual([
        { role: "tool", tool_call_id: "call_1", content: "COMPLETED_OUTPUT" },
      ]);
      const serialized = JSON.stringify(payload);
      expect(serialized.indexOf("COMPLETED_OUTPUT")).toBeLessThan(serialized.indexOf("FOLLOW_UP"));
      expect(output.toolCallId).toBe(toolCallId);
    },
  );

  it("keeps other transport history in recorded order", async () => {
    const history: AgentMessage[] = [
      { role: "user", content: "Read the file.", timestamp: 1 },
      toolCall("read", 2),
      { role: "user", content: "FOLLOW_UP", timestamp: 3 },
      toolOutput("read", "COMPLETED_OUTPUT", 4),
    ];
    const sent = await sendCold(history, { api: "anthropic-messages" });
    expect(sent.slice(0, -1)).toEqual(history);
  });

  it.each([
    { stopReason: "error", errorCode: undefined, native: false },
    { stopReason: "aborted", errorCode: undefined, native: false },
    { stopReason: "error", errorCode: REPETITIVE_OUTPUT_ERROR_CODE, native: true },
    { stopReason: "aborted", errorCode: REPETITIVE_OUTPUT_ERROR_CODE, native: true },
  ] as const)(
    "keeps completed output in replay order for $stopReason (native=$native)",
    async ({ stopReason, errorCode, native }) => {
      const sent = await sendCold([
        { role: "user", content: "Read the file.", timestamp: 1 },
        makeAgentAssistantMessage({
          content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
          stopReason,
          errorCode,
          timestamp: 2,
        }),
        { role: "user", content: "FOLLOW_UP", timestamp: 3 },
        toolOutput("read", "COMPLETED_OUTPUT", 4),
      ]);
      const serialized = JSON.stringify(coldPayload(sent));
      expect(serialized).toContain("FOLLOW_UP");
      expect(serialized.match(/COMPLETED_OUTPUT/gu)).toHaveLength(1);
      if (native) {
        expect(serialized).toContain('"tool_calls"');
        expect(serialized.indexOf("COMPLETED_OUTPUT")).toBeLessThan(
          serialized.indexOf("FOLLOW_UP"),
        );
      } else {
        expect(serialized).not.toContain('"tool_calls"');
        expect(serialized.indexOf("FOLLOW_UP")).toBeLessThan(
          serialized.indexOf("COMPLETED_OUTPUT"),
        );
      }
    },
  );

  it("keeps recorded order for a retired tool that Chat Completions quotes", async () => {
    const followUp: AgentMessage = { role: "user", content: "Also check tomorrow.", timestamp: 3 };
    const sent = await sendCold(
      [
        { role: "user", content: "Search the web.", timestamp: 1 },
        toolCall("web_search", 2),
        followUp,
        toolOutput("web_search", "REAL_RESULT", 4),
      ],
      { tools: ["read"] },
    );
    expect(sent.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "toolResult",
      "user",
    ]);
    expect(sent[2]).toBe(followUp);
  });

  it.each(["call_1", "", " call_1 "])(
    "keeps the real result after shortening legacy placeholder %j",
    async (toolCallId) => {
      const placeholder: AgentMessage = {
        role: "toolResult",
        toolCallId,
        toolName: "read",
        content: [{ type: "text", text: LEGACY_MISSING_TOOL_RESULT_TEXT }],
        isError: true,
        timestamp: 3,
      };
      const history = [
        { role: "user", content: "Send the screenshot.", timestamp: 1 } as AgentMessage,
        toolCall("read", 2),
        placeholder,
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "Screenshot sent." }],
          timestamp: 4,
        }),
        toolOutput("read", `REAL_RESULT ${"detail ".repeat(400)}`, 5),
      ];
      const cost = (messages: AgentMessage[]) =>
        messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
      const roomy = await sendCold(history, { tools: ["read"] });
      const request = cost([roomy.at(-1)!]);
      const paired = cost(roomy.slice(0, -1));
      // Just under the recorded cost, then too tight for the full real result.
      for (const promptTokens of [request + cost(history) - 1, request + paired - 1]) {
        const sent = await sendCold(history, { tools: ["read"], promptTokens });
        const results = sent.filter((message) => message.role === "toolResult");
        expect(results).toHaveLength(1);
        expect(JSON.stringify(results[0])).toMatch(/REAL_RESULT|message e4/u);
        expect(JSON.stringify(sent)).not.toContain(LEGACY_MISSING_TOOL_RESULT_TEXT);
        expect(sent.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "toolResult",
          "assistant",
          "user",
        ]);
      }
    },
  );

  it.each([
    { name: "all history fits beside it", room: 0, largerRoom: 0, expected: 24_000, kept: 2 },
    { name: "it would shorten history", room: 0, largerRoom: -1, expected: 16_000, kept: 2 },
    { name: "history is cut anyway", room: -1, largerRoom: -2, expected: 24_000, kept: 1 },
    { name: "it leaves no history", room: -1, largerRoom: -5_000, expected: 16_000, kept: 1 },
  ])("sets a $expected-token reply when $name", async ({ room, largerRoom, expected, kept }) => {
    const history: AgentMessage[] = [
      { role: "user", content: "OLD ".repeat(600), timestamp: 1 },
      { role: "user", content: "NEW ".repeat(600), timestamp: 2 },
    ];
    const cost = (messages: AgentMessage[]) =>
      messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
    const full = cost(await sendCold(history));
    const limits: Array<number | undefined> = [];
    const sent = await sendCold(history, {
      promptTokens: full + room,
      largerReply: { maxTokens: 24_000, promptTokens: full + largerRoom },
      onMaxTokens: (maxTokens) => limits.push(maxTokens),
    });
    expect(limits).toEqual([expected]);
    expect(sent.slice(0, -1)).toEqual(history.slice(-kept));
  });

  it.each([
    { name: "drops a decision", size: 600, largerRoom: -650 },
    { name: "shortens a decision", size: 700, largerRoom: -250 },
  ])(
    "keeps the normal request history when the larger reply $name",
    async ({ size, largerRoom }) => {
      const decision = "KEY ".repeat(size);
      const history: AgentMessage[] = [
        { role: "user", content: "OLD ".repeat(size), timestamp: 1 },
        { role: "user", content: decision, timestamp: 2 },
        { role: "user", content: "NEW ".repeat(size), timestamp: 3 },
      ];
      const full = (await sendCold(history)).reduce(
        (sum, message) => sum + estimateMessageTokenPressure(message),
        0,
      );
      const promptTokens = full - 1;
      const normal = coldPayload(await sendCold(history, { promptTokens })).slice(0, -1);
      const limits: Array<number | undefined> = [];
      const sent = await sendCold(history, {
        promptTokens,
        largerReply: { maxTokens: 24_000, promptTokens: full + largerRoom },
        onMaxTokens: (maxTokens) => limits.push(maxTokens),
      });
      const actual = coldPayload(sent).slice(0, -1);

      expect(normal).toContainEqual({ role: "user", content: decision });
      expect(actual).toEqual(normal);
      expect(limits).toEqual([16_000]);
    },
  );

  it.each([
    "Your input exceeds the context window of this model.",
    "input length and `max_tokens` exceed context limit: 180000 + 24000 > 200000",
  ])("returns to the original reply limit after a refusal: %s", async (refusal) => {
    const limits: Array<number | undefined> = [];
    const history: AgentMessage[] = [
      { role: "user", content: "OLD ".repeat(1_000), timestamp: 1 },
      { role: "user", content: "NEW ".repeat(600), timestamp: 2 },
    ];
    await sendCold(history, {
      largerReply: { maxTokens: 24_000, promptTokens: 90_000 },
      onMaxTokens: (maxTokens) => limits.push(maxTokens),
      refusal,
    });
    expect(limits).toEqual([24_000, 16_000]);
  });

  it("counts the omitted-history marker before using the larger reply", async () => {
    const history: AgentMessage[] = [
      makeAgentAssistantMessage({
        content: [{ type: "text", text: "OLD ".repeat(1_000) }],
        timestamp: 1,
      }),
      { role: "user", content: "NEW ".repeat(600), timestamp: 2 },
    ];
    const full = (await sendCold(history)).reduce(
      (sum, message) => sum + estimateMessageTokenPressure(message),
      0,
    );
    const limits: Array<number | undefined> = [];
    const sent = await sendCold(history, {
      promptTokens: full,
      largerReply: { maxTokens: 24_000, promptTokens: full - 1 },
      onMaxTokens: (maxTokens) => limits.push(maxTokens),
    });
    expect(limits).toEqual([16_000]);
    expect(sent.slice(1, -1)).toEqual(history);
  });

  it("keeps all history when retry guidance no longer fits beside the larger reply", async () => {
    const history: AgentMessage[] = [
      { role: "user", content: "OLD ".repeat(1_000), timestamp: 1 },
      { role: "user", content: "NEW ".repeat(600), timestamp: 2 },
    ];
    const full = (await sendCold(history)).reduce(
      (sum, message) => sum + estimateMessageTokenPressure(message),
      0,
    );
    const limits: Array<number | undefined> = [];
    const sent = await sendCold(history, {
      promptTokens: full + 5_000,
      largerReply: { maxTokens: 24_000, promptTokens: full },
      onMaxTokens: (maxTokens) => limits.push(maxTokens),
      replies: ["No headings."],
    });
    expect(limits).toEqual([24_000, 16_000]);
    expect(sent.slice(0, -1)).toEqual(history);
  });

  it("shortens the older of two relocated results first", async () => {
    const calls = makeAgentAssistantMessage({
      content: ["call_A", "call_B"].map((id) => ({
        type: "toolCall" as const,
        id,
        name: "read",
        arguments: {},
      })),
      stopReason: "toolUse",
      timestamp: 2,
    });
    const output = (id: string, timestamp: number): AgentMessage => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text: `OUTPUT_${id} ${"detail ".repeat(2_000)}` }],
      isError: false,
      timestamp,
    });
    const history = [
      { role: "user", content: "Read both files.", timestamp: 1 } as AgentMessage,
      calls,
      output("call_B", 3),
      makeAgentAssistantMessage({
        content: [{ type: "text", text: "Screenshot sent." }],
        timestamp: 4,
      }),
      output("call_A", 5),
    ];
    const cost = (messages: AgentMessage[]) =>
      messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
    const roomy = await sendCold(history, { tools: ["read"] });
    expect(roomy.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "assistant",
      "user",
    ]);
    // Room for one full result: the older recorded one (B) is shortened.
    const sent = await sendCold(history, {
      tools: ["read"],
      promptTokens: cost(roomy) - estimateMessageTokenPressure(history[2]!) / 2,
    });
    const results = sent.filter((message) => message.role === "toolResult");
    expect(results.map((message) => message.toolCallId)).toEqual(["call_B", "call_A"]);
    expect(JSON.stringify(results[0])).toContain("characters omitted]");
    expect(JSON.stringify(results[1])).toContain("OUTPUT_call_A");
  });

  it("keeps recorded order for a call whose tool schema Chat Completions rejects", async () => {
    const followUp: AgentMessage = { role: "user", content: "Also check tomorrow.", timestamp: 3 };
    const sent = await sendCold(
      [
        { role: "user", content: "Look it up.", timestamp: 1 },
        toolCall("unusable", 2),
        followUp,
        toolOutput("unusable", "REAL_RESULT", 4),
      ],
      {
        tools: ["read", "unusable"],
        parameters: {
          unusable: { type: "object", properties: { count: { type: "integer", default: 1n } } },
        },
      },
    );
    expect(sent.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "toolResult",
      "user",
    ]);
    expect(sent[2]).toBe(followUp);
  });

  it("keeps both outputs of two calls that reuse one ID", async () => {
    const calls = makeAgentAssistantMessage({
      content: [0, 1].map(() => ({
        type: "toolCall" as const,
        id: "exec_0",
        name: "read",
        arguments: {},
      })),
      stopReason: "toolUse",
      timestamp: 2,
    });
    const output = (text: string, timestamp: number): AgentMessage => ({
      role: "toolResult",
      toolCallId: "exec_0",
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp,
    });
    const sent = await sendCold(
      [
        { role: "user", content: "Run it twice.", timestamp: 1 },
        calls,
        output("first", 3),
        output("second", 4),
      ],
      { tools: ["read"] },
    );
    const results = sent.filter((message) => message.role === "toolResult");
    expect(results.map((message) => JSON.stringify(message.content))).toEqual([
      expect.stringContaining("first"),
      expect.stringContaining("second"),
    ]);
  });

  it("shortens the older result first when a delayed result crosses a later call", async () => {
    const call = (id: string, timestamp: number) =>
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id, name: "read", arguments: {} }],
        stopReason: "toolUse",
        timestamp,
      });
    const output = (id: string, timestamp: number): AgentMessage => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text: `OUTPUT_${id} ${"detail ".repeat(2_000)}` }],
      isError: false,
      timestamp,
    });
    const history = [
      { role: "user", content: "Read both files.", timestamp: 1 } as AgentMessage,
      call("call_A", 2),
      call("call_B", 3),
      output("call_B", 4),
      makeAgentAssistantMessage({
        content: [{ type: "text", text: "Screenshot sent." }],
        timestamp: 5,
      }),
      output("call_A", 6),
    ];
    const cost = (messages: AgentMessage[]) =>
      messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
    const roomy = await sendCold(history, { tools: ["read"] });
    expect(roomy.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "toolResult",
      "assistant",
      "user",
    ]);
    const sent = await sendCold(history, {
      tools: ["read"],
      promptTokens: cost(roomy) - estimateMessageTokenPressure(history[3]!) / 2,
    });
    const results = sent.filter((message) => message.role === "toolResult");
    expect(results.map((message) => message.toolCallId)).toEqual(["call_A", "call_B"]);
    expect(JSON.stringify(results[0])).toContain("OUTPUT_call_A");
    expect(JSON.stringify(results[1])).toContain("characters omitted]");
  });

  it("sends less history after the provider rejects the cold request body (413)", async () => {
    const pathEntries = Array.from({ length: 12 }, (_, index) => ({
      type: "message",
      id: `e${index}`,
      parentId: index > 0 ? `e${index - 1}` : null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: `Ask ${index}: ${"detail ".repeat(280)}`, timestamp: 1 },
    })) as SessionEntry[];
    const sentCounts: number[] = [];
    const streamFn: StreamFn = (model, context) => {
      sentCounts.push(context.messages.length);
      const stream = createAssistantMessageEventStream();
      const rejected = sentCounts.length === 1;
      const message = {
        role: "assistant",
        content: rejected ? [] : [{ type: "text", text: checkpointText() }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: rejected ? "error" : "stop",
        ...(rejected ? { errorMessage: "413 request entity too large" } : {}),
        timestamp: 1,
      } as AssistantMessage;
      if (rejected) {
        stream.push({ type: "error", reason: "error", error: message });
      } else {
        stream.push({ type: "done", reason: "stop", message });
      }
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
      promptTokens: 100_000,
    });

    await run({ cold });

    expect(sentCounts).toHaveLength(2);
    expect(sentCounts[1]).toBeLessThan(Math.max(...sentCounts));
  });

  function rejectingCold(
    limit: number,
    options: {
      density?: number;
      states?: boolean;
      inputTokenLimit?: number;
      messages?: AgentMessage[];
    } = {},
  ) {
    const { density = 1, states = false } = options;
    const history =
      options.messages ??
      Array.from({ length: 40 }, (_, index): AgentMessage =>
        index % 2 === 0
          ? { role: "user", content: `Ask ${index}`, timestamp: 1 }
          : makeAgentAssistantMessage({
              content: [{ type: "text", text: `Reply ${index}: ${"detail ".repeat(3_000)}` }],
              timestamp: 1,
            }),
      );
    const pathEntries = history.map((message, index) => ({
      type: "message",
      id: `e${index}`,
      parentId: index > 0 ? `e${index - 1}` : null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message,
    })) as SessionEntry[];
    const billed: number[] = [];
    const sent: AgentMessage[][] = [];
    const streamFn: StreamFn = (model, context) => {
      const messages = context.messages as AgentMessage[];
      sent.push(messages);
      const tokens = Math.ceil(
        density * messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0),
      );
      billed.push(tokens);
      const rejected = tokens > limit;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content: rejected ? [] : [{ type: "text", text: checkpointText() }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: rejected ? "error" : "stop",
        ...(rejected
          ? {
              errorMessage: states
                ? `prompt is too long: ${tokens} tokens > ${limit} maximum`
                : "Your input exceeds the context window of this model.",
            }
          : {}),
        timestamp: 1,
      } as AssistantMessage;
      stream.push(
        rejected
          ? { type: "error", reason: "error", error: message }
          : { type: "done", reason: "stop", message },
      );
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
      promptTokens: 1_000_000,
      inputTokenLimit: options.inputTokenLimit ?? limit,
      fixedTokens: 0,
    });
    return { cold, billed, sent };
  }

  it("keeps a shortened saved document on a provider-limited cold retry", async () => {
    const text = "Document fact Q7 " + "body ".repeat(5000) + "end Q7";
    const doc = prepareModelPromptProjection(
      { role: "user", content: "Review this file", timestamp: 1 },
      text,
    );
    if (!doc) {
      throw new Error("Expected document projection");
    }
    const { cold, billed, sent } = rejectingCold(4200, { states: true, messages: [doc] });
    await run({ cold });
    expect(sent[0]![0]).toMatchObject({ content: text });
    expect(sent[1]![0]).toMatchObject({
      content: expect.stringMatching(/^Document fact Q7.*characters omitted.*end Q7$/s),
    });
    expect(billed[1]).toBeLessThanOrEqual(4200);
    expect(doc.content).toBe("Review this file");
  });

  it("fits the next request to the token count a provider reports", async () => {
    const { cold, billed, sent } = rejectingCold(100_000, { density: 2.5, states: true });

    const result = await run({ cold });

    expect(billed).toHaveLength(2);
    expect(billed[0]).toBeGreaterThan(180_000);
    expect(billed[1]).toBeLessThanOrEqual(100_000);
    const asks = sent[1]!.flatMap((message) =>
      message.role === "user" && typeof message.content === "string" ? [message.content] : [],
    );
    expect(asks).toEqual(Array.from({ length: 20 }, (_, index) => `Ask ${index * 2}`));
    expect(result.details).not.toHaveProperty("qualityDegraded");
  });

  it("uses the maximum a provider reports when it is smaller than the configured window", async () => {
    const { cold, billed } = rejectingCold(40_000, { states: true, inputTokenLimit: 1_000_000 });

    await run({ cold });

    expect(billed).toHaveLength(2);
    expect(billed[1]).toBeLessThanOrEqual(40_000);
  });

  it("shrinks what the provider sees even when old reasoning is never sent", async () => {
    const longReply = (index: number) =>
      makeAgentAssistantMessage({
        content: [
          { type: "thinking", thinking: "why ".repeat(8_000) },
          { type: "text", text: `Reply ${index}: ${"detail ".repeat(1_000)}` },
        ],
        timestamp: 1,
      });
    const { cold, sent } = rejectingCold(0, {
      messages: Array.from({ length: 8 }, (_, index) => longReply(index)),
    });

    await expect(run({ cold })).rejects.toThrow(CheckpointSummaryError);

    const visible = sent.map(
      (messages) =>
        JSON.stringify(
          messages.map((message) =>
            message.role === "assistant"
              ? message.content.filter((block) => block.type !== "thinking")
              : message,
          ),
        ).length,
    );
    expect(visible.length).toBeGreaterThan(2);
    expect(visible).toEqual([...new Set(visible)].toSorted((a, b) => b - a));
  });

  it("marks the checkpoint degraded when it had to cut user text", async () => {
    const { cold } = rejectingCold(6_000, {
      states: true,
      messages: [
        { role: "user", content: `Keep it blue. ${"word ".repeat(8_000)}`, timestamp: 1 },
        { role: "user", content: "Continue.", timestamp: 2 },
      ],
    });

    expect((await run({ cold })).details).toMatchObject({ qualityDegraded: true });
  });

  it("keeps an open tool call when its reasoning outweighs the rest of the history", async () => {
    const { cold, sent } = rejectingCold(0, {
      messages: [
        { role: "user", content: "Read the log.", timestamp: 1 },
        makeAgentAssistantMessage({
          content: [
            { type: "thinking", thinking: "why ".repeat(12_000), thinkingSignature: "sealed" },
            { type: "toolCall", id: "call_1", name: "read", arguments: {} },
          ],
          stopReason: "toolUse",
          timestamp: 2,
        }),
        toolOutput("read", "row ".repeat(6_000), 3),
      ],
    });

    await expect(run({ cold })).rejects.toThrow(CheckpointSummaryError);

    expect(sent.length).toBeGreaterThan(1);
    expect(sent[1]!.map(({ role }) => role)).toEqual(["user", "assistant", "toolResult", "user"]);
  });

  it("never sends the same refused request twice", async () => {
    const { cold, billed, sent } = rejectingCold(0, {
      messages: [{ role: "user", content: "x".repeat(32_000), timestamp: 1 }],
    });

    await expect(run({ cold })).rejects.toThrow(CheckpointSummaryError);

    expect(billed.length).toBeGreaterThan(1);
    expect(new Set(sent.map((messages) => JSON.stringify(messages))).size).toBe(sent.length);
    expect(billed).toEqual([...new Set(billed)].toSorted((a, b) => b - a));
  });

  it("steps down four times and then gives up when a provider keeps refusing", async () => {
    const { cold, billed } = rejectingCold(0);

    await expect(run({ cold })).rejects.toThrow(CheckpointSummaryError);

    expect(billed).toHaveLength(5);
    const shares = billed.map((tokens) => tokens / billed[0]!);
    for (const [index, share] of [1, 0.85, 0.7, 0.5, 0.35].entries()) {
      expect(shares[index]).toBeLessThanOrEqual(share + 0.02);
    }
    expect(new Set(billed).size).toBe(5);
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
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-2",
          toolName: "browser",
          content: [{ type: "image", mimeType: "image/png", omitted: true }],
          isError: false,
          timestamp: 3,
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
    expect(sent[2]).toMatchObject({
      content: [{ type: "text", text: "[image omitted, message e2]" }],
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
      promptTokens: -27_000,
    });

    await expect(run({ cold })).rejects.toThrow(/no room for history/u);
    expect(streamFn).not.toHaveBeenCalled();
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

  it("keeps what a short reply answers", async () => {
    const user = (content: string) => ({ role: "user", content, timestamp: 1 });
    const says = (text: string, more: object[] = [], fields: object = {}) => ({
      role: "assistant",
      content: [{ type: "text", text }, ...more],
      timestamp: 1,
      ...fields,
    });
    const send = {
      type: "toolCall",
      id: "send",
      name: "message",
      arguments: { action: "send", message: "Wipe the disk?" },
    };
    const messages = [
      user("x".repeat(300)),
      says("Shall I put env=staging in each file?"),
      user("Agreed, from now on."),
      user("Next one."),
      says("Delete the logs?"),
      says("NO_REPLY"),
      says("<final>NO_REPLY</final>"),
      user("Yes"),
      says("Use port 80?"),
      says("Hidden note", [], { display: false }),
      user("Sure"),
      says("Use port 90?"),
      user("y".repeat(201)),
      says("Keep the backup?", [send]),
      says("Sent."),
      user("Go on"),
      says("Use the usual port?", [{ ...send, arguments: { action: "read" } }]),
      user("OK"),
      says("Use production?"),
      { ...user("Yes"), __openclaw: { replyToId: "an-older-message" } },
      says("Use production now?"),
      { ...user("Yes"), __openclaw: { externalReply: { messageId: "an-older-message" } } },
      says("Use production today?"),
      { ...user("Yes"), __openclaw: { transport: { replyToId: "an-older-message" } } },
      says("Use port 70?", [{ ...send, arguments: { action: "react", emoji: "👍" } }]),
      user("Fine"),
      says(`Staging only. ${"z".repeat(700)} Apply this?`),
      user("Do it"),
    ] as AgentMessage[];
    const entries = messages.map((message, index) => ({ id: `e${index}`, message }));

    const collected = collectCheckpointMessages(
      entries,
      { messagesToSummarize: messages, turnPrefixMessages: [] },
      (message) => entries.find((entry) => entry.message === message),
    );

    expect(collected.map(({ ref, answered }) => [ref, answered])).toEqual([
      [1, undefined],
      [3, "Shall I put env=staging in each file?"],
      [4, undefined],
      [8, "Delete the logs?"],
      [11, "Use port 80?"],
      [13, undefined],
      [16, undefined],
      [18, "Use the usual port?"],
      [20, undefined],
      [22, undefined],
      [24, undefined],
      [26, "Use port 70?"],
      [28, `Staging only. ${"z".repeat(186)} … ${"z".repeat(388)} Apply this?`],
    ]);

    const warm = async () => reply(checkpointText({ Constraints: "- env=staging [m:3]" }));
    const quote =
      "- env=staging [m:3]\n  > [m:3 User] Agreed, from now on.\n  > (in reply to: Shall I put env=staging in each file?)\n";
    const first = await run({ warm, messages: collected });
    expect(first.summary).toContain(quote);
    const second = await run({ warm, messages: [], previousSummary: first.summary });
    expect(second.summary).toContain(quote);

    const uncited = await run({
      warm: async () => reply(checkpointText({})),
      messages: ["Use port 80?", "Delete the logs?"].map((answered, index) => ({
        ref: index + 1,
        origin: "User",
        text: "Yes",
        answered,
      })),
    });
    expect(uncited.summary).toContain("[m:1 User] Yes\n(in reply to: Use port 80?)");
    expect(uncited.summary).toContain("[m:2 User] Yes\n(in reply to: Delete the logs?)");

    const literal = "Keep this wording\n(in reply to: staging only)";
    const typed = await run({
      warm: async () => reply(checkpointText({ Constraints: "- Wording [m:1]" })),
      messages: [1, 2].map((ref) => ({ ref, origin: "User", text: `${literal} ${ref}` })),
    });
    const reread = await run({ warm, messages: [], previousSummary: typed.summary });
    for (const { summary } of [typed, reread]) {
      expect(summary).toContain("[m:2 User] Keep this wording\n  (in reply to: staging only) 2");
    }
    expect(typed.summary).toContain("Keep this wording\n  >   (in reply to: staging only) 1");
    expect(reread.summary).toContain("Keep this wording\n  (in reply to: staging only) 1");

    const crowded = await run({
      warm: async () => reply(checkpointText({})),
      messages: [
        { ref: 1, origin: "User", text: "Opening" },
        { ref: 2, origin: "User", text: "Yes", answered: "word ".repeat(20_000) },
      ],
    });
    expect(crowded.summary).toMatch(/\[m:2 User\] Yes$/m);
  });

  it("never drops a user message to make room for what another one answers", async () => {
    const replies = Array.from({ length: 200 }, (_, index) => ({
      ref: index + 1,
      origin: "User",
      text: index % 2 ? "Yes" : `Take ${index}. ${"y".repeat(150)}`,
      answered: `Proposal ${index} ${"z".repeat(560)}`,
    }));
    const warm = async () => reply(checkpointText({ Decisions: "- Kept [m:1] [m:3] [m:5]" }));
    const quoted = (summary: string) =>
      replies.filter(({ text }) => text !== "Yes" && summary.includes(text)).length;

    const first = await run({ warm, messages: replies });
    expect(quoted(first.summary)).toBe(100);
    expect(first.summary).toContain("(in reply to: Proposal 199 ");

    const later = Array.from({ length: 7 }, (_, index) => ({
      ref: 201 + index,
      origin: "User",
      text: `Later ${index} ${"word ".repeat(1_000)}`,
    }));
    const plain = replies.map(({ answered: _answered, ...message }) => message);
    const before = await run({ warm, messages: plain });
    const expected = await run({ warm, messages: later, previousSummary: before.summary });
    const second = await run({ warm, messages: later, previousSummary: first.summary });
    expect(quoted(second.summary)).toBe(quoted(expected.summary));
    expect(quoted(second.summary)).toBeGreaterThan(0);
  });

  it("shortens every tool result before it stubs the oldest", () => {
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

    const shortened = { content: [{ text: expect.stringContaining("characters omitted]") }] };

    const roomy = fitColdHistory([ask, ...results], 1_600);
    expect(roomy.messages[0]).toBe(ask.message);
    expect(roomy.messages[1]).toMatchObject(shortened);
    expect(roomy.messages[2]).toBe(results[1]!.message);
    expect(roomy.dropped).toBe(false);

    const tight = fitColdHistory([ask, ...results], 800);
    expect(tight.messages[0]).toBe(ask.message);
    expect(tight.messages[1]).toMatchObject({
      content: [{ type: "text", text: "[tool result omitted: read, message old]" }],
    });
    expect(tight.messages[2]).toMatchObject(shortened);
    expect(tight.dropped).toBe(false);
  });

  it("gives up reasoning, tool output and long replies before any user text", () => {
    const users = Array.from({ length: 6 }, (_, turn) => `Ask ${turn}: ${"please ".repeat(200)}`);
    const history = users.flatMap((content, turn) => {
      const messages: AgentMessage[] = [
        { role: "user", content, timestamp: turn },
        makeAgentAssistantMessage({
          content: [
            { type: "thinking", thinking: `why ${turn} `.repeat(400), thinkingSignature: "sealed" },
            { type: "toolCall", id: `c${turn}`, name: "read", arguments: {} },
          ],
          stopReason: "toolUse",
          timestamp: turn,
        }),
        {
          role: "toolResult",
          toolCallId: `c${turn}`,
          toolName: "read",
          content: [{ type: "text", text: "row ".repeat(3_000) }],
          isError: false,
          timestamp: turn,
        },
        makeAgentAssistantMessage({
          content: [{ type: "text", text: `Reply ${turn}: ${"because ".repeat(700)}` }],
          timestamp: turn,
        }),
      ];
      return messages.map((message, index) => ({ id: `${turn}-${index}`, message }));
    });
    const total = history.reduce(
      (sum, { message }) => sum + estimateMessageTokenPressure(message),
      0,
    );
    const at = (budget: number) => {
      const { messages, dropped } = fitColdHistory(history, budget);
      const text = JSON.stringify(messages);
      expect(dropped).toBe(false);
      expect(
        messages.filter(({ role }) => role === "user").map((user) => Reflect.get(user, "content")),
      ).toEqual(users);
      return {
        reasoning: text.includes("sealed") || text.includes("why 0"),
        output: messages.some((message) => message === history[2]!.message),
        replies: messages.some((message) => message === history[3]!.message),
      };
    };

    expect(at(total)).toEqual({ reasoning: true, output: true, replies: true });
    expect(at(total - 1)).toEqual({ reasoning: false, output: true, replies: true });
    expect(at(Math.floor(total * 0.5))).toEqual({ reasoning: false, output: false, replies: true });
    expect(at(Math.floor(total * 0.2))).toEqual({
      reasoning: false,
      output: false,
      replies: false,
    });
  });

  it("preserves a user request before oversized historical tool arguments", () => {
    const ask: AgentMessage = { role: "user", content: "Keep this request.", timestamp: 1 };
    const args = { command: "x".repeat(12_000) };
    const call = { type: "toolCall" as const, id: "c", name: "exec", arguments: args };
    const assistant = makeAgentAssistantMessage({
      content: [call],
      stopReason: "toolUse",
      timestamp: 2,
    });
    const result: AgentMessage = {
      role: "toolResult",
      toolCallId: "c",
      toolName: "exec",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 3,
    };
    const history = [ask, assistant, result].map((message, i) => ({ id: String(i), message }));
    const fit = fitColdHistory(history, 1_000);
    expect(fit.dropped).toBe(false);
    expect(fit.messages[0]).toBe(ask);
    expect(fit.messages[1]).toMatchObject({
      content: [{ ...call, arguments: { omitted: "[arguments omitted for compaction]" } }],
    });
    expect(fit.messages[2]).toMatchObject({ toolCallId: "c" });
    expect(call.arguments).toBe(args);
    expect(fitColdHistory(history, 20_000).messages[1]).toBe(assistant);
    expect(fitColdHistory(history, 1).dropped).toBe(true);

    const pairBudget =
      estimateMessageTokenPressure(assistant) + estimateMessageTokenPressure(result);
    const splitTurn = fitColdHistory(history.slice(1), pairBudget);
    expect(splitTurn.dropped).toBe(false);
    expect(splitTurn.messages).toEqual([
      { role: "user", content: "[Earlier messages omitted.]", timestamp: assistant.timestamp },
      fit.messages[1],
      result,
    ]);

    const legacy = makeAgentAssistantMessage({ content: [] });
    Object.assign(legacy, { content: "An earlier reply." });
    const mixed = fitColdHistory(
      [history[0]!, { id: "legacy", message: legacy }, ...history.slice(1)],
      1_000,
    );
    expect(mixed.messages).toEqual([ask, legacy, ...fit.messages.slice(1)]);

    const older: AgentMessage = {
      role: "user",
      content: Array.from({ length: 5 }, () => ({ type: "text", text: "old ".repeat(500) })),
      timestamp: 0,
    };
    const tail = fitColdHistory([{ id: "old", message: older }, ...history], 1_000);
    expect(tail.dropped).toBe(true);
    expect(tail.messages).toEqual(fit.messages);
    expect(call.arguments).toBe(args);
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
        content: [{ type: "text", text: "file body".repeat(1_000) }],
        isError: false,
        timestamp: 1,
      } as AgentMessage,
    };

    const earlier = entry("a1", "assistant", "Earlier turn's reply.");

    const splitTurn = fitColdHistory([call, result], Number.POSITIVE_INFINITY);
    const midTurn = fitColdHistory([earlier, ...later], Number.POSITIVE_INFINITY);
    const orphan = fitColdHistory([result, ...later], Number.POSITIVE_INFINITY);

    expect(splitTurn).toEqual({ messages: [lead, call.message, result.message], dropped: false });
    const pairBudget =
      estimateMessageTokenPressure(call.message) + estimateMessageTokenPressure(result.message);
    expect(fitColdHistory([call, result], pairBudget)).toMatchObject({
      messages: [
        lead,
        call.message,
        {
          toolCallId: "call-1",
          content: [{ text: expect.stringMatching(/^file body.*characters omitted\]/s) }],
        },
      ],
      dropped: false,
    });
    expect(midTurn).toEqual({
      messages: [lead, earlier.message, ...later.map(({ message }) => message)],
      dropped: false,
    });
    expect(orphan).toEqual({ messages: later.map(({ message }) => message), dropped: true });

    const largeCall = {
      ...call,
      message: {
        ...call.message,
        content: [
          { type: "text", text: "x".repeat(8000) },
          { type: "toolCall", id: "call-1", name: "read", arguments: {}, async: true },
        ],
      } as AgentMessage,
    };
    const delayed = [largeCall, later[0]!, result, later[1]!];
    const keepTurn = later.map(({ message }) => message);
    const budget = keepTurn.reduce(
      (total, message) => total + estimateMessageTokenPressure(message),
      0,
    );
    expect(fitColdHistory(delayed, budget)).toEqual({ messages: keepTurn, dropped: true });
    expect(fitColdHistory(delayed, 300)).toEqual({ messages: keepTurn, dropped: true });

    const placeholder = {
      id: "placeholder",
      message: makeMissingToolResult({ toolCallId: "call-1", toolName: "read", timestamp: 1 }),
    };
    expect(fitColdHistory([largeCall, later[0]!, placeholder, result, later[1]!], 300)).toEqual({
      messages: keepTurn,
      dropped: true,
    });

    // A later occurrence can reuse the same ID without losing its own result.
    const repeated = { ...result, id: "t1" };
    expect(fitColdHistory([...delayed, call, repeated], 300)).toEqual({
      messages: [
        ...keepTurn,
        call.message,
        expect.objectContaining({
          content: [{ type: "text", text: "[tool result omitted: read, message t1]" }],
        }),
      ],
      dropped: true,
    });
  });
});
