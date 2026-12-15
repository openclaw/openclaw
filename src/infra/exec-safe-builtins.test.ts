import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { resolveSystemRunExecArgv } from "../node-host/invoke-system-run-allowlist.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import { resolveAllowAlwaysPersistenceDecision } from "./exec-approvals-allow-always.js";
import {
  evaluateExecAllowlist,
  evaluateShellAllowlistWithAuthorization,
} from "./exec-approvals-allowlist.js";
import { analyzeArgvCommand } from "./exec-approvals-analysis.js";
import {
  makeExecApprovalsTempDir,
  makeExecutable,
  makeMockCommandResolution,
  makeMockExecutableResolution,
} from "./exec-approvals-test-helpers.js";
import { buildAuthorizedShellCommandFromPlan } from "./exec-authorization-render.js";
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
      "cd ~/repos && git status",
      "cd /; git status",
      "test -d /tmp && git status",
      "test -d '/tmp/space path' && git status",
      "[ -d /tmp ] && git status",
    ])("allows safe builtin plus allowlisted binary: %s", async (command) => {
      const result = await evaluate(command);
      expect(result.allowlistSatisfied).toBe(true);
    });

    it("keeps shell-only operations available after changing directories", async () => {
      const result = await evaluate("cd . && pwd");
      expect(result.allowlistSatisfied).toBe(true);
      expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "safeBuiltins"]);
    });

    it.each([
      ["cd . && git status", "/tmp", true],
      ["cd '.' && git status", "/tmp", true],
      ['cd "." && git status', "/tmp", true],
      ["cd / && cd . && git status", "/", true],
      ["cd / && git status", "/", true],
      ["'cd' / && git status", "/", true],
      ['"cd" / && git status', "/tmp", false],
      ["cd / && git status", "/tmp", false],
      ["cd ~/usr && git status", "/usr", false],
      ["cd \\. && git status", "/tmp", true],
      ["cd -P usr && git status", "/usr", false, "/"],
      ["cd -P / && git status", "/tmp", false],
      ["cd -L -- / && git status", "/", true],
      ["cd usr && git status", "/usr", false, "/"],
      ["cd /; git status", "/", true, "/"],
      ["cd / | true; git status", "/tmp", true],
      ["true | cd .; git status", "/tmp", true],
      ["true | cd -P . && git status", "/tmp", true],
      ["true | cd /; git status", "/tmp", false],
      ["cd / || # explain fallback\ngit status", "/tmp", true],
      ["cd / && # first\n# second\ngit status", "/", true],
      ["cd ./missing-subdir || git status", "/tmp", true],
      ["cd ./missing-subdir || git status", "/", false],
      ["cd ./project && git status", "/tmp", false],
      ["cd ./project; git status", "/tmp", false],
      ["cd / || ! git status", "/tmp", true],
      ["cd / || ! git status", "/", false],
      ["cd / && ! git status", "/", true],
      ["cd / || git status", "/tmp", true],
      ["cd / && pwd && git status", "/", true],
      ["cd /; git status", "/", false],
      ["cd / && pwd || git status", "/", false],
    ] as const)(
      "checks the reachable directory for %s",
      async (command, directory, expected, cwd = "/tmp") => {
        const result = await evaluateShellAllowlistWithAuthorization({
          enforceDirectoryAtLaunch: true,
          command,
          cwd,
          env: { ...process.env, HOME: "/" },
          safeBins: new Set(),
          allowlist: [
            {
              pattern: "**/git",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(
                ["git", "status"],
                directory,
                process.platform,
              ),
            },
          ],
        });
        expect(result.analysisOk).toBe(true);
        expect(result.allowlistSatisfied).toBe(expected);
      },
    );

    it.each([
      ["true # first | second\nfalse", "newline-sequence"],
      ["true && LABEL=blue; true", "newline-sequence"],
      ["false || LABEL=blue; true", "newline-sequence"],
      ["sh -c 'true && LABEL=blue; false'", "newline-sequence"],
      ["true && ! false", "and"],
      ["false || ! true", "or"],
      ["sh -c 'false || ! true'", "or"],
      ["true && true", "and"],
      ["true | false", "pipe"],
      ["true && false", "and"],
      ["true || false", "or"],
      ["sh -c 'true; false'", "sequence"],
    ] as const)("reads directory planning operators from syntax: %s", async (source, kind) => {
      const explanation = await explainShellCommand(source);
      expect(explanation.operators?.map((op) => op.kind)).toEqual([kind]);
    });

    it("distinguishes indirect status for directory planning", async () => {
      const explanation = await explainShellCommand("! true");
      expect(explanation.topLevelCommands[0]?.indirectStatus).toBe(true);
    });

    it.each([false, true])(
      "does not infer a remote directory from local paths (absolute mode %s)",
      async (remoteAbsolutePaths) => {
        const result = await evaluateShellAllowlistWithAuthorization({
          enforceDirectoryAtLaunch: true,
          command: "cd / && /bin/pwd",
          cwd: "/tmp",
          remoteExecution: true,
          remoteAbsolutePaths,
          safeBins: new Set(),
          allowlist: [
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], "/", process.platform),
            },
          ],
        });
        expect(result.analysisOk).toBe(true);
        expect(result.allowlistSatisfied).toBe(false);
        expect(result.authorizationPlan).toMatchObject({
          groups: [{}, { candidates: [{ effectiveCwd: null }] }],
        });
      },
    );

    it.each([
      ["cd . && /bin/pwd", "patterns"],
      ["cd / && /bin/pwd", "one-shot"],
    ] as const)("checks directory persistence for %s", async (command, kind) => {
      const result = await evaluateShellAllowlistWithAuthorization({
        enforceDirectoryAtLaunch: true,
        command,
        cwd: "/tmp",
        safeBins: new Set(),
        allowlist: [],
      });
      const decision = await resolveAllowAlwaysPersistenceDecision({
        commandText: command,
        cwd: "/tmp",
        segments: result.segments,
        authorizationPlan: result.authorizationPlan,
      });
      expect(decision.kind).toBe(kind);
      if (decision.kind === "patterns") {
        expect(decision.patterns).toContainEqual(
          expect.objectContaining({
            argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], "/tmp", process.platform),
          }),
        );
      }
    });

    it("keeps directory builtins with a relative PATH entry", async () => {
      const result = await evaluateShellAllowlistWithAuthorization({
        command: "cd / && pwd",
        cwd: "/tmp",
        env: { PATH: "/usr/bin:/bin:bin" },
        enforceDirectoryAtLaunch: true,
        safeBins: new Set(),
        allowlist: [],
      });
      expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "safeBuiltins"]);
    });

    it.each([false, true])(
      "guards same-directory relative executable lookup (bound %s)",
      async (bound) => {
        const dir = makeExecApprovalsTempDir();
        const executable = makeExecutable(dir, "check");
        const result = await evaluateShellAllowlistWithAuthorization({
          command: `cd ${dir} && ./check`,
          cwd: dir,
          enforceDirectoryAtLaunch: true,
          safeBins: new Set(),
          allowlist: [
            bound
              ? {
                  pattern: executable,
                  source: "allow-always",
                  argPattern: buildCwdBoundHashedArgPattern(["./check"], dir, process.platform),
                }
              : { pattern: executable },
          ],
        });
        expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
        const rendered = buildAuthorizedShellCommandFromPlan({
          plan: expectDefined(result.authorizationPlan, "expected plan"),
          mode: "enforced",
          segmentSatisfiedBy: result.segmentSatisfiedBy,
        });
        expect(rendered).toMatchObject({
          ok: true,
          command: expect.stringContaining("command pwd -P"),
        });
        expect(rendered).toMatchObject({ ok: true, command: expect.stringContaining(executable) });
      },
    );

    it.each([true, false])(
      "checks directory lookup order for explicit pwd (absolute first %s)",
      async (first) => {
        const dir = makeExecApprovalsTempDir();
        const executable = makeExecutable(dir, "pwd");
        const result = await evaluateShellAllowlistWithAuthorization({
          command: "cd / && pwd",
          cwd: "/tmp",
          safeBins: new Set(),
          enforceDirectoryAtLaunch: true,
          env: { PATH: first ? `${dir}:/usr/bin:/bin:bin` : `bin:${dir}` },
          allowlist: [{ pattern: executable }],
        });
        expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", first ? "allowlist" : null]);
        if (first) {
          const rendered = buildAuthorizedShellCommandFromPlan({
            plan: expectDefined(result.authorizationPlan, "expected plan"),
            mode: "enforced",
            segmentSatisfiedBy: result.segmentSatisfiedBy,
          });
          expect(rendered).toMatchObject({
            ok: true,
            command: expect.stringContaining(executable),
          });
        }
      },
    );

    it("preserves an explicit cd executable and request directory", async () => {
      const dir = makeExecApprovalsTempDir();
      const executable = makeExecutable(dir, "cd");
      const result = await evaluateShellAllowlistWithAuthorization({
        command: "cd / && /bin/pwd",
        cwd: "/tmp",
        env: { PATH: dir },
        safeBins: new Set(),
        enforceDirectoryAtLaunch: true,
        allowlist: [
          { pattern: executable },
          {
            pattern: "**/pwd",
            source: "allow-always",
            argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], "/tmp", process.platform),
          },
        ],
      });
      expect(result.segmentSatisfiedBy).toEqual(["allowlist", "allowlist"]);
      const rendered = buildAuthorizedShellCommandFromPlan({
        plan: expectDefined(result.authorizationPlan, "expected plan"),
        mode: "enforced",
        segmentSatisfiedBy: result.segmentSatisfiedBy,
      });
      expect(rendered).toMatchObject({ ok: true, command: expect.stringContaining(executable) });
    });

    it.each(["prepared", "execution"] as const)(
      "withholds different-directory node grants at %s",
      async (host) => {
        const result = await evaluateShellAllowlistWithAuthorization({
          command: "cd / && /bin/pwd",
          cwd: realpathSync("/tmp"),
          safeBins: new Set(),
          enforceDirectoryAtLaunch: host === "execution",
          remoteExecution: host === "prepared",
          nodeDirectory: host,
          allowlist: [
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], "/", process.platform),
            },
          ],
        });
        expect(result.analysisOk).toBe(true);
        expect(result.allowlistSatisfied).toBe(false);
      },
    );

    it.each(["gateway", "prepared", "execution"] as const)(
      "keeps a quoted absolute same-directory grant on %s",
      async (host) => {
        const cwd = realpathSync("/tmp");
        const command = `cd '${cwd}' && /bin/pwd`;
        const result = await evaluateShellAllowlistWithAuthorization({
          command,
          cwd,
          safeBins: new Set(),
          enforceDirectoryAtLaunch: host !== "prepared",
          remoteExecution: host === "prepared",
          nodeDirectory: host === "gateway" ? undefined : host,
          allowlist: [
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], cwd, process.platform),
            },
          ],
        });
        expect(result.allowlistSatisfied).toBe(true);
        const plan = expectDefined(result.authorizationPlan, "plan");
        expect(plan).toMatchObject({ groups: [{}, { candidates: [{ requiredCwd: cwd }] }] });
        if (host === "execution") {
          const argv = await resolveSystemRunExecArgv({
            argv: ["/bin/sh", "-c", command],
            plannedAllowlistArgv: undefined,
            security: "allowlist",
            isWindows: false,
            policy: { approvedByAsk: false, analysisOk: true, allowlistSatisfied: true },
            shellCommand: command,
            segments: result.segments,
            segmentSatisfiedBy: result.segmentSatisfiedBy,
            authorizationPlan: plan,
          });
          const args = expectDefined(argv, "node argv");
          expect(args[2]).toContain("command pwd -P");
          expect(execFileSync("/bin/sh", args.slice(1), { cwd, encoding: "utf8" }).trim()).toBe(
            cwd,
          );
        }
      },
    );

    it.each(["direct", "wrapper", "wrapped spaces"])(
      "checks directory at launch for %s",
      async (mode) => {
        const cwd = makeExecApprovalsTempDir() + (mode === "wrapper" ? "/project" : "/Team Files");
        mkdirSync(cwd);
        const arg = mode === "direct" ? "/bin/pwd" : "pwd";
        const command =
          mode === "direct" ? `cd '${cwd}' && /bin/pwd` : `sh -c 'cd "${cwd}" && pwd'`;
        const result = await evaluateShellAllowlistWithAuthorization({
          command,
          cwd,
          safeBins: new Set(),
          enforceDirectoryAtLaunch: true,
          allowlist: [
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern([arg], cwd, process.platform),
            },
          ],
        });
        expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
        const rendered = buildAuthorizedShellCommandFromPlan({
          plan: expectDefined(result.authorizationPlan, "expected plan"),
          mode: "enforced",
          segmentSatisfiedBy: result.segmentSatisfiedBy,
        });
        if (!rendered.ok) {
          throw new Error(rendered.reason);
        }
        expect(rendered.command).toContain("command pwd -P");
        expect(
          execFileSync("/bin/sh", ["-c", rendered.command], { cwd, encoding: "utf8" }).trim(),
        ).toBe(cwd);
      },
    );

    it.each(["/bin/true", "true"])(
      "preserves the directory after a pinned command carrier: %s",
      async (target) => {
        const cwd = makeExecApprovalsTempDir();
        const result = await evaluateShellAllowlistWithAuthorization({
          command: `command ${target} && /bin/pwd`,
          cwd,
          env: { PATH: "/bin" },
          safeBins: new Set(),
          enforceDirectoryAtLaunch: true,
          allowlist: [
            { pattern: realpathSync("/bin/true") },
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], cwd, process.platform),
            },
          ],
        });
        expect(result.segmentSatisfiedBy).toEqual(["allowlist", "allowlist"]);
        const rendered = buildAuthorizedShellCommandFromPlan({
          plan: expectDefined(result.authorizationPlan, "expected plan"),
          mode: "enforced",
          segmentSatisfiedBy: result.segmentSatisfiedBy,
        });
        if (!rendered.ok) {
          throw new Error(rendered.reason);
        }
        expect(rendered.command.startsWith(realpathSync("/bin/true") + " && ")).toBe(true);
        expect(
          execFileSync("/bin/sh", ["-c", rendered.command], { cwd, encoding: "utf8" }).trim(),
        ).toBe(cwd);
      },
    );

    it.each(["prepared", "execution"] as const)(
      "checks node directory carrier scope at %s",
      async (host) => {
        const cwd = makeExecApprovalsTempDir();
        for (const operand of ["/bin/true", "true"]) {
          const result = await evaluateShellAllowlistWithAuthorization({
            command: `command ${operand} && /bin/pwd`,
            cwd,
            env: { PATH: "/bin" },
            safeBins: new Set(),
            nodeDirectory: host,
            remoteExecution: host === "prepared",
            enforceDirectoryAtLaunch: host === "execution",
            allowlist: [
              { pattern: realpathSync("/bin/true") },
              {
                pattern: "**/pwd",
                source: "allow-always",
                argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], cwd, process.platform),
              },
            ],
          });
          expect(result.segmentSatisfiedBy).toEqual([
            "allowlist",
            host === "execution" || operand === "/bin/true" ? "allowlist" : null,
          ]);
        }
      },
    );

    it.each(["cd '.'", "cd -P .", "cd -L .", "cd ./", "cd ././", "cd -P .//."])(
      "runs a directory no-op under the original grant: %s",
      async (cd) => {
        const result = await evaluateShellAllowlistWithAuthorization({
          command: `${cd} && /bin/pwd`,
          cwd: "/tmp",
          safeBins: new Set(),
          enforceDirectoryAtLaunch: true,
          allowlist: [
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], "/tmp", process.platform),
            },
          ],
        });
        expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
        const rendered = buildAuthorizedShellCommandFromPlan({
          plan: expectDefined(result.authorizationPlan, "expected plan"),
          mode: "enforced",
          segmentSatisfiedBy: result.segmentSatisfiedBy,
        });
        if (!rendered.ok) {
          throw new Error(rendered.reason);
        }
        expect(
          execFileSync("/bin/sh", ["-c", rendered.command], {
            cwd: "/tmp",
            encoding: "utf8",
          }).trim(),
        ).toBe(realpathSync("/tmp"));
      },
    );

    it("keeps a manual glob on a guarded direct node executable", async () => {
      const cwd = realpathSync(makeExecApprovalsTempDir());
      const executable = makeExecutable(cwd, "check");
      writeFileSync(executable, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
      writeFileSync(cwd + "/one.txt", "");
      writeFileSync(cwd + "/two words.txt", "");
      const command = `cd '${cwd}' && ./check *.txt`;
      const result = await evaluateShellAllowlistWithAuthorization({
        command,
        cwd,
        safeBins: new Set(),
        nodeDirectory: "execution",
        enforceDirectoryAtLaunch: true,
        allowlist: [{ pattern: executable }],
      });
      expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
      const args = expectDefined(
        await resolveSystemRunExecArgv({
          argv: ["/bin/sh", "-c", command],
          plannedAllowlistArgv: undefined,
          security: "allowlist",
          isWindows: false,
          policy: { approvedByAsk: false, analysisOk: true, allowlistSatisfied: true },
          shellCommand: command,
          segments: result.segments,
          segmentSatisfiedBy: result.segmentSatisfiedBy,
          authorizationPlan: result.authorizationPlan,
        }),
        "node argv",
      );
      expect(args[2]).toContain("command pwd -P");
      expect(args[2]).toContain(executable + " *.txt");
      expect(execFileSync("/bin/sh", args.slice(1), { cwd, encoding: "utf8" })).toBe(
        "one.txt\ntwo words.txt\n",
      );
    });

    it.each([
      ["standalone", "command ls -d *.txt"],
      ["standalone", "sh -c 'command -- ls -d *.txt'"],
      ["carrier", "command true && /bin/pwd"],
      ["glob", null],
      ["pinned glob", "command ls -d *.txt && /bin/pwd"],
      ["wrapped glob", "sh -c 'command ls -d *.txt && pwd'"],
      ["pinned glob", "command env ls -d *.txt && /bin/pwd"],
      ["wrapped glob", "sh -c 'command env ls -d *.txt && pwd'"],
      ["pinned glob", "command -- env -- ls -d *.txt && /bin/pwd"],
      ["pinned glob", "command -- ls -d *.txt && /bin/pwd"],
      ["wrapped glob", "sh -c 'command -- ls -d *.txt && pwd'"],
    ] as const)("enforces only required node steps: %s (%s)", async (kind, source) => {
      const cwd = realpathSync(makeExecApprovalsTempDir());
      mkdirSync(cwd + "/sample.txt");
      const command = source ?? `cd '${cwd}' && /bin/pwd && /bin/ls -d *.txt`;
      const result = await evaluateShellAllowlistWithAuthorization({
        command,
        cwd,
        env: { PATH: "/bin" },
        safeBins: new Set(),
        nodeDirectory: "execution",
        enforceDirectoryAtLaunch: true,
        allowlist: [
          { pattern: realpathSync("/bin/true") },
          {
            pattern: realpathSync("/bin/ls"),
            ...(kind === "standalone" ? { argPattern: ".*" } : {}),
          },
          {
            pattern: "**/pwd",
            source: "allow-always",
            argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], cwd, process.platform),
          },
        ],
      });
      expect(result.allowlistSatisfied).toBe(true);
      const args = expectDefined(
        await resolveSystemRunExecArgv({
          argv: ["/bin/sh", "-c", command],
          plannedAllowlistArgv: undefined,
          security: "allowlist",
          isWindows: false,
          policy: { approvedByAsk: false, analysisOk: true, allowlistSatisfied: true },
          shellCommand: command,
          segments: result.segments,
          segmentSatisfiedBy: result.segmentSatisfiedBy,
          authorizationPlan: result.authorizationPlan,
        }),
        "node argv",
      );
      if (kind === "standalone") {
        expect(args[2]).toBe(command);
        expect(execFileSync("/bin/sh", args.slice(1), { cwd, encoding: "utf8" }).trim()).toBe(
          "sample.txt",
        );
        return;
      }
      if (kind === "pinned glob" || kind === "wrapped glob") {
        expect(args[2]).toContain(realpathSync("/bin/ls") + " -d *.txt && ");
        expect(execFileSync("/bin/sh", args.slice(1), { cwd, encoding: "utf8" }).trim()).toBe(
          "sample.txt\n" + cwd,
        );
        return;
      }
      if (kind === "carrier") {
        expect(args[2]).toContain(realpathSync("/bin/true") + " && ");
      } else {
        expect(args[2]).toContain("command pwd -P");
        expect(args[2]).toContain("/bin/ls -d *.txt");
      }
      expect(execFileSync("/bin/sh", args.slice(1), { cwd, encoding: "utf8" }).trim()).toBe(
        kind === "carrier" ? cwd : cwd + "\nsample.txt",
      );
    });

    it("preserves a spaced argument inside an escaped directory guard", async () => {
      const cwd = makeExecApprovalsTempDir();
      const command = String.raw`sh -c "cd ${cwd} && printf \"%s\" \"Team Files\""`;
      const result = await evaluateShellAllowlistWithAuthorization({
        command,
        cwd,
        safeBins: new Set(),
        enforceDirectoryAtLaunch: true,
        allowlist: [
          {
            pattern: "**/printf",
            source: "allow-always",
            argPattern: buildCwdBoundHashedArgPattern(
              ["printf", "%s", "Team Files"],
              cwd,
              process.platform,
            ),
          },
        ],
      });
      expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
      const rendered = buildAuthorizedShellCommandFromPlan({
        plan: expectDefined(result.authorizationPlan, "expected plan"),
        mode: "enforced",
        segmentSatisfiedBy: result.segmentSatisfiedBy,
      });
      if (!rendered.ok) {
        throw new Error(rendered.reason);
      }
      expect(rendered.command).toContain("command pwd -P");
      expect(execFileSync("/bin/sh", ["-c", rendered.command], { cwd, encoding: "utf8" })).toBe(
        "Team Files",
      );
    });

    it.each(["same", "different", "remote"] as const)(
      "checks physical directory aliases: %s",
      async (mode) => {
        const root = makeExecApprovalsTempDir();
        const cwd = root + "/project";
        mkdirSync(cwd);
        const alias = root + "/project alias";
        const destination = mode === "different" ? root : cwd;
        symlinkSync(destination, alias, "dir");
        const result = await evaluateShellAllowlistWithAuthorization({
          command: `cd '${alias}' && /bin/pwd`,
          cwd,
          safeBins: new Set(),
          enforceDirectoryAtLaunch: mode !== "remote",
          remoteExecution: mode === "remote",
          nodeDirectory: mode === "remote" ? "prepared" : undefined,
          allowlist: [
            {
              pattern: "**/pwd",
              source: "allow-always",
              argPattern: buildCwdBoundHashedArgPattern(
                ["/bin/pwd"],
                destination,
                process.platform,
              ),
            },
          ],
        });
        expect(result.analysisOk).toBe(true);
        expect(result.allowlistSatisfied).toBe(mode === "same");
        if (mode !== "same") {
          return;
        }
        const rendered = buildAuthorizedShellCommandFromPlan({
          plan: expectDefined(result.authorizationPlan, "expected plan"),
          mode: "enforced",
          segmentSatisfiedBy: result.segmentSatisfiedBy,
        });
        if (!rendered.ok) {
          throw new Error(rendered.reason);
        }
        expect(rendered.command).toContain("command pwd -P");
        expect(
          execFileSync("/bin/sh", ["-c", rendered.command], { cwd, encoding: "utf8" }).trim(),
        ).toBe(cwd);
      },
    );

    it.each([
      ["cd /", "/tmp"],
      ["cd -P /", "/"],
      ["cd -L '/'", "/"],
      ["cd -- /", "/"],
    ])("runs %s in the directory used for the grant", async (cd, cwd) => {
      const result = await evaluateShellAllowlistWithAuthorization({
        enforceDirectoryAtLaunch: true,
        command: cd + " && /bin/pwd",
        cwd,
        safeBins: new Set(),
        allowlist: [
          {
            pattern: "**/pwd",
            source: "allow-always",
            argPattern: buildCwdBoundHashedArgPattern(["/bin/pwd"], "/", process.platform),
          },
        ],
      });
      expect(result.allowlistSatisfied).toBe(true);
      expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
      const rendered = buildAuthorizedShellCommandFromPlan({
        plan: expectDefined(result.authorizationPlan, "expected shell plan"),
        mode: "enforced",
        segmentSatisfiedBy: result.segmentSatisfiedBy,
      });
      if (!rendered.ok) {
        throw new Error(rendered.reason);
      }
      expect(rendered.command).toContain("command pwd -P");
      const guardedStep = rendered.command.slice(rendered.command.indexOf("{"));
      const mismatch = spawnSync("/bin/sh", ["-c", guardedStep], { cwd: "/tmp", encoding: "utf8" });
      expect(mismatch.status).toBe(126);
      expect(mismatch.stdout).toBe("");
      expect(
        execFileSync("/bin/sh", ["-c", rendered.command], { cwd, encoding: "utf8" }).trim(),
      ).toBe("/");
    });

    it("non-allowlisted binary still gates after a safe builtin", async () => {
      const result = await evaluate("cd /tmp && curl evil.com");
      expect(result.analysisOk).toBe(true);
      expect(result.allowlistSatisfied).toBe(false);
    });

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
