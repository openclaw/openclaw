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

  it.each([[], ...controls.map((name) => [name])].map((toolNames) => ({ toolNames })))(
    "limits typed choices to the callable set: $toolNames",
    ({ toolNames }) => {
      const guide =
        buildAgentSystemPrompt({ ...base, toolNames }).split("## Continuation & Delegation")[1] ??
        "";
      for (const control of controls) {
        expect(guide.includes(`\`${control}\``)).toBe(toolNames.includes(control));
      }
      expect(guide).not.toContain("a `post-compaction` task");
      expect(guide).toContain("CONTINUE_WORK:30");
      expect(guide).toContain("[[CONTINUE_DELEGATE:");
      expect(guide).toContain("cannot attach");
    },
  );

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
});
