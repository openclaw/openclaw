import { describe, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";

describe("Claude CLI cron creator authority", () => {
  it("projects native tools into canonical OpenClaw capabilities", () => {
    const project = buildAnthropicCliBackend().projectNativeToolAuthority;

    expect(project?.(["Read", "Write", "Edit", "Bash", "WebFetch", "WebSearch"])).toEqual([
      "read",
      "write",
      "edit",
      "exec",
      "web_fetch",
      "web_search",
    ]);
    expect(project?.(["Read", "Grep"])).toEqual(["read"]);
    expect(project?.(["Write"])).toEqual(["write"]);
    expect(project?.(["Edit"])).toEqual(["edit"]);
    expect(project?.(["Bash", "Bash(git:*)"])).toEqual(["exec"]);
    expect(project?.(["WebSearch", "WebFetch"])).toEqual(["web_fetch", "web_search"]);
    expect(project?.(["AskUserQuestion"])).toEqual(["ask_user"]);
    expect(project?.(["Task", "TodoWrite"])).toEqual([]);
    expect(project?.([])).toEqual([]);
  });

  it.each(["Glob", "NotebookEdit", "Bash(git:*)", "MultiEdit"])(
    "does not project a general capability from non-equivalent native entry %s",
    (nativeTool) => {
      expect(buildAnthropicCliBackend().projectNativeToolAuthority?.([nativeTool])).toEqual([]);
    },
  );
});
