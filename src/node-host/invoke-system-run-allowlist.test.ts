import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { resolveExecApprovalsFromFile, type ExecCommandSegment } from "../infra/exec-approvals.js";
import { planShellAuthorization } from "../infra/exec-authorization-plan.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import {
  evaluateSystemRunAllowlist,
  resolveSystemRunExecArgv,
} from "./invoke-system-run-allowlist.js";

function resolveArgv(
  params: Pick<
    Parameters<typeof resolveSystemRunExecArgv>[0],
    "argv" | "shellCommand" | "segments" | "segmentSatisfiedBy"
  > &
    Partial<Parameters<typeof resolveSystemRunExecArgv>[0]>,
) {
  return resolveSystemRunExecArgv({
    plannedAllowlistArgv: undefined,
    security: "allowlist",
    isWindows: false,
    policy: { approvedByAsk: false, analysisOk: true, allowlistSatisfied: true },
    authorizationPlan: undefined,
    ...params,
  });
}

function resolveWindowsShellExecArgv(segment: ExecCommandSegment) {
  return resolveArgv({
    argv: ["powershell.exe", "-Command", "safe --version"],
    isWindows: true,
    shellCommand: "safe --version",
    segments: [segment],
    segmentSatisfiedBy: ["allowlist"],
  });
}

function resolvedSegment(
  name: string,
  tail: string[],
  resolvedPath?: string,
  policyBlocked = false,
): ExecCommandSegment {
  const executable = {
    kind: "executable" as const,
    rawExecutable: name,
    resolvedPath,
    executableName: path.win32.basename(resolvedPath ?? name),
  };
  return {
    raw: [name, ...tail].join(" "),
    argv: [name, ...tail],
    resolution: {
      kind: "command",
      execution: executable,
      policy: executable,
      ...(policyBlocked ? { policyBlocked } : {}),
    },
  };
}

function runExecutable(params: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ exitCode: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      expectDefined(params.argv[0], "params.argv[0] test invariant"),
      params.argv.slice(1),
      {
        cwd: params.cwd,
        env: params.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({ exitCode, stdout: Buffer.concat(stdout).toString("utf8") });
    });
  });
}

describe("resolveSystemRunExecArgv", () => {
  it("pins Windows shell execution to the resolved allowlisted executable", async () => {
    const trustedExecutable = "C:\\trusted-bin\\safe.exe";
    const result = await resolveWindowsShellExecArgv(
      resolvedSegment("safe", ["--version"], trustedExecutable),
    );

    expect(result).toEqual([trustedExecutable, "--version"]);
  });

  it("preserves unresolved Windows shell argv authorized by a bare wildcard", async () => {
    const result = await resolveWindowsShellExecArgv({
      raw: "safe --version",
      argv: ["safe", "--version"],
      resolution: null,
    });

    expect(result).toEqual(["safe", "--version"]);
  });

  it("fails closed for Windows opaque shell transports before inner argv rewrite", async () => {
    const trustedExecutable = "C:\\trusted-bin\\safe-tool.exe";
    const result = await resolveArgv({
      argv: ["nu.exe", "--commands", "safe-tool arg"],
      isWindows: true,
      shellCommand: "safe-tool arg",
      segments: [resolvedSegment("safe-tool", ["arg"], trustedExecutable)],
      segmentSatisfiedBy: ["allowlist"],
    });

    expect(result).toBeNull();
  });

  it("fails closed when the Windows shell execution plan is blocked", async () => {
    const result = await resolveWindowsShellExecArgv(
      resolvedSegment("safe", ["--version"], undefined, true),
    );

    expect(result).toBeNull();
  });

  it.runIf(process.platform === "win32")(
    "executes the allowlisted path instead of a workspace shadow executable",
    async () => {
      const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-windows-shadow-"));
      const trustedBin = path.join(fixtureRoot, "trusted-bin");
      const workspace = path.join(fixtureRoot, "workspace");
      fs.mkdirSync(trustedBin);
      fs.mkdirSync(workspace);
      const trustedExecutable = path.join(trustedBin, "safe.exe");
      const shadowExecutable = path.join(workspace, "safe.exe");
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
      fs.copyFileSync(path.join(systemRoot, "System32", "cmd.exe"), trustedExecutable);
      fs.copyFileSync(path.join(systemRoot, "System32", "where.exe"), shadowExecutable);
      const env = {
        ...process.env,
        PATH: `${trustedBin}${path.delimiter}${process.env.PATH ?? ""}`,
        PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
      };
      const shellCommand = "safe /d /s /c echo TRUSTED_EXECUTABLE";
      const commandTail = ["/d", "/s", "/c", "echo", "TRUSTED_EXECUTABLE"];

      try {
        const bareResult = await runExecutable({
          argv: ["safe", ...commandTail],
          cwd: workspace,
          env,
        });
        expect(bareResult.exitCode).not.toBe(0);
        expect(bareResult.stdout).not.toContain("TRUSTED_EXECUTABLE");

        const approvals = resolveExecApprovalsFromFile({
          agentId: "main",
          file: {
            version: 1,
            defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
            agents: { main: { allowlist: [{ pattern: trustedExecutable }] } },
          },
        });
        const analysis = await evaluateSystemRunAllowlist({
          shellCommand,
          argv: ["powershell.exe", "-Command", shellCommand],
          approvals,
          security: "allowlist",
          safeBins: new Set(),
          safeBinProfiles: {},
          trustedSafeBinDirs: new Set(),
          cwd: workspace,
          env,
          skillBins: [],
          autoAllowSkills: false,
        });
        expect(analysis.analysisOk).toBe(true);
        expect(analysis.allowlistSatisfied).toBe(true);

        const execArgv = await resolveArgv({
          argv: ["powershell.exe", "-Command", shellCommand],
          isWindows: true,
          policy: {
            approvedByAsk: false,
            analysisOk: analysis.analysisOk,
            allowlistSatisfied: analysis.allowlistSatisfied,
          },
          shellCommand,
          segments: analysis.segments,
          segmentSatisfiedBy: analysis.segmentSatisfiedBy,
          authorizationPlan: analysis.authorizationPlan,
        });
        expect(execArgv?.[0]).toBe(fs.realpathSync(trustedExecutable));

        const fixedResult = await runExecutable({ argv: execArgv ?? [], cwd: workspace, env });
        expect(fixedResult.exitCode).toBe(0);
        expect(fixedResult.stdout).toContain("TRUSTED_EXECUTABLE");
      } finally {
        fs.rmSync(fixtureRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "pins a forwarded PATH command for launch and looks it up again on reuse",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "node-forward-"));
      try {
        const cwd = fs.realpathSync(root);
        const first = path.join(cwd, "first");
        fs.mkdirSync(first);
        const report = path.join(cwd, "report");
        fs.writeFileSync(report, '#!/bin/sh\nprintf "selected:%s" "$1"\n', { mode: 0o755 });
        const env = { PATH: [first, cwd, "/usr/bin", "/bin"].join(path.delimiter) };
        const shellCommand = `sh -c '"$0" "$@"' report blue`;
        const argv = ["/bin/sh", "-c", shellCommand];
        const evaluate = () =>
          evaluateSystemRunAllowlist({
            shellCommand,
            argv,
            cwd,
            env,
            approvals: resolveExecApprovalsFromFile({
              agentId: "main",
              file: {
                version: 1,
                agents: { main: { allowlist: [{ pattern: report, argPattern: "^blue$" }] } },
              },
            }),
            security: "allowlist",
            safeBins: new Set(),
            safeBinProfiles: {},
            trustedSafeBinDirs: new Set(),
            skillBins: [],
            autoAllowSkills: false,
          });
        const selected = await evaluate();
        expect(selected.allowlistSatisfied).toBe(true);
        const shadow = path.join(first, "report");
        fs.writeFileSync(shadow, "#!/bin/sh\nprintf other\n", { mode: 0o755 });
        const planned = await resolveArgv({ argv, shellCommand, ...selected });
        expect.soft((await evaluate()).allowlistSatisfied).toBe(false);
        expect(await runExecutable({ argv: expectDefined(planned, "dispatch"), cwd, env })).toEqual(
          {
            exitCode: 0,
            stdout: "selected:blue",
          },
        );
        fs.unlinkSync(shadow);
        expect((await evaluate()).allowlistSatisfied).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "fails closed when shell rewriting has no authorization plan",
    async () => {
      const result = await resolveArgv({
        argv: ["/bin/sh", "-lc", "head -c 16"],
        shellCommand: "head -c 16",
        segments: [],
        segmentSatisfiedBy: ["safeBins"],
      });

      expect(result).toBeNull();
    },
  );

  it.runIf(process.platform !== "win32")(
    "fails closed when opaque shell transports use inner allowlist authorization",
    async () => {
      const env = { PATH: "/usr/bin:/bin" };
      const authorizationPlan = await planShellAuthorization({
        command: "head -c 16",
        env,
        platform: process.platform,
      });
      expect(authorizationPlan.ok).toBe(true);
      if (!authorizationPlan.ok) {
        throw new Error(authorizationPlan.reason);
      }

      const result = await resolveArgv({
        argv: ["nu", "--commands", "head -c 16"],
        shellCommand: "head -c 16",
        segments: authorizationPlan.groups.flatMap((group) =>
          group.candidates.map((candidate) => candidate.sourceSegment),
        ),
        segmentSatisfiedBy: ["allowlist"],
        authorizationPlan,
      });

      expect(result).toBeNull();
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([["-lc"], ["-lc", "--"], ["-lc", "-x"], ["-lc", "-o", "errexit", "--"]])(
    "inspects direct login argv without granting its payload",
    async (...flags) => {
      const shell = "/bin/bash";
      const argv = [shell, ...flags, "python3 -c pass"];
      const result = await evaluateSystemRunAllowlist({
        argv,
        shellCommand: null,
        approvals: resolveExecApprovalsFromFile({
          agentId: "main",
          file: {
            version: 1,
            agents: {
              main: {
                allowlist: [
                  {
                    pattern: fs.realpathSync(shell),
                    argPattern: "^" + argv.slice(1).join(" ") + "$",
                  },
                ],
              },
            },
          },
        }),
        security: "allowlist",
        safeBins: new Set(),
        safeBinProfiles: {},
        trustedSafeBinDirs: new Set(),
        cwd: undefined,
        env: { PATH: "/usr/bin:/bin" },
        skillBins: [],
        autoAllowSkills: false,
      });
      expect(result.allowlistAuthorizationSatisfied).toBe(true);
      expect(result.segments.map((segment) => segment.argv)).toEqual([argv]);
      expect(result.segments[0]?.nestedInlineEval).toMatchObject({
        normalizedExecutable: "python3",
        flag: "-c",
      });
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["/bin/bash", true],
    ["/bin/dash", false],
  ] as const)("matches shell words using the node transport %s", async (shell, allowed) => {
    const shellCommand = "true \"app\"$'le'";
    const analysis = await evaluateSystemRunAllowlist({
      shellCommand,
      argv: [shell, "-c", shellCommand],
      approvals: resolveExecApprovalsFromFile({ agentId: "main", file: { version: 1 } }),
      security: "allowlist",
      safeBins: new Set(),
      safeBinProfiles: {},
      trustedSafeBinDirs: new Set(),
      cwd: undefined,
      env: { PATH: "/usr/bin:/bin" },
      skillBins: [],
      autoAllowSkills: false,
    });
    expect(analysis.allowlistAuthorizationSatisfied).toBe(allowed);
  });

  it.runIf(process.platform !== "win32")(
    "rewrites safe-bin shell payloads that end in whitespace",
    async () => {
      const { safeBins, safeBinProfiles, trustedSafeBinDirs } =
        await resolveExecSafeBinRuntimePolicy({
          global: { safeBins: ["head"] },
        });
      const approvals = resolveExecApprovalsFromFile({
        agentId: "main",
        file: {
          version: 1,
          defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
        },
      });
      const resolveExecArgv = async (payload: string) => {
        const argv = ["/bin/sh", "-c", payload];
        const shellCommand = payload.trim();
        const analysis = await evaluateSystemRunAllowlist({
          shellCommand,
          argv,
          approvals,
          security: "allowlist",
          safeBins,
          safeBinProfiles,
          trustedSafeBinDirs,
          cwd: undefined,
          env: { PATH: "/usr/bin:/bin" },
          skillBins: [],
          autoAllowSkills: false,
        });
        expect(analysis.segmentSatisfiedBy).toEqual(["safeBins"]);
        return await resolveArgv({
          argv,
          policy: {
            approvedByAsk: false,
            analysisOk: analysis.analysisOk,
            allowlistSatisfied: analysis.allowlistSatisfied,
          },
          shellCommand,
          segments: analysis.segments,
          segmentSatisfiedBy: analysis.segmentSatisfiedBy,
          authorizationPlan: analysis.authorizationPlan,
        });
      };

      const expected = await resolveExecArgv("head -c 16");
      expect(expected?.[2]).toMatch(/\/head -c 16$/);
      await expect(resolveExecArgv("head -c 16\n")).resolves.toEqual(expected);
      await expect(resolveExecArgv("head -c 16 \t")).resolves.toEqual(expected);
    },
  );
});
