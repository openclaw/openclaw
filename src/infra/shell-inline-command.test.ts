// Covers shell inline command flag parsing.
import { describe, expect, it } from "vitest";
import {
  advancePosixInlineOptionScan,
  hasFishAttachedCommandOption,
  hasFishInitCommandOption,
  hasFishMultipleCommandOptions,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
  resolvePowerShellInlineCommandMatch,
} from "./shell-inline-command.js";

describe("resolveInlineCommandMatch", () => {
  it.each([
    [["bash", "-lc", "echo hi"], {}, "echo hi", 2],
    [["sh", "-cecho hi"], { allowCombinedC: true }, "echo hi", 1],
    [["bash", "-cx", "echo hi"], { allowCombinedC: true }, "echo hi", 2],
    [["bash", "-cs", "echo hi"], { allowCombinedC: true }, "echo hi", 2],
    [["yash", "--cmdline", "echo hi"], {}, "echo hi", 2],
    [["yash", "-xc", "echo hi"], { allowCombinedC: true }, "echo hi", 2],
    [["zsh", "-Oc", "echo hi", "arg0"], { allowCombinedC: true }, "echo hi", 2],
    [["zsh", "-O", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 3],
    [["bash", "-Oc", "extglob", "echo hi"], { allowCombinedC: true }, "echo hi", 3],
    [["bash", "-norc", "-ec", "echo hi"], { allowCombinedC: true }, "echo hi", 3],
    [["bash", "-init-file", "rc", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 4],
    [["bash", "-rcfile", "rc", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 4],
    [["bash", "-e", "-rcfile", "echo hi", "-c", "true"], { allowCombinedC: true }, "echo hi", 3],
    [["bash", "-norc", "script.sh", "true"], { allowCombinedC: true }, null, null],
    [["sh", "-norc", "script.sh", "true"], { allowCombinedC: true }, null, null],
    [["bash", "-verbose", "script.sh", "-c", "true"], { allowCombinedC: true }, null, null],
    [["bash", "-init-file", "-c", "true"], { allowCombinedC: true }, null, null],
    [["bash", "-rcfile", "-c", "true"], { allowCombinedC: true }, null, null],
    [["zsh", "-", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["zsh", "+", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["zsh", "+-", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["zsh", "-b", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["zsh", "+b", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["zsh", "-xb", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["bash", " -c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["bash", "", "-c", "/outside/file"], { allowCombinedC: true }, null, null],
    [["zsh", "-obadpattern", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 3],
    [["mksh", "+oerrexit", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 3],
    [["zsh", "-o", "badpattern", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 4],
    [["zsh", "-oxtrace", "true"], { allowCombinedC: true }, null, null],
    [["mksh", "-oxtrace", "true"], { allowCombinedC: true }, null, null],
    [["ksh", "-oxtrace", "true"], { allowCombinedC: true }, null, null],
    [["yash", "-oxtrace", "true"], { allowCombinedC: true }, null, null],
    [["zsh", "-xoxtrace", "-c", "echo hi"], { allowCombinedC: true }, "echo hi", 3],
    [["zsh", "-cobadpattern", "echo hi"], { allowCombinedC: true }, "echo hi", 2],
    [["sh", "-cecho hi"], { allowCombinedC: false }, null, null],
    [["bash", "-lc", "   "], {}, null, 2],
    [["bash", "-lc"], {}, null, null],
  ] satisfies Array<[string[], { allowCombinedC?: boolean }, string | null, number | null]>)(
    "parses %j with %j",
    (argv, opts, command, valueTokenIndex) => {
      expect(resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, opts)).toEqual({
        command,
        valueTokenIndex,
      });
    },
  );

  it.each([
    ["zsh", "-obadpattern", 1],
    ["zsh", "+obadpattern", 1],
    ["zsh", "-xobadpattern", 1],
    ["zsh", "-o", 2],
    ["zsh", "-xo", 2],
    ["zsh", "-O", 1],
    ["zsh", "-Oo", 2],
    ["mksh", "+oerrexit", 1],
    ["mksh", "-eoerrexit", 1],
    ["mksh", "+o", 2],
    ["ksh", "-onoglob", 1],
    ["yash", "+onoglob", 1],
    ["bash", "-o", 2],
    ["bash", "-eo", 2],
    ["bash", "-O", 2],
    ["bash", "-Oextglob", 3],
    ["sh", "-o", 2],
  ] as const)("advances %s %s by %i argv tokens", (shell, token, expected) => {
    expect(advancePosixInlineOptionScan(token, shell)).toBe(expected);
  });

  it("stops parsing after --", () => {
    expect(
      resolveInlineCommandMatch(["bash", "--", "-lc", "echo hi"], POSIX_INLINE_COMMAND_FLAGS),
    ).toEqual({ command: null, valueTokenIndex: null });
  });
});

const encoded = "VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIABoAGkA";

describe("resolvePowerShellInlineCommandMatch", () => {
  it.each([
    [["pwsh", "script.ps1", "-en", encoded], null, null],
    [["pwsh", "-WorkingDirectory", "/tmp/project", "-en", encoded], encoded, 4],
    [["pwsh", "-win", "hidden", "/ec", encoded], encoded, 4],
    [["pwsh", "-WorkingDir", "/tmp/project", "/ec", encoded], encoded, 4],
    [["pwsh", "-if", "XML", "-EncodedCommand", encoded], encoded, 4],
    [["pwsh", "/if", "XML", "/ec", encoded], encoded, 4],
    [["pwsh", "-config", "SomeConfig", "-ec", encoded], encoded, 4],
    [["pwsh", "-cus", "pipe-name", "-ec", encoded], encoded, 4],
    [["pwsh", "-cwa", "Write-Output", "hi"], "Write-Output hi", 2],
    [["pwsh", "/ec", encoded], encoded, 2],
    [["pwsh", "/NoProfile", "/ec", encoded], encoded, 3],
    [["/usr/bin/pwsh", "/tmp/script.ps1", "/ec", encoded], null, null],
    [["pwsh", "-en", encoded], encoded, 2],
    [["pwsh", "-ea", "stop", "-Command", "Get-Date"], "Get-Date", 4],
    [["pwsh", "/ea", "stop", "-Command", "Get-Date"], "Get-Date", 4],
    [["pwsh", "/ep", "Bypass", "/c", "Get-Date"], "Get-Date", 4],
    [["pwsh", "-to", "token-value", "-Command", "Get-Date"], "Get-Date", 4],
    [["pwsh", "-utc", "1234", "-Command", "Get-Date"], "Get-Date", 4],
    [["pwsh", "-encodeda", "YQByAGcA", "-Command", "Get-Date"], "Get-Date", 4],
    [["pwsh", "-File", "script.ps1", "-ExtraArg"], "script.ps1", 2],
    [["pwsh", "-WorkingDir", "/ec", encoded], null, null],
  ] satisfies Array<[string[], string | null, number | null]>)(
    "parses %j",
    (argv, command, valueTokenIndex) => {
      expect(resolvePowerShellInlineCommandMatch(argv)).toEqual({ command, valueTokenIndex });
    },
  );
});

describe("fish option scanning", () => {
  it.each([
    [["fish", "-c", "echo safe", "-C", "id"], true, false, false],
    [["fish", "--command", "echo safe", "--init-command", "id"], true, false, false],
    [["fish", "--command", "echo safe", "-C", "id"], true, false, false],
    [["fish", "-NC", "id", "-c", "echo safe"], true, false, false],
    [["fish", "-NCid", "-c", "echo safe"], true, false, false],
    [["fish", "-o", "/tmp/log", "-C", "id", "-c", "echo safe"], true, false, false],
    [["fish", "-d", "", "-C", "id", "-c", "echo safe"], true, false, false],
    [["fish", "-Ncecho safe"], false, true, false],
    [["fish", "-o", "/tmp/log", "-cecho safe"], false, true, false],
    [["fish", "-c", "echo safe", "-c", "id"], false, false, true],
    [["fish", "--command=echo safe", "--command=id"], false, false, true],
    [["fish", "-c ", "-C", "echo init"], true, true, false],
    [["fish", "-c "], false, true, false],
    [["fish", "-d ", "-C", "echo init"], true, false, false],
    [["fish", "--command ", "-C", "echo init"], true, false, false],
    [["fish", " -c", "echo safe"], false, false, false],
    [["fish", "-N", "-c", "echo safe"], false, false, false],
    [["fish", "-o/tmp/C", "-c", "echo safe"], false, false, false],
    [["fish", "--", "-C", "id"], false, false, false],
    [["fish", "script.fish", "-C", "id"], false, false, false],
  ] satisfies Array<[string[], boolean, boolean, boolean]>)(
    "classifies %j",
    (argv, init, attached, multiple) => {
      expect(hasFishInitCommandOption(argv)).toBe(init);
      expect(hasFishAttachedCommandOption(argv)).toBe(attached);
      expect(hasFishMultipleCommandOptions(argv)).toBe(multiple);
    },
  );
});
