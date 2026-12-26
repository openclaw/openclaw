import { expect, it, vi } from "vitest";
import type { SkillUsageMatch } from "./agent-tools.before-tool-call.diagnostics.js";
import { createToolSkillUseRecorder, recordToolFileRead } from "./tool-skill-use-scope.js";

const match: SkillUsageMatch = {
  skillFile: "/skills/daily-brief/SKILL.md",
  skillName: "daily-brief",
  skillSource: "workspace",
  activation: "read",
};

function createScope() {
  const record = vi.fn();
  const scope = createToolSkillUseRecorder(record, (filePath) =>
    filePath === match.skillFile ? match : undefined,
  );
  return { record, scope };
}

it("records a file read that matches a skill inside the tool scope", () => {
  const { record, scope } = createScope();
  expect(scope.run(() => recordToolFileRead("/skills/daily-brief/SKILL.md"))).toBe(true);
  expect(record).toHaveBeenCalledWith(match);
});

it("ignores reads of other files, reads outside a scope and reads after close", () => {
  const { record, scope } = createScope();
  expect(scope.run(() => recordToolFileRead("/skills/daily-brief/notes.md"))).toBe(false);
  expect(recordToolFileRead("/skills/daily-brief/SKILL.md")).toBe(false);
  scope.close();
  expect(scope.run(() => recordToolFileRead("/skills/daily-brief/SKILL.md"))).toBe(false);
  expect(record).not.toHaveBeenCalled();
});

it("ignores file reads when the scope has no read matcher", () => {
  const record = vi.fn();
  const scope = createToolSkillUseRecorder(record);
  expect(scope.run(() => recordToolFileRead("/skills/daily-brief/SKILL.md"))).toBe(false);
  expect(record).not.toHaveBeenCalled();
});
