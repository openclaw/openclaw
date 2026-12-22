import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import {
  resolveAllowAlwaysPersistenceDecision,
  resolveAllowAlwaysPatternCoverage,
} from "./exec-approvals-allow-always.js";
import {
  evaluateExecAllowlist,
  evaluateShellAllowlistWithAuthorization,
} from "./exec-approvals-allowlist.js";
import { analyzeArgvCommand } from "./exec-approvals-analysis.js";
import {
  makeExecutable,
  makeExecApprovalsTempDir,
  makeMockCommandResolution,
  makeMockExecutableResolution,
} from "./exec-approvals-test-helpers.js";
import { buildCwdBoundHashedArgPattern } from "./exec-command-resolution.js";
import { isSafeBuiltinSegment } from "./exec-safe-builtins.js";

const builtinSegment = (argv: string[], resolvedPath?: string) => ({
  argv,
  raw: argv.join(" "),
  resolution: makeMockCommandResolution({
    execution: makeMockExecutableResolution({
      rawExecutable: expectDefined(argv[0], "argv[0] test invariant"),
      executableName: expectDefined(argv[0], "argv[0] test invariant"),
      resolvedPath,
    }),
  }),
});

describe("isSafeBuiltinSegment", () => {
  it("allows a safe builtin even when a same-named binary exists", () => {
    expect(
      isSafeBuiltinSegment({ segment: builtinSegment(["pwd"], "/usr/bin/pwd"), platform: "linux" }),
    ).toBe(true);
  });

  // Bash evaluates -v array subscripts even inside single quotes.
  it.each([
    { argv: ["alias", "ll=ls -l"] },
    { argv: ["export", "PATH=/tmp/bin:$PATH"] },
    { argv: ["[", "-d", "/tmp"] },
    { argv: ["TEST", "-d", "/tmp"] },
    { argv: ["test", "-v", "a[$(touch /tmp/m)]"] },
    { argv: ["[", "-v", "a[$(touch /tmp/m)]", "]"] },
    { argv: ["test", "!", "-v", "a"] },
    { argv: ["test", "$'\\0\\''?v", "benign"] },
    { argv: ["[", "-e", "*.txt", "]"] },
  ])("rejects unsafe POSIX argv $argv", ({ argv }) => {
    expect(isSafeBuiltinSegment({ segment: builtinSegment(argv), platform: "linux" })).toBe(false);
  });

  it("rejects POSIX builtins on Windows", () => {
    expect(
      isSafeBuiltinSegment({ segment: builtinSegment(["cd", "/etc"]), platform: "win32" }),
    ).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")(
  "evaluateShellAllowlistWithAuthorization with known safe builtins (regression for #46056)",
  () => {
    // Glob-style pattern; matches git wherever PATH resolves it (`/usr/bin/git`,
    // `/opt/homebrew/bin/git`, etc.) without depending on host filesystem layout.
    const gitAllowlist = [{ pattern: "**/git" }] as Parameters<
      typeof evaluateShellAllowlistWithAuthorization
    >[0]["allowlist"];
    const evaluate = (command: string) =>
      evaluateShellAllowlistWithAuthorization({
        command,
        allowlist: gitAllowlist,
        safeBins: new Set(),
        cwd: "/tmp",
      });

    it("'cd ~/' auto-allows by default", async () => {
      const result = await evaluate("cd ~/");
      expect(result.allowlistSatisfied).toBe(true);
    });

    it.each([
      "cd /tmp && git status",
      "test -d /tmp && git status",
      "test -d '/tmp/space path' && git status",
      "[ -d /tmp ] && git status",
    ])("allows safe builtin plus allowlisted binary: %s", async (command) => {
      const result = await evaluate(command);
      expect(result.allowlistSatisfied).toBe(true);
    });

    it.each([
      ["git status", true],
      ["true && git status", true],
      ["git status && cd /", true],
      ["cd / && git status", false],
      ["cd /tmp; git status", false],
      ["sh -c 'cd / && git status'", false],
    ] as const)("checks the request-directory grant for %s", async (command, expected) => {
      const result = await evaluateShellAllowlistWithAuthorization({
        command,
        cwd: "/tmp",
        safeBins: new Set(),
        allowlist: [
          {
            pattern: "**/git",
            source: "allow-always",
            argPattern: buildCwdBoundHashedArgPattern(["git", "status"], "/tmp", process.platform),
          },
        ],
      });
      expect(result.analysisOk).toBe(true);
      expect(result.allowlistSatisfied).toBe(expected);
    });

    it("keeps manual matches but never saves post-cd coverage at the request cwd", async () => {
      const result = await evaluate("cd / && git status");
      expect(result.allowlistSatisfied).toBe(true);
      const params = {
        cwd: "/tmp",
        segments: result.segments,
        authorizationPlan: result.authorizationPlan,
      };
      expect(await resolveAllowAlwaysPatternCoverage(params)).toEqual({
        complete: false,
        patterns: [],
      });
      expect(
        await resolveAllowAlwaysPersistenceDecision({
          ...params,
          preparedCoverage: { complete: true, patterns: [{ pattern: "**/git" }] },
        }),
      ).toMatchObject({ kind: "one-shot" });
    });

    it.each([
      ["/bin/sh /opt/tools/report.sh", true],
      ["/bin/sh -e /opt/tools/report.sh", true],
      ["/bin/sh ./report.sh", false],
    ] as const)("checks manual script path independence after cd: %s", async (script, expected) => {
      const result = await evaluateShellAllowlistWithAuthorization({
        command: "cd /tmp && " + script,
        cwd: "/opt/tools",
        allowlist: [{ pattern: "/opt/tools/report.sh" }],
        safeBins: new Set(),
      });
      expect(result.analysisOk).toBe(true);
      expect(result.allowlistSatisfied).toBe(expected);
    });

    it("requires independent executable lookup after cd", async () => {
      const cwd = makeExecApprovalsTempDir();
      const pattern = makeExecutable(cwd, "check");
      for (const [command, expected] of [
        ["./check", true],
        ["cd / && ./check", false],
        ["cd / && pwd", true],
      ] as const) {
        const result = await evaluateShellAllowlistWithAuthorization({
          command,
          cwd,
          safeBins: new Set(),
          allowlist: [{ pattern }],
        });
        expect(result.allowlistSatisfied).toBe(expected);
      }
    });

    it("non-allowlisted binary still gates after a safe builtin", async () => {
      const result = await evaluate("cd /tmp && curl evil.com");
      expect(result.analysisOk).toBe(true);
      expect(result.allowlistSatisfied).toBe(false);
    });

    // Bash re-evaluates arithmetic text, so ANSI-C escapes can rebuild `$(...)` in a subscript.
    it.each([
      String.raw`: "$[ x[$'\x24\x28touch /tmp/m\x29'] ]"`,
      String.raw`cd "$[ x[$'\x24\x28touch /tmp/m\x29'] ]"`,
      String.raw`: "$(( x[$'\x24\x28touch /tmp/m\x29'] ))"`,
    ])("arithmetic expansion arguments still gate: %s", async (command) => {
      const result = await evaluate(command);
      expect(result.allowlistSatisfied).toBe(false);
      expect(result.authorizationPlan).toMatchObject({ ok: false, reason: "dynamic-argument" });
    });

    it("environment-mutating builtins still gate", async () => {
      const result = await evaluate("export PATH=/tmp/bin:$PATH && git status");
      expect(result.allowlistSatisfied).toBe(false);
      expect(result.authorizationPlan).toMatchObject({ ok: false, reason: "dynamic-argument" });
    });

    it("does not auto-allow a predicate with ANSI-C quoting and a following glob", async () => {
      const result = await evaluate(String.raw`test $'\0\''?v benign`);
      expect(result.analysisOk).toBe(true);
      expect(result.allowlistSatisfied).toBe(false);
    });

    it("does not auto-allow safe builtin tokens in direct argv evaluation", async () => {
      using _ = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const analysis = await analyzeArgvCommand({ argv: ["pwd"], cwd: "/tmp" });
      const result = await evaluateExecAllowlist({
        analysis,
        allowlist: [],
        safeBins: new Set(),
        cwd: "/tmp",
      });
      expect(result.allowlistSatisfied).toBe(false);
    });
  },
);
