import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt } from "./system-prompt.js";

const controls = ["continue_work", "continue_delegate", "request_compaction"];
const base = { workspaceDir: "/tmp/openclaw", continuationEnabled: true };

describe("continuation choices in the rendered prompt", () => {
  it.each(["full", "minimal"] as const)(
    "teaches the available choices before text fallbacks in %s mode",
    (promptMode) => {
      const prompt = buildAgentSystemPrompt({ ...base, promptMode, toolNames: controls });
      const heading =
        promptMode === "minimal" ? "## Chain Delegation" : "## Continuation & Delegation";
      const guide = prompt.split(heading)[1]?.split("\n## ")[0] ?? "";
      expect(guide).toContain("Ask for another turn with `continue_work`");
      expect(guide).toContain(
        "It's fine to stop exploring. If the user is still waiting for a result",
      );
      expect(guide).toContain("Chain-length and token-cost limits can prevent a follow-up turn");
      expect(guide).toContain(
        "joins or starts a recipient turn for announcement, using that turn's delivery settings",
      );
      expect(guide).toContain("`silent-wake` to ask for a turn when it returns");
      expect(guide).toContain("`focus` for details you want it to keep");
      expect(guide).toContain("a `post-compaction` task");
      expect(guide.indexOf("Ask for another turn")).toBeLessThan(guide.indexOf("CONTINUE_WORK:30"));
      expect(guide).not.toMatch(/sessions_spawn|sessions_yield/);
    },
  );

  it("keeps waiting separate from delivery without promising to cancel sibling calls", () => {
    const prompt = buildAgentSystemPrompt({
      ...base,
      toolNames: ["continue_delegate", "sessions_yield"],
    });
    expect(prompt).toContain(
      "`sessions_yield` can end this turn. Use it separately from a message or other delivery.",
    );
    expect(prompt).not.toContain("aborts queued calls");
  });

  it.each(
    [
      [],
      ...controls.map((name) => [name]),
      ...controls.map((omitted) => controls.filter((name) => name !== omitted)),
      controls,
    ].map((toolNames) => ({ toolNames })),
  )("limits typed choices to the callable set: $toolNames", ({ toolNames }) => {
    const prompt = buildAgentSystemPrompt({ ...base, toolNames });
    const guide = prompt.split("## Continuation & Delegation")[1] ?? "";
    for (const control of controls) {
      expect(guide.includes(`\`${control}\``)).toBe(toolNames.includes(control));
    }
    expect(guide.includes("a `post-compaction` task")).toBe(
      toolNames.includes("continue_delegate") && toolNames.includes("request_compaction"),
    );
    expect(prompt.includes("CONTINUE_WORK:30")).toBe(toolNames.includes("continue_work"));
    expect(prompt.includes("[[CONTINUE_DELEGATE:")).toBe(toolNames.includes("continue_delegate"));
    expect(prompt.includes("cannot attach one")).toBe(toolNames.includes("continue_delegate"));
  });

  it.each([false, undefined])(
    "omits choices and text directives when continuationEnabled is %s",
    (continuationEnabled) => {
      const prompt = buildAgentSystemPrompt({ ...base, continuationEnabled, toolNames: controls });
      expect(prompt).not.toContain("## Continuation & Delegation");
      expect(prompt).not.toContain("[[CONTINUE_DELEGATE:");
    },
  );

  it("explains a callable deferred tool without putting it in the direct list", () => {
    const prompt = buildAgentSystemPrompt({
      ...base,
      toolNames: ["continue_work"],
      capabilityToolNames: ["continue_work", "request_compaction"],
    });
    expect(prompt).toContain(
      "- continue_work: Ask for a later turn here, even if this reply is quiet. Asking doesn't end this turn.",
    );
    expect(prompt).not.toContain("- request_compaction:");
    expect(prompt).toContain("`request_compaction` asks for a summary");
  });

  it("does not recommend a fixed-list tool or its text directive when it is not callable", () => {
    const prompt = buildAgentSystemPrompt({
      ...base,
      toolNames: controls,
      capabilityToolNames: ["continue_work"],
    });
    expect(prompt).toContain("- continue_delegate:");
    expect(prompt).toContain("CONTINUE_WORK:30");
    expect(prompt).not.toContain("[[CONTINUE_DELEGATE:");
    expect(prompt).not.toContain("`continue_delegate` lets you choose how it returns");
    expect(prompt).not.toContain("`request_compaction` asks for a summary");
  });
});

describe("continuation tooling rows", () => {
  const work =
    "- continue_work: Ask for a later turn here, even if this reply is quiet. Asking doesn't end this turn.";
  const delegate =
    "- continue_delegate: Hand off a task; choose an announcement, a quiet return, or a quiet return with a turn request.";
  const compact = "- request_compaction: Summarize older context after this turn.";
  const yieldRow = "- sessions_yield: End turn; await subagent events";

  it.each(["full", "minimal"] as const)("orders only the visible rows in %s mode", (promptMode) => {
    const tooling = (toolNames: string[]) =>
      buildAgentSystemPrompt({ ...base, promptMode, toolNames })
        .split("## Tooling\nTools allowed by policy. Call each by its exact name.\n")[1]
        ?.split("\nA Tools section in AGENTS.md guides usage")[0]
        ?.split("\n");
    expect(
      tooling([
        "zeta_x",
        "request_compaction",
        "continue_delegate",
        "subagents",
        "continue_work",
        "sessions_yield",
        "alpha_x",
      ]),
    ).toEqual([
      yieldRow,
      work,
      delegate,
      compact,
      "- subagents: Subagent status/cancel",
      "- alpha_x",
      "- zeta_x",
    ]);
    expect(tooling(["continue_work", "sessions_yield"])).toEqual([yieldRow, work]);
    expect(tooling(["continue_delegate"])).toEqual([delegate]);
    expect(tooling(["request_compaction"])).toEqual([compact]);
  });
});

describe("continuation prompt cache stability", () => {
  it.each([true, false])(
    "preserves complete prompt bytes across interleaved availability and feature flips (with tools: %s)",
    (withTools) => {
      const toolNames = withTools ? controls : [];
      const render = (enabled: boolean, names: string[]) =>
        buildAgentSystemPrompt({ ...base, continuationEnabled: enabled, toolNames: names });
      const initial = render(true, toolNames);
      expect(render(true, toolNames)).toBe(initial);
      const disabled = render(false, toolNames);
      expect(disabled).not.toBe(initial);
      expect(render(true, withTools ? [] : controls)).not.toBe(initial);
      expect(render(true, toolNames)).toBe(initial);
      expect(render(false, toolNames)).toBe(disabled);
    },
  );
});
