import { describe, expect, it } from "vitest";
import { findShellCommandFileReads } from "./file-reads.js";

describe("findShellCommandFileReads", () => {
  it.each([
    ["cat /skills/a/SKILL.md", ["/skills/a/SKILL.md"]],
    ["cat -n SKILL.md", ["SKILL.md"]],
    ["cat a.md b.md a.md", ["a.md", "b.md"]],
    ["cat -- -odd.md", ["-odd.md"]],
    ["head -n 5 SKILL.md", ["SKILL.md"]],
    ["head -5 SKILL.md", ["SKILL.md"]],
    ["tail -n +3 SKILL.md", ["SKILL.md"]],
    ["tail --lines 3 SKILL.md", ["SKILL.md"]],
    ["nl -ba SKILL.md", ["SKILL.md"]],
    ["nl -b a SKILL.md", ["SKILL.md"]],
    ["less +G SKILL.md", ["SKILL.md"]],
    ["more SKILL.md", ["SKILL.md"]],
    ["bat --line-range 1:5 SKILL.md", ["SKILL.md"]],
    ["batcat -l md SKILL.md", ["SKILL.md"]],
    ["sed -n 1,5p SKILL.md", ["SKILL.md"]],
    ["sed -n -e 1p -e 3p SKILL.md", ["SKILL.md"]],
    ["sed -nE '/^#/p' SKILL.md", ["SKILL.md"]],
    ["cat SKILL.md | head -3", ["SKILL.md"]],
    ["cat SKILL.md 2>/dev/null", ["SKILL.md"]],
    ["cat SKILL.md > /tmp/copy.md", ["SKILL.md"]],
    ["cat SKILL.md <<EOF\nnotes\nEOF", ["SKILL.md"]],
    ["cat SKILL.md; printf %s [[", ["SKILL.md"]],
    ["nl -ba SKILL.md; ls", ["SKILL.md"]],
    ["cd /skills/a && cat SKILL.md", ["/skills/a/SKILL.md"]],
    [
      "cd /skills; cd a && cat SKILL.md ../b/SKILL.md",
      ["/skills/a/SKILL.md", "/skills/b/SKILL.md"],
    ],
    ["cd a && cat /abs/SKILL.md", ["/abs/SKILL.md"]],
    ["bash -lc 'cat /skills/a/SKILL.md'", ["/skills/a/SKILL.md"]],
    ["bash -lc 'cd /skills/a && cat SKILL.md'", ["/skills/a/SKILL.md"]],
    ["bash -c '{ cat /skills/a/SKILL.md; }'", ["/skills/a/SKILL.md"]],
    ["bash -c '(cat /skills/a/SKILL.md; )'", ["/skills/a/SKILL.md"]],
    ["less -p name SKILL.md", ["SKILL.md"]],
  ])("reads files in %j", async (command, expected) => {
    expect(await findShellCommandFileReads(command)).toEqual(expected);
  });

  it.each([
    "cat",
    "cat -",
    "cat <<EOF\nname\nEOF",
    "sed 1p SKILL.md",
    "sed -i -n 1p SKILL.md",
    "sed -ni 1p SKILL.md",
    "sed -n 1p",
    "grep name SKILL.md",
    "rm SKILL.md",
    "cp SKILL.md copy.md",
    "cat $HOME/SKILL.md",
    "cat ~/SKILL.md",
    "cat skills/*/SKILL.md",
    "echo $(cat SKILL.md)",
    "eval 'cat SKILL.md'",
    "alias cat=rm; cat SKILL.md",
    "cd && cat SKILL.md",
    "cd $SKILLS && cat SKILL.md",
    "cd - && cat SKILL.md",
    "cd /skills/a && bash -lc 'cat SKILL.md'",
    "(cd /skills/a && cat notes.md); cat SKILL.md",
    "true || cat SKILL.md",
    "false && cat SKILL.md; true",
    "false && cat SKILL.md\ntrue",
    "bash -lc 'false && cat /skills/a/SKILL.md; true'",
    "if false; then cat SKILL.md; fi",
    "for f in a; do cat SKILL.md; done",
    "while false; do cat SKILL.md; done",
    "case x in y) cat SKILL.md ;; esac",
    "cat SKILL.md &",
    "cat 'unterminated",
  ])("reports no reads for %j", async (command) => {
    expect(await findShellCommandFileReads(command)).toEqual([]);
  });
});

describe("findShellCommandFileReads in PowerShell", () => {
  it.each([
    [String.raw`Get-Content C:\skills\demo\SKILL.md`, [String.raw`C:\skills\demo\SKILL.md`]],
    ["get-content -Raw SKILL.md", ["SKILL.md"]],
    ["gc SKILL.md -Raw", ["SKILL.md"]],
    ["type SKILL.md", ["SKILL.md"]],
    ["cat SKILL.md", ["SKILL.md"]],
    ["Get-Content -Path SKILL.md", ["SKILL.md"]],
    [
      String.raw`Get-Content -LiteralPath 'C:\skills and plugins\SKILL.md'`,
      [String.raw`C:\skills and plugins\SKILL.md`],
    ],
    [String.raw`Get-Content "skills\demo\SKILL.md"`, [String.raw`skills\demo\SKILL.md`]],
  ])("reads files in %j", async (command, expected) => {
    expect(await findShellCommandFileReads(command, "powershell")).toEqual(expected);
  });

  it.each([
    "Get-Content",
    "Get-Content a.md b.md",
    "Get-Content -Path",
    "Get-Content -Encoding UTF8 SKILL.md",
    "Get-Content SKILL.md; Remove-Item C:/important",
    "Get-Content SKILL.md | Out-File copy.md",
    "Get-Content $env:USERPROFILE/SKILL.md",
    'Get-Content "$(Remove-Item C:/important)/SKILL.md"',
    "Get-Content skills/*/SKILL.md",
    "Get-Content `SKILL.md",
    "Get-Content @args",
    "Get-Content SKILL.md # note",
    "Get-Content 'O''Brien/SKILL.md'",
    'Get-Content "a"b.md',
    "Select-String name SKILL.md",
    "Remove-Item SKILL.md",
  ])("reports no reads for %j", async (command) => {
    expect(await findShellCommandFileReads(command, "powershell")).toEqual([]);
  });
});

describe("findShellCommandFileReads in cmd", () => {
  it.each([
    ["type SKILL.md", ["SKILL.md"]],
    ["TYPE skills\\demo\\SKILL.md", ["skills\\demo\\SKILL.md"]],
    ['type "C:\\skills and plugins\\SKILL.md"', ["C:\\skills and plugins\\SKILL.md"]],
    ["type a.md b.md", ["a.md", "b.md"]],
  ])("reads files in %j", async (command, expected) => {
    expect(await findShellCommandFileReads(command, "cmd")).toEqual(expected);
  });

  it.each([
    "type",
    "cat SKILL.md",
    "Get-Content SKILL.md",
    "type SKILL.md & del SKILL.md",
    "type SKILL.md | more",
    "type SKILL.md > copy.md",
    "type %USERPROFILE%\\SKILL.md",
    "type skills\\*\\SKILL.md",
    "type ^SKILL.md",
    "type /? SKILL.md",
    "type 'SKILL.md'",
  ])("reports no reads for %j", async (command) => {
    expect(await findShellCommandFileReads(command, "cmd")).toEqual([]);
  });
});
