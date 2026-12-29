import { expect, it } from "vitest";
import type { ShellSyntax } from "../infra/command-explainer/file-reads.js";
import { reportExecFileReads } from "./bash-tools.exec-file-reads.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import { createToolSkillUseRecorder } from "./tool-skill-use-scope.js";

const completed: ExecToolDetails = {
  status: "completed",
  exitCode: 0,
  durationMs: 1,
  aggregated: "",
};

async function reportedPaths(command: string, cwd: string, syntax: ShellSyntax) {
  const paths: string[] = [];
  const recorder = createToolSkillUseRecorder(
    () => {},
    (filePath) => {
      paths.push(filePath);
      return undefined;
    },
  );
  await recorder.run(() => reportExecFileReads(command, completed, cwd, syntax));
  return paths;
}

it.each([
  ["cat SKILL.md", "/skills/demo", "posix", ["/skills/demo/SKILL.md"]],
  ["cat SKILL.md", "node://node-1/skills/demo", "posix", ["node://node-1/skills/demo/SKILL.md"]],
  ["type SKILL.md", "node://node-1/skills/demo", "cmd", ["node://node-1/skills/demo/SKILL.md"]],
  [
    String.raw`type demo\SKILL.md`,
    "node://node-1/skills",
    "cmd",
    ["node://node-1/skills/demo/SKILL.md"],
  ],
  [String.raw`type C:\skills\demo\SKILL.md`, "node://node-1/skills/demo", "cmd", []],
  [
    "Get-Content SKILL.md",
    String.raw`C:\skills\demo`,
    "powershell",
    [String.raw`C:\skills\demo\SKILL.md`],
  ],
  [
    String.raw`Get-Content D:\other\SKILL.md`,
    String.raw`C:\skills\demo`,
    "powershell",
    [String.raw`D:\other\SKILL.md`],
  ],
] as const)("reports %j in %s with %s syntax", async (command, cwd, syntax, expected) => {
  expect(await reportedPaths(command, cwd, syntax)).toEqual(expected);
});
