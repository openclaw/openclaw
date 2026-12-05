import { describe, expect, it, vi } from "vitest";
import { createFileOps } from "../../../../packages/agent-core/src/harness/compaction/file-operations.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import {
  CheckpointSummaryError,
  collectCheckpointMessages,
  runCheckpointCompaction,
  stubOldestToolResults,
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
}) {
  return runCheckpointCompaction({
    preparation,
    source: { messages: options.messages ?? region, previousSummary: options.previousSummary },
    toolNames: new Set(options.tools ?? []),
    ...(options.warm ? { warm: options.warm } : {}),
    cold: options.cold ?? vi.fn<CheckpointRequest>(async () => reply("", "error")),
    signal: new AbortController().signal,
  });
}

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
      "## Pending asks\n- confirm the deploy target [m:1]\n  > [m:1 User] Deploy to staging-eu-2 only.\n  > Never touch prod.\n",
    );
    // Quoted once, at its first citation, and not repeated among recent messages.
    expect(summary.match(/\[m:1 User\]/g)).toHaveLength(1);
    // Recent messages hold human text only; inter-session text is reached by citation.
    expect(summary).toMatch(
      /\n## Recent messages \(verbatim\)\n\[m:5 User\] Also rename the flag to fast_path\.$/,
    );
    expect(summary).not.toContain("Child finished");
  });

  it("never shortens human text, cited or recent", async () => {
    const long = "Keep every detail of this request. ".repeat(350);
    const { summary } = await run({
      warm: async () => reply(checkpointText({ "Pending asks": "- the long ask [m:7]" })),
      messages: [
        { ref: 7, origin: "User", text: long, entryId: "e7" },
        { ref: 9, origin: "User", text: `${long}again`, entryId: "e9" },
      ],
      tools: ["sessions_search", "sessions_history"],
    });

    expect(summary).toContain(`  > [m:7 User] ${long.trimEnd()}`);
    expect(summary).toContain(`[m:9 User] ${long}again`);
    expect(summary).not.toContain("…");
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

  it.each([
    [["sessions_search", "sessions_history"], true],
    [["sessions_search"], false],
    [[], false],
  ] as const)("adds the recovery footer only with both tools (%j)", async (tools, footer) => {
    const { summary } = await run({ warm: async () => reply(checkpointText()), tools: [...tools] });

    expect(summary.includes("call `sessions_search`")).toBe(footer);
  });
});

describe("checkpoint inputs", () => {
  it("indexes external, unmarked and inter-session users but not cron or internal input", () => {
    const messages = [
      ["telegram ask", undefined],
      ["web ask", { kind: "external_user" }],
      ["child result", { kind: "inter_session" }],
      ["cron tick", { kind: "internal_system", sourceTool: "cron" }],
      ["handoff", { kind: "internal_system" }],
    ].map(
      ([content, provenance]) =>
        ({
          role: "user",
          content,
          timestamp: 1,
          ...(provenance ? { provenance } : {}),
        }) as AgentMessage,
    );
    const entries = messages.map((message, index) => ({ id: `e${index}`, message }));

    const collected = collectCheckpointMessages(
      [{ id: "root" }, ...entries],
      { messagesToSummarize: messages, turnPrefixMessages: [] },
      (message) => entries.find((entry) => entry.message === message),
    );

    expect(collected).toEqual([
      { ref: 2, origin: "User", text: "telegram ask", entryId: "e0" },
      { ref: 3, origin: "User", text: "web ask", entryId: "e1" },
      { ref: 4, origin: "Inter-session input", text: "child result", entryId: "e2" },
    ]);
  });

  it("stubs the oldest tool results first until the history fits", () => {
    const history = ["old", "new"].map((id) => ({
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

    const messages = stubOldestToolResults(history, 1_500);

    expect(messages[0]).toMatchObject({
      content: [{ type: "text", text: "[tool result omitted: read, message old]" }],
    });
    expect(messages[1]).toBe(history[1]!.message);
  });
});
