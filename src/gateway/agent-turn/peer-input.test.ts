import { describe, expect, it } from "vitest";
import type { TrustedSubagentResume } from "../in-process-subagent-resume.js";
import { isPeerSessionInput } from "./peer-input.js";

const resume = {
  childSessionKey: "agent:main:subagent:child",
  childSessionId: "child-session",
  previousRunId: "run-1",
  taskRunId: "task-1",
  generation: 1,
  createdAt: 1,
} as unknown as TrustedSubagentResume;

describe("isPeerSessionInput", () => {
  it("treats sessions_send input as peer input", () => {
    expect(isPeerSessionInput({ sourceTool: "sessions_send", subagentResume: undefined })).toBe(
      true,
    );
  });

  it("keeps a paused child's resume through sessions_send an exact-session continuation", () => {
    expect(isPeerSessionInput({ sourceTool: "sessions_send", subagentResume: resume })).toBe(false);
  });
});
