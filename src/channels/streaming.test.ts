import { expect, it } from "vitest";
import { projectAgentToolActivity } from "../infra/agent-activity-events.js";
import { createChannelProgressDraftCompositor } from "./progress-draft-compositor.js";
import { resolveChannelStreamingChunkMode as readChunkMode } from "./streaming-config-readers.js";
import {
  type AgentPlanStep,
  type ChannelProgressDraftLineInput,
  type ChannelStreamingProgressConfig,
  buildChannelProgressDraftLine as buildLineInput,
  buildChannelProgressDraftLineForEntry as buildForEntry,
  formatChannelProgressDraftLineForEntry as formatForEntry,
  formatChannelProgressDraftText as formatText,
  formatPlanChecklistLines as formatChecklist,
  normalizeAgentPlanSteps,
  mergeChannelProgressDraftLine as mergeLine,
  resolveChannelStreamingBlockEnabled,
  resolveChannelStreamingProgressCommentary as readCommentary,
  resolveChannelStreamingProgressNarration as readNarration,
  formatChannelProgressDraftLine as formatLine,
  isChannelProgressDraftWorkToolName,
  resolveChannelStreamingBlockCoalesce as readCoalesce,
  resolveChannelStreamingNativeTransport as readNative,
  resolveChannelStreamingPreviewCommandText as readCommand,
  resolveChannelStreamingPreviewChunk as readChunk,
  resolveChannelStreamingSuppressDefaultToolProgressMessages,
  resolveChannelStreamingPreviewToolProgress as readTools,
} from "./streaming.js";

const inheritedBlock = (mode: string) =>
  resolveChannelStreamingBlockEnabled(
    { streaming: { mode } },
    { previewAvailable: true, blockStreamingDefault: "on" },
  );
const rawCommandEntry = { streaming: { progress: { commandText: "raw" } } };
type ItemInput = Extract<ChannelProgressDraftLineInput, { event: "item" }>;
const item = (overrides: Omit<ItemInput, "event">): ItemInput => ({ event: "item", ...overrides });
const toolInput = (
  name: string,
  args: Record<string, unknown>,
): Extract<ChannelProgressDraftLineInput, { event: "tool" }> => ({
  event: "tool",
  name,
  args,
});
const step = (text: string, status: AgentPlanStep["status"] = "pending"): AgentPlanStep => ({
  step: text,
  status,
});
function draftText(
  lines: Parameters<typeof formatText>[0]["lines"],
  progress: ChannelStreamingProgressConfig,
  options: Omit<Parameters<typeof formatText>[0], "lines" | "entry"> = {},
) {
  return formatText({ entry: { streaming: { mode: "progress", progress } }, lines, ...options });
}

it("keeps prepared titles and failure outcomes when detail text is unchanged", () => {
  const input = item({
    name: "process",
    title: "Check",
    progressText: "job",
  });
  const running = formatForEntry(undefined, { ...input, status: "running" });
  const failed = formatForEntry(undefined, { ...input, status: "failed" });
  expect(running).toContain("Check");
  expect(failed).toContain("Check");
  expect(failed).toContain("failed");
  expect(failed).toContain("job");
  expect(failed).not.toBe(running);
});

it("bounds prepared path titles at the configured maxLineChars", () => {
  const maxLineChars = 40;
  const path = `/tmp/${"deep/".repeat(40)}file.txt`;
  const entry = { streaming: { progress: { maxLineChars } } };
  const input = item({ name: "read", title: path, meta: path, status: "failed" });
  const line = buildForEntry(entry, input, { toolIcons: true });

  expect(line?.label).toContain("…");
  expect(line?.label).toMatch(/file\.txt$/);
  expect(line?.text).toContain("failed");
  expect(Array.from(line!.text).length).toBeLessThanOrEqual(maxLineChars);
});

it("keeps plan arguments out of generic tool and item rows", () => {
  const name = "progress_card";
  const args = {
    markdown: '<progress aria-label="CI · 2/3" value="2" max="3"></progress>',
    plan: [{ step: "Inspect", status: "in_progress" }],
  };
  expect(buildLineInput(toolInput(name, args))).toBeUndefined();
  expect(buildLineInput(item({ itemKind: "tool", name, meta: args.markdown }))).toBeUndefined();
  expect(
    ["message", "react", "web_search", "exec"].map(isChannelProgressDraftWorkToolName),
  ).toEqual([false, false, true, true]);
});

it("keeps blocked plan-tool attention without raw argument metadata", () => {
  const input = item({ itemId: "plan", name: "progress_card", status: "blocked", meta: "private" });
  expect(buildLineInput(input)).toMatchObject({
    id: "plan",
    status: "blocked",
    text: "Progress Card",
  });
});

it("defaults entry-backed command progress to status and preserves explicit raw text", () => {
  const input = { ...toolInput("exec", { command: "echo private" }), phase: "start" };

  const line = buildForEntry(undefined, input);
  expect(line?.text).toBe("Exec");
  expect(line?.icon).toBeUndefined();
  expect(draftText(line ? [line, { ...line, icon: "🔧" }] : [], { label: false })).toBe(
    "• Exec\n🔧 Exec",
  );
  expect(buildForEntry(rawCommandEntry, input, { detailMode: "raw" })?.text).toContain(
    "echo private",
  );

  const namespaced = { ...input, name: "server.exec" };
  expect(buildForEntry(undefined, namespaced)?.text).not.toContain("echo private");
  expect(buildForEntry(rawCommandEntry, namespaced)?.text).toContain("echo private");
});
it.each<[ChannelProgressDraftLineInput, string]>([
  [
    { event: "command-output", name: "exec", phase: "end", title: "echo private", exitCode: 1 },
    "exit 1",
  ],
  [
    item({
      itemKind: "command",
      name: "exec",
      phase: "start",
      status: "running",
      meta: "echo private",
    }),
    "Exec",
  ],
])("hides command text unless raw output is requested: %j", (input, statusText) => {
  expect(buildLineInput(input)?.text).toBe(statusText);
  expect(buildLineInput(input, { commandText: "raw" })?.text).toContain("echo private");
});
it("renders capitalized shell tools and their summary as one line", () => {
  const name = "Bash";
  const args = { command: "echo alpha", description: "print text" };
  const input = { ...toolInput(name, args), toolCallId: "call-1", phase: "start" };
  const structured = buildLineInput(input, { commandText: "raw" });
  const merged = mergeLine(
    structured ? [structured] : [],
    { kind: "item", label: "", text: "`print text`", prefix: false },
    { maxLines: 8 },
  );

  expect(merged).toHaveLength(1);
  expect(structured).toMatchObject({ detail: "print text", text: "print text" });
});
it("preserves SDK default retention of non-zero exits over newer activity", () => {
  const exit = {
    id: "command-1",
    kind: "command-output" as const,
    label: "Exec",
    text: "exit 1",
    status: "exit 1",
  };
  const lines = mergeLine(
    [exit, { id: "read-1", kind: "tool", label: "Read", text: "Read first file" }],
    { id: "read-2", kind: "tool", label: "Read", text: "Read second file" },
    { maxLines: 2 },
  );

  expect(lines.map((line) => line.text)).toEqual(["exit 1", "Read second file"]);
});
it("normalizes external-plugin string steps and typed entries, dropping blanks", () => {
  expect(
    normalizeAgentPlanSteps([
      "Inspect",
      "  ",
      { step: "  Patch  ", status: "in_progress" },
      { step: "   ", status: "pending" },
      { step: "Test", status: "bogus" },
    ]),
  ).toEqual([step("Inspect"), step("Patch", "in_progress")]);
  expect(normalizeAgentPlanSteps(undefined)).toBeUndefined();
});
it.each([
  ["partial", false],
  ["off", true],
  ["invalid", true],
] as const)("resolves inherited block defaults for %s preview", (mode, expected) => {
  expect(inheritedBlock(mode)).toBe(expected);
});

const plan = [step("Inspect", "completed"), step("Patch", "in_progress"), step("Verify")];

it("preserves SDK summary exit priority over a full plan", () => {
  const text = draftText(
    [{ kind: "command-output", label: "Exec", text: "exit 1", status: "exit 1" }],
    { toolProgress: true, label: false, maxLines: 3 },
    { presentation: "summary", plan },
  );

  expect(text).toContain("exit 1");
  expect(text).toContain("Patch");
  expect(text.split("\n").filter(Boolean)).toHaveLength(3);
});

it.each([
  { maxLines: 1, steps: plan, expected: ["✅ 1/3 done"] },
  {
    maxLines: 3,
    steps: [
      step("Done", "completed"),
      step("Active", "in_progress"),
      ...["Next", "Later", "Last"].map((name) => step(name)),
    ],
    expected: ["✅ 1/5 done", "▸ Active", "▢ Last"],
  },
])(
  "keeps the summary and active step within $maxLines checklist lines",
  ({ maxLines, steps, expected }) => {
    expect(formatChecklist(steps, { maxLines, maxLineChars: 80 })).toEqual(expected);
  },
);

it.each([
  {
    lines: ["Exec"],
    progress: { label: false as const },
    options: { narration: "Working.", plan },
    expected: "Working.\n\n• Exec\n✅ Inspect\n▸ Patch\n▢ Verify",
  },
  {
    lines: ["tool one", "tool two"],
    progress: { label: false as const, maxLines: 2 },
    options: { plan: [step("Active", "in_progress"), step("Next")] },
    expected: "▸ Active\n▢ Next",
  },
])(
  "renders the plan within the draft budget: $expected",
  ({ lines, progress, options, expected }) => {
    expect(draftText(lines, progress, options)).toBe(expected);
  },
);

it("honors the caller's mode when resolving commentary", () => {
  const entry = { streaming: { progress: { commentary: true } } };
  expect(readCommentary(entry, false, "progress")).toBe(true);
  expect(readCommentary(entry, false, "partial")).toBe(false);
  expect(readCommentary({ streaming: { ...entry.streaming, mode: "progress" } }, false)).toBe(true);
});

it("resolves the narration toggle with default on", () => {
  expect(readNarration(undefined)).toBe(true);
  expect(readNarration({ streaming: { mode: "progress" } })).toBe(true);
  expect(readNarration({ streaming: { progress: { narration: false } } })).toBe(false);
});
type CommandInput = Extract<
  ChannelProgressDraftLineInput,
  { event: "tool" | "item" | "command-output" }
>;
const commandItem = { event: "item" as const, itemId: "command:call-1", itemKind: "command" };
const commandOutput = { event: "command-output" as const, itemId: "command:call-1", phase: "end" };

function buildLine(input: CommandInput, markdown = false) {
  const line = buildLineInput(
    { toolCallId: "call-1", name: "exec", ...input },
    { commandText: "raw", markdown },
  );
  if (!line) {
    throw new Error("expected command progress");
  }
  return line;
}

function commandSequence(): CommandInput[] {
  const status = "failed";
  const family = (kind: string, title: string) =>
    item({
      itemId: `${kind}:call-1`,
      itemKind: kind,
      title,
      meta: "run tests · pty · elevated",
    });
  const tool = { ...family("tool", "exec run tests · pty · elevated"), commandBearing: true };
  const command = family("command", "command run tests · pty · elevated");
  const output = { event: "command-output" as const, phase: "end", status, exitCode: 1 };
  return [
    { event: "tool", itemId: tool.itemId, phase: "start", args: { command: "pnpm test" } },
    { ...tool, phase: "start", status: "running" },
    { ...command, phase: "start", status: "running" },
    output,
    { ...tool, phase: "end", status },
    { ...command, phase: "end", status, summary: "3 tests failed" },
    { ...output, itemId: command.itemId, title: command.title },
  ];
}

it.each(
  [false, true, undefined].flatMap((toolProgress) =>
    [false, true].map((reasoningGate) => ({ toolProgress, reasoningGate })),
  ),
)(
  "separates reasoning around prepared work (tools=$toolProgress, reasoning=$reasoningGate)",
  async ({ toolProgress, reasoningGate }) => {
    const before = "Checking the input before running the operation";
    const after = "Comparing the results";
    const progress = createChannelProgressDraftCompositor({
      active: true,
      mode: "progress",
      seed: "reasoning-boundary",
      preparedItems: true,
      showWorkStatus: true,
      reasoningGate,
      entry: { streaming: { progress: { toolProgress, maxLineChars: before.length + 2 } } },
    });
    await progress.pushReasoningProgress(before, { snapshot: true });
    await progress.pushItemEvent({
      itemId: "tool:read-1",
      kind: "tool",
      name: "read",
      phase: "start",
      status: "running",
    });
    await progress.pushReasoningProgress(`${before}\n\n${after}`, { snapshot: true });
    expect(progress.getSnapshot().lines).toEqual([
      ...(reasoningGate ? [`_${before}_`] : []),
      ...(toolProgress === false ? [] : [expect.objectContaining({ label: "Read" })]),
      ...(reasoningGate ? [`_${after}_`] : []),
    ]);
  },
);

it("keeps completed edit stats without storing named work rows when tool progress is disabled", async () => {
  const progress = createChannelProgressDraftCompositor({
    active: true,
    mode: "progress",
    seed: "quiet-edit",
    entry: { streaming: { progress: { toolProgress: false, label: "working" } } },
    preparedItems: true,
    showWorkStatus: true,
  });
  const edit = { toolCallId: "edit-1", name: "edit" };
  await progress.pushToolEvent({
    ...edit,
    phase: "start",
    args: { path: "example.txt", oldText: "one", newText: "two\nthree" },
  });
  expect(progress.getSnapshot().diffStat).toBeUndefined();
  await progress.pushItemEvent({
    ...edit,
    itemId: "tool:edit-1",
    kind: "tool",
    phase: "end",
    status: "completed",
  });
  expect(progress.getSnapshot()).toMatchObject({
    lines: [],
    diffStat: { files: 1, added: 2, removed: 1 },
  });
});

it("keeps one command row through failed terminal delivery", async () => {
  const commandText = "`run tests`";
  const detail = `pty · elevated · ${commandText}`;
  let rendered = "";
  const progress = createChannelProgressDraftCompositor({
    active: true,
    mode: "progress",
    seed: "command-correlation",
    entry: { streaming: { progress: { label: false, toolProgress: true, maxLines: 4 } } },
    update: (text) => {
      rendered = text;
      return true;
    },
  });
  try {
    const inputs = commandSequence();
    for (const [index, input] of inputs.entries()) {
      await progress.pushToolProgress(buildLine(input, true));
      const lines = progress.getSnapshot().lines;
      expect(lines, `event ${index}`).toHaveLength(1);
      expect(lines[0], `event ${index}`).toMatchObject({
        id: "tool:call-1",
        detail: index === 0 ? commandText : detail,
      });
    }
    await progress.start();
    expect(progress.getSnapshot().lines[0]).toMatchObject({ text: `exit 1; ${detail}` });
    expect(rendered.match(/run tests/g)).toHaveLength(1);
  } finally {
    progress.cancel();
  }
});

it("keeps a flagged output title when it describes different work", () => {
  const previous = buildLine({
    ...commandItem,
    status: "running",
    meta: "inspect files · pty",
  });
  const output = buildLine({
    ...commandOutput,
    title: "command run tests · pty",
    exitCode: 0,
  });
  expect(mergeLine([previous], output, { maxLines: 4 })[0]?.detail).toBe("pty · command run tests");
  expect(mergeLine([], output, { maxLines: 4 })[0]?.detail).toBe("pty · command run tests");
});

it("replaces a terminal failure when recovered output names no command", () => {
  const endedLine = buildLine({
    ...commandItem,
    phase: "end",
    status: "failed",
    progressText: "install dependencies failed",
  });
  const recoveredOutput = buildLine({ ...commandOutput, exitCode: 0 });
  expect(endedLine.detail).toBe("install dependencies failed");
  const merged = mergeLine([endedLine], recoveredOutput, { maxLines: 4 });
  expect(merged).toHaveLength(1);
  expect(merged[0]).toMatchObject({ kind: "command-output", status: "completed" });
  expect(merged[0]).not.toHaveProperty("detail");
});

const progressEntry = (progress: ChannelStreamingProgressConfig) => ({ streaming: { progress } });
const render: typeof draftText = (lines, progress, options) =>
  formatText({ entry: progressEntry(progress), lines, ...options });
const commentary = (text: string) => ({
  kind: "item" as const,
  text,
  label: "Commentary",
  prefix: false,
});

const coalesce = { minChars: 40, maxChars: 80, idleMs: 250 };
const chunk = { minChars: 10, maxChars: 20, breakPreference: "sentence" } as const;
const readBlock = (entry: Parameters<typeof resolveChannelStreamingBlockEnabled>[0]) =>
  resolveChannelStreamingBlockEnabled(entry, {
    previewAvailable: true,
    blockStreamingDefault: "off",
  });
it.each([
  [readChunkMode, { chunkMode: "newline" }, "newline"],
  [readNative, { nativeTransport: true }, true],
  [readBlock, { block: { enabled: true } }, true],
  [readCoalesce, { block: { coalesce } }, { minChars: 40, maxChars: 80, idleMs: 250 }],
  [readChunk, { preview: { chunk } }, { minChars: 10, maxChars: 20, breakPreference: "sentence" }],
  [readTools, { preview: { toolProgress: false } }, false],
  [readCommand, { preview: { commandText: "raw" } }, "raw"],
] as const)("reads canonical nested streaming config with %s", (read, streaming, expected) => {
  expect(read({ streaming })).toEqual(expected);
});

it.each([
  ["partial", undefined, true],
  ["block", { toolProgress: true }, true],
  ["progress", { toolProgress: true }, false],
])("keeps progress-only configuration scoped to progress mode: %s", (mode, preview, expected) => {
  expect(
    readTools({
      streaming: { mode, preview, progress: { toolProgress: false } },
    }),
  ).toBe(expected);
});

it("suppresses standalone tool progress for active preview drafts", () => {
  const suppress = resolveChannelStreamingSuppressDefaultToolProgressMessages;
  const partial = { streaming: { mode: "partial", preview: { toolProgress: false } } };
  const progress = { streaming: { mode: "progress", progress: { toolProgress: false } } };
  expect(suppress(progress)).toBe(true);
  expect(suppress(partial, { draftStreamActive: true })).toBe(true);
  expect(suppress({ streaming: { mode: "progress" } }, { draftStreamActive: false })).toBe(false);
});

it.each([
  [`${"a".repeat(104)} important.json trailing text`, `${"a".repeat(104)} important.json…`],
  [`${"𠮷".repeat(40)} ${"x".repeat(100)}`, `${"𠮷".repeat(40)} ${"x".repeat(78)}…`],
])("preserves the code-point budget for a long progress label", (label, expected) => {
  expect(render([], { label })).toBe(expected);
});

it("formats bounded progress draft text", () => {
  const patch = buildLineInput({
    event: "patch",
    summary: "1 modified",
    modified: ["/tmp/demo/index.html"],
  });
  if (!patch) {
    throw new Error("expected patch progress");
  }
  const entry = progressEntry({ label: "Shelling", maxLines: 2, maxLineChars: 80 });
  expect(
    formatText({
      entry,
      lines: [" tool: read ", "patch applied", "tests done"],
      formatLine: (line) => `\`${line}\``,
    }),
  ).toBe("• `patch applied`\n• `tests done`");
  expect(formatText({ entry, lines: [patch, "plain update"] })).toBe(
    "• 1 modified; /tmp/demo/index.html\n• plain update",
  );
  expect(render([commentary("_Checking source data before summarizing._")], { label: false })).toBe(
    "_Checking source data before summarizing._",
  );
});

it("falls back to plain commentary when compaction drops the closing italic marker", () => {
  expect(render([commentary(`_${"x".repeat(80)}_`)], { label: false, maxLineChars: 32 })).toBe(
    `${"x".repeat(30)}…`,
  );
});

it("keeps compacted raw progress lines from leaking unmatched markdown backticks", () => {
  const line = buildLineInput(
    toolInput("exec", {
      command: `node scripts/check-${"long-".repeat(8)}path /tmp/${"deep/".repeat(20)}index.ts --flag value`,
    }),
    { detailMode: "raw", commandText: "raw" },
  );

  const text = formatText({
    entry: progressEntry({ label: "Shelling" }),
    lines: line ? [line] : [],
  });

  expect(text).toMatch(/^Shelling\n\n• run node script/u);
  expect(text).toContain("…");
  expect(text).toMatch(/index\.ts --flag value$/u);
  expect(text.match(/`/g) ?? []).toHaveLength(0);
});

it("hides empty reasoning but renders reasoning text", () => {
  const input = { event: "item", itemKind: "analysis", title: "Reasoning" } as const;
  expect(formatLine(input)).toBeUndefined();
  expect(formatLine({ ...input, progressText: "Reading the code path" })).toBe(
    "Reading the code path",
  );
});

it("keeps the longest fitting whole-word prefix in rendered reasoning", async () => {
  const seed = 2137;
  let state = seed;
  const pick = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 24) % bound;
  };
  const vocabulary = ["checking", "résumé", "αρχείο", "проверка", "𠮷田さん", "東京支店", "مرحبا"];
  for (let sample = 0; sample < 16; sample++) {
    const words = [
      "𠮷田さん",
      ...Array.from({ length: 10 }, () => vocabulary[pick(vocabulary.length)]!),
    ];
    const text = words.join(" ");
    const prefix = words.slice(0, 7 + pick(3)).join(" ");
    for (const extra of [0, 2 + pick(2)]) {
      const maxLineChars = Array.from(prefix).length + 3 + extra;
      let rendered = "";
      const progress = createChannelProgressDraftCompositor({
        active: true,
        mode: "progress",
        seed: "reasoning-words",
        entry: { streaming: { progress: { label: false, toolProgress: true, maxLineChars } } },
        update: (value) => {
          rendered = value;
          return true;
        },
      });
      try {
        await progress.pushToolProgress("Exec", { startImmediately: true });
        await progress.pushReasoningProgress(text);
        expect(rendered, JSON.stringify({ seed, sample, maxLineChars, text })).toBe(
          `• Exec\n• _${prefix}…_`,
        );
      } finally {
        progress.cancel();
      }
    }
  }
});

it("updates keyed progress lines in place", () => {
  const input = item({ itemId: "preamble-1", itemKind: "preamble", title: "Preamble" });
  const first = buildLineInput({ ...input, progressText: "Checking" });
  const second = buildLineInput({ ...input, progressText: "Checking stream" });
  if (!first || !second) {
    throw new Error("expected preamble progress lines");
  }

  const lines = mergeLine<string | NonNullable<typeof first>>(["Exec"], first, { maxLines: 4 });
  const updated = mergeLine(lines, second, { maxLines: 4 });

  expect(updated).toMatchObject(["Exec", { id: "preamble-1", text: "Checking stream" }]);
  expect(render(updated, { label: false })).toBe("• Exec\n• Checking stream");
});

it.each([
  ["read", { path: "/tmp/report.txt" }, "Read", "from /tmp/report.txt"],
  [
    "knowledge_record",
    { id: "00000000-0000-4000-8000-000000000002" },
    "Read knowledge record",
    undefined,
  ],
  [
    "knowledge_remember",
    { requestId: "00000000-0000-4000-8000-000000000001", items: [{ text: "Private claim" }] },
    "Remember knowledge",
    undefined,
  ],
  [
    "sessions_history",
    { sessionKey: "agent:demo:subagent:opaque", limit: 8, includeTools: true },
    "Read session history",
    undefined,
  ],
  [
    "sessions_spawn",
    { label: "Check streaming", runTimeoutSeconds: 600, task: "Private instructions" },
    "Start subagent",
    "Check streaming",
  ],
  [
    "sessions_send",
    {
      sessionKey: "agent:demo:subagent:opaque",
      label: "Check streaming",
      timeoutSeconds: 30,
      message: "Private instructions",
    },
    "Send to session",
    "Check streaming",
  ],
  [
    "sessions_send",
    {
      sessionKey: "agent:demo:subagent:00000000-0000-4000-8000-000000002633",
      label: "Check streaming",
    },
    "Send to session",
    "Check streaming …2633",
  ],
  [
    "sessions_history",
    { sessionKey: "agent:demo:subagent:00000000-0000-4000-8000-00000000a4f0" },
    "Read session history",
    "…a4f0",
  ],
  [
    "subagents",
    { action: "steer", target: "Review browser" },
    "Send to subagent",
    "Review browser",
  ],
  [
    "subagents",
    {
      action: "steer",
      target: "00000000-0000-4000-8000-000000002633",
      message: "Private instructions",
    },
    "Send to subagent",
    "…2633",
  ],
  ["nodes", { action: "status" }, "List nodes", undefined],
  ["sessions_send", { sessionKey: "agent:demo:subagent:opaque" }, "Send to session", undefined],
  [
    "nodes",
    {
      action: "invoke",
      invokeCommand: "system.which",
      node: "preview-node",
      invokeParamsJson: JSON.stringify({ bins: ["git", "node", "pnpm"] }),
    },
    "Invoke node operation",
    "invoke command system.which, node preview-node",
  ],
] as const)(
  "prepares readable %s activity without diagnostic identifiers",
  (name, args, label, detail) => {
    const activity = projectAgentToolActivity({ toolCallId: "call", name, args, phase: "start" });
    expect(activity.status).toBe("running");
    for (const input of [
      { event: "item" as const, ...activity, itemKind: activity.kind },
      toolInput(name, args),
    ]) {
      const line = buildForEntry(undefined, input);
      expect(line?.label).toBe(label);
      expect(line?.detail).toBe(detail);
      if (!detail) {
        expect(formatForEntry(undefined, input)).toBe(
          input.event === "item" ? `${label}: running` : label,
        );
      }
      expect(line?.text).not.toMatch(/opaque|00000000|Private|timeout|tools true/);
    }
  },
);

it("keeps titled node execution private under status policy and diagnostic under raw policy", () => {
  const activity = projectAgentToolActivity({
    toolCallId: "command",
    name: "exec",
    phase: "start",
    args: {
      title: "Check runtime version",
      command: "node --version",
      host: "node",
      node: "preview-node",
    },
  });
  const input = { event: "item" as const, ...activity, itemKind: activity.kind };
  expect(formatForEntry(undefined, input)).toBe("Exec: running");
  expect(buildForEntry(rawCommandEntry, input)?.detail).toBe(
    "Check runtime version, node: preview-node",
  );
});

function createReasoningProgress(progressConfig: Record<string, unknown>) {
  return createChannelProgressDraftCompositor({
    active: true,
    mode: "progress",
    seed: "reasoning-rows",
    entry: { streaming: { mode: "progress", progress: progressConfig } },
    update: () => true,
  });
}

const reasoningRow = (text: string) => ({
  id: "reasoning:1",
  kind: "item" as const,
  text,
  label: "Reasoning",
});

it("keeps the reasoning burst open when its own projection is admitted as a line", async () => {
  const progress = createReasoningProgress({ toolProgress: true, maxLines: 8 });
  try {
    expect(progress.mergeReasoningProgress("Reading ")).toBe("Reading");
    await progress.pushToolProgress(reasoningRow("Reading"), {
      startImmediately: true,
      reasoningLine: true,
    });
    expect(progress.mergeReasoningProgress("the handler")).toBe("Reading the handler");

    expect(progress.mergeReasoningProgress("<think>Fresh", { snapshot: true })).toBe("Fresh");
    await progress.pushToolProgress(reasoningRow("Fresh"), {
      startImmediately: true,
      reasoningLine: true,
    });
    expect(progress.mergeReasoningProgress(" snapshot</think>")).toBe("Fresh snapshot");

    await progress.pushToolProgress("🛠️ ls", { startImmediately: true });
    expect(progress.mergeReasoningProgress("Next thought")).toBe("Next thought");
  } finally {
    progress.cancel();
  }
});

it("stores a channel's reasoning rows on a quiet draft but not its tool rows", async () => {
  const progress = createReasoningProgress({ toolProgress: false, label: false });
  try {
    await progress.pushToolProgress(reasoningRow("Reading"), {
      startImmediately: true,
      reasoningLine: true,
    });
    await progress.pushToolProgress("🛠️ ls", { startImmediately: true });
    expect(progress.getSnapshot().lines).toEqual([expect.objectContaining({ id: "reasoning:1" })]);
  } finally {
    progress.cancel();
  }
});

it("replaces superseded running wrapper rows in-place and routes sole-child updates only when opted in", async () => {
  const rendered: string[] = [];
  const progress = createChannelProgressDraftCompositor({
    preparedItems: true,
    replaceRunningParentItems: true,
    active: true,
    mode: "progress",
    seed: "replaces-item-id",
    toolIcons: true,
    entry: { streaming: { mode: "progress", progress: { toolProgress: true, maxLines: 8 } } },
    shouldStartNow: () => true,
    update: (text) => {
      rendered.push(text);
      return true;
    },
  });
  try {
    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      phase: "start",
      status: "running",
    });
    await progress.pushItemEvent({
      itemId: "tool:other",
      toolCallId: "other",
      kind: "tool",
      name: "read",
      title: "Read",
      meta: "foo.ts",
      phase: "start",
      status: "running",
    });
    expect(
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id)),
    ).toEqual(["tool:outer-1", "tool:other"]);

    await progress.pushItemEvent({
      itemId: "tool:inner-1",
      toolCallId: "inner-1",
      replacesItemId: "tool:outer-1",
      kind: "tool",
      name: "web_fetch",
      title: "Web Fetch",
      meta: "https://example.com",
      phase: "start",
      status: "running",
    });
    expect(
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id)),
    ).toEqual(["tool:inner-1", "tool:other"]);

    // Internal wrapper update (no progressText) is suppressed without resurrecting outer-1.
    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      phase: "update",
      status: "running",
    });
    expect(
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id)),
    ).toEqual(["tool:inner-1", "tool:other"]);

    // Public wrapper update routes to the sole active replacement child (tool:inner-1).
    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      progressText: "Fetching page content...",
      phase: "update",
      status: "running",
    });
    expect(
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id)),
    ).toEqual(["tool:inner-1", "tool:other"]);
    expect(rendered.at(-1)).toContain("Fetching page content...");
    expect(rendered.at(-1)).not.toContain("dispatch_action");

    // Concurrent second child makes wrapper update ambiguous until one child completes.
    await progress.pushItemEvent({
      itemId: "tool:inner-2",
      toolCallId: "inner-2",
      replacesItemId: "tool:outer-1",
      kind: "tool",
      name: "web_search",
      title: "Web Search",
      meta: "openclaw",
      phase: "start",
      status: "running",
    });
    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      progressText: "Ambiguous progress update",
      phase: "update",
      status: "running",
    });
    expect(rendered.at(-1)).not.toContain("Ambiguous progress update");

    await progress.pushItemEvent({
      itemId: "tool:inner-2",
      toolCallId: "inner-2",
      kind: "tool",
      name: "web_search",
      title: "Web Search",
      phase: "end",
      status: "completed",
    });
    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      progressText: "Resumed sole child update",
      phase: "update",
      status: "running",
    });
    expect(rendered.at(-1)).toContain("Resumed sole child update");
  } finally {
    progress.cancel();
  }
});

it("keeps running wrapper rows intact by default when replaceRunningParentItems is omitted", async () => {
  const rendered: string[] = [];
  const progress = createChannelProgressDraftCompositor({
    preparedItems: true,
    active: true,
    mode: "progress",
    seed: "default-off-replaces-item-id",
    toolIcons: true,
    entry: { streaming: { mode: "progress", progress: { toolProgress: true, maxLines: 8 } } },
    shouldStartNow: () => true,
    update: (text) => {
      rendered.push(text);
      return true;
    },
  });
  try {
    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      phase: "start",
      status: "running",
    });
    await progress.pushItemEvent({
      itemId: "tool:inner-1",
      toolCallId: "inner-1",
      replacesItemId: "tool:outer-1",
      kind: "tool",
      name: "web_fetch",
      title: "Web Fetch",
      meta: "https://example.com",
      phase: "start",
      status: "running",
    });
    expect(
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id)),
    ).toEqual(["tool:outer-1", "tool:inner-1"]);

    await progress.pushItemEvent({
      itemId: "tool:outer-1",
      toolCallId: "outer-1",
      kind: "tool",
      name: "dispatch_action",
      title: "dispatch_action",
      progressText: "Wrapper status",
      phase: "update",
      status: "running",
    });
    expect(rendered.at(-1)).toContain("Wrapper status");
    expect(
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id)),
    ).toEqual(["tool:outer-1", "tool:inner-1"]);
  } finally {
    progress.cancel();
  }
});
