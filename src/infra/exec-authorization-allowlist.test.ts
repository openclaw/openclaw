import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildGatewayExecAllowlistDeniedMessage } from "../agents/bash-tools.exec-host-gateway.output.js";
import { analyzeNodeApprovalRequirement } from "../agents/bash-tools.exec-host-node-phases.js";
import {
  evaluateSystemRunAllowlist,
  resolveSystemRunExecArgv,
} from "../node-host/invoke-system-run-allowlist.js";
import {
  buildSystemRunApprovalPlan,
  revalidateApprovedExecutionPaths,
} from "../node-host/invoke-system-run-plan.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import { applyAllowAlwaysDecision } from "./exec-approvals-allow-always.js";
import { analyzeArgvCommand } from "./exec-approvals-analysis.js";
import {
  makeExecutable,
  makePathEnv,
  makeExecApprovalsTempDir,
} from "./exec-approvals-test-helpers.js";
import {
  createExecApprovalPolicySnapshot,
  evaluateShellAllowlistWithAuthorization,
  requiresExecApproval,
  resolveAllowAlwaysPatternCoverage,
  resolveAllowAlwaysPersistenceDecision,
  resolveExecApprovalsFromFile,
  resolveSafeBins,
} from "./exec-approvals.js";
import { planExecAuthorization } from "./exec-authorization-plan.js";
import { detectUnsafeExecControlShellCommand } from "./exec-control-command-guard.js";
import { resolveExecSafeBinRuntimePolicy } from "./exec-safe-bin-runtime-policy.js";
import { getTrustedSafeBinDirs } from "./exec-safe-bin-trust.js";
import { buildNodeShellCommand } from "./node-shell.js";
import {
  formatSystemRunBindingRecovery,
  prepareSystemRunMutableFileApproval,
  prepareSystemRunMutableFileBinding,
  revalidateSystemRunMutableFileBinding,
} from "./system-run-approval-binding.js";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";
import { resolveSystemRunCommandRequest } from "./system-run-command.js";
import { revalidateApprovedMutableFileOperand } from "./system-run-file-snapshot.js";

function evaluate(
  command: string,
  options: Partial<Parameters<typeof evaluateShellAllowlistWithAuthorization>[0]> = {},
) {
  return evaluateShellAllowlistWithAuthorization({
    command,
    allowlist: [],
    safeBins: new Set(),
    platform: process.platform,
    ...options,
  });
}

describe.skipIf(process.platform === "win32")("authorization-backed exec allowlist", () => {
  it.each([
    "bash -norc script.sh true",
    "sh -norc script.sh true",
    "bash -verbose script.sh -c true",
    "bash -init-file -c true",
    "bash -rcfile -c true",
    "bash -e -rcfile 'echo unreviewed' -c true",
  ])("requires approval for the actual Bash invocation: %s", async (command) => {
    const result = await evaluate(command);
    expect(result.allowlistSatisfied).toBe(false);
    expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(true);
  });

  it.each(["bash -c true", "bash -ec true", "bash -eo pipefail -c true", "bash -norc -c true"])(
    "keeps ordinary inline commands eligible for the allowlist: %s",
    async (command) => {
      expect(await evaluate(command)).toMatchObject({ allowlistSatisfied: true });
    },
  );

  it.each(["\r", "\v", "\f"])(
    "requires approval for shell text containing %j",
    async (separator) => {
      if (process.platform === "win32") {
        return;
      }
      const dir = makeExecApprovalsTempDir();
      const toolPath = makeExecutable(dir, "tool");
      for (const { command, allowlist } of [
        { command: `true${separator}#; printf unexpected`, allowlist: [] },
        { command: `tool arg${separator}#; printf unexpected`, allowlist: [{ pattern: toolPath }] },
        { command: `sh -c 'true${separator}#; printf unexpected'`, allowlist: [] },
        {
          command: `sh -c $'true\\x${separator.charCodeAt(0).toString(16)}#; printf unexpected'`,
          allowlist: [],
        },
      ]) {
        const result = await evaluate(command, {
          allowlist,
          cwd: dir,
          env: makePathEnv(dir),
        });
        expect(result).toMatchObject({ analysisOk: false, allowlistSatisfied: false });
        expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(
          true,
        );
      }
    },
  );

  it.each([
    " \ttrue \t# comment\ntrue  ",
    "true my\\ file && true; true",
    "true 'a\rb' \"c\rd\"",
    "sh -c 'true my\\ file # note'",
  ])(
    "keeps represented words and shell separators eligible for authorization: %s",
    async (command) => {
      const result = await evaluate(command);
      expect(result).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
    },
  );

  it.each([
    ["true \\ # note\ncat <<'END'\nopenclaw channels login\nEND", null],
    ["true \\ # note\nopenclaw channels login", "channel-login"],
  ] as const)(
    "keeps control inspection independent of source coverage: %s",
    async (command, expected) => {
      expect(await detectUnsafeExecControlShellCommand(command)).toBe(expected);
      expect(await evaluate(command)).toMatchObject({
        analysisOk: false,
        allowlistSatisfied: false,
      });
    },
  );

  it("keeps a verified literal control argument eligible after whitespace recovery", async () => {
    const command = "true 'text\rvalue' \\ label";
    expect(await detectUnsafeExecControlShellCommand(command)).toBeNull();
    expect(await evaluate(command)).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
  });

  it.each(["echo {1..2} \\ label", "bash -c 'echo {1..2} \\ label'"])(
    "leaves whitespace recovery incomplete for a brace expression in %s",
    async (command) => {
      expect(await evaluate(command)).toMatchObject({
        analysisOk: false,
        allowlistSatisfied: false,
        authorizationPlan: { reason: "unparsed-source" },
      });
    },
  );

  it("preserves quoted braces during literal whitespace recovery", async () => {
    const result = await evaluate("true '{1..2}' \\ label");
    expect(result.allowlistSatisfied).toBe(true);
    expect(result.authorizationPlan?.groups[0]?.candidates[0]?.sourceSegment.argv).toEqual([
      "true",
      "{1..2}",
      " label",
    ]);
  });

  it("requires complete coverage before using an exact wrapper plan", async () => {
    const plan = async (payload: string) =>
      planExecAuthorization({
        analysis: await analyzeArgvCommand({ argv: ["sh", "-c", payload] }),
      });
    expect(await plan("true \\ # note")).toMatchObject({ ok: false, reason: "unparsed-source" });
    expect(await plan("true \\ ")).toMatchObject({ ok: false, reason: "unparsed-source" });
    expect((await plan("true \\ label")).groups[0]?.candidates[0]?.sourceSegment.argv).toEqual([
      "true",
      " label",
    ]);
    expect((await plan("true label\\ ")).groups[0]?.candidates[0]?.sourceSegment.argv).toEqual([
      "true",
      "label ",
    ]);
  });

  it.each([
    ["tool \\ label", " label"],
    ["sh -c 'tool \\ label'", " label"],
    ["tool label\\ ", "label "],
    ["sh -c 'tool label\\ '", "label "],
  ])(
    "applies normal approval policy to the exact recovered argument in %s",
    async (command, argument) => {
      const cwd = makeExecApprovalsTempDir();
      const pattern = makeExecutable(cwd, "tool");
      const env = makePathEnv(cwd);
      const check = (argPattern: string) =>
        evaluate(command, { cwd, env, allowlist: [{ pattern, argPattern }] });
      const match = await check("^" + argument + "$");
      expect(match).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
      expect(match.authorizationPlan?.groups[0]?.candidates[0]?.sourceSegment.argv).toEqual([
        "tool",
        argument,
      ]);
      const miss = await check("^label$");
      expect(miss).toMatchObject({ analysisOk: true, allowlistSatisfied: false });
      expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...miss })).toBe(true);
      expect(
        await prepareSystemRunMutableFileBinding({
          command: { kind: "shell", text: command },
          cwd,
          env,
        }),
      ).toMatchObject({ ok: true, binding: { commands: [["tool", argument]] } });
    },
  );

  it("matches the same literal trailing space in node approval requests", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "tool");
    const approvals = resolveExecApprovalsFromFile({
      agentId: "main",
      file: { version: 1, agents: { main: { allowlist: [{ pattern, argPattern: "^label $" }] } } },
    });
    const check = async (payload: string) => {
      const request = resolveSystemRunCommandRequest({ command: ["sh", "-c", payload] });
      if (!request.ok) {
        throw new Error(request.message);
      }
      return evaluateSystemRunAllowlist({
        shellCommand: request.shellPayload,
        argv: request.argv,
        approvals,
        security: "allowlist",
        safeBins: new Set(),
        safeBinProfiles: {},
        trustedSafeBinDirs: new Set(),
        cwd,
        env: { PATH: cwd },
        skillBins: [],
        autoAllowSkills: false,
      });
    };
    expect(await check("tool label\\ ")).toMatchObject({ allowlistSatisfied: true });
    expect(await check("tool label")).toMatchObject({ allowlistSatisfied: false });
    expect(await check("tool \\ ")).toMatchObject({
      allowlistSatisfied: false,
      authorizationPlan: { reason: "unparsed-source" },
    });
    expect(await check("tool 'label '")).toMatchObject({ allowlistSatisfied: true });
  });

  it("keeps the final escaped space during node safe-bin rewriting", async () => {
    const cwd = makeExecApprovalsTempDir();
    const executable = makeExecutable(cwd, "tr");
    const safeBins = await resolveExecSafeBinRuntimePolicy({
      global: { safeBins: ["tr"], safeBinTrustedDirs: [cwd] },
    });
    const approvals = resolveExecApprovalsFromFile({ file: { version: 1 } });
    for (const payload of ["tr ab 'x '", "tr ab x\\ ", "tr ab x\\  \t"]) {
      const request = resolveSystemRunCommandRequest({ command: ["sh", "-c", payload] });
      if (!request.ok) {
        throw new Error(request.message);
      }
      const shell = { argv: request.argv, shellCommand: request.shellPayload };
      const analysis = await evaluateSystemRunAllowlist({
        ...shell,
        ...safeBins,
        approvals,
        security: "allowlist",
        cwd,
        env: { PATH: cwd },
        skillBins: [],
        autoAllowSkills: false,
      });
      expect(analysis.segmentSatisfiedBy).toEqual(["safeBins"]);
      const rewritten = await resolveSystemRunExecArgv({
        ...shell,
        plannedAllowlistArgv: undefined,
        security: "allowlist",
        isWindows: false,
        policy: {
          approvedByAsk: false,
          analysisOk: analysis.analysisOk,
          allowlistSatisfied: analysis.allowlistSatisfied,
        },
        segments: analysis.segments,
        segmentSatisfiedBy: analysis.segmentSatisfiedBy,
        authorizationPlan: analysis.authorizationPlan,
      });
      expect(rewritten).toEqual(["sh", "-c", expect.any(String)]);
      const result = await explainShellCommand(rewritten?.[2] ?? "");
      expect(result).toMatchObject({
        ok: true,
        topLevelCommands: [{ argv: [executable, "ab", "x "] }],
      });
    }
  });

  async function prepareNodePreflight(
    platform: string,
    command: string,
  ): Promise<Parameters<typeof analyzeNodeApprovalRequirement>[0]> {
    const cwd = makeExecApprovalsTempDir();
    const argv = buildNodeShellCommand(command, platform);
    const prepared = await buildSystemRunApprovalPlan({
      command: argv,
      rawCommand: command,
      cwd,
    });
    if (!prepared.ok) {
      throw new Error(prepared.message);
    }
    const execPolicy = { security: "allowlist", ask: "on-miss" } as const;
    return {
      request: {
        ...execPolicy,
        command,
        workdir: cwd,
        env: {},
        defaultTimeoutSec: 10,
        warnings: [],
        approvalRunningNoticeMs: 0,
      },
      target: {
        platform,
        argv,
        nodeId: "test",
        env: {},
        supportsSystemRunPrepare: true,
        invokeDeadlineMs: 10000,
        invokeWaitMs: 10000,
        runTimeoutMs: 10000,
      },
      prepared: {
        plan: {
          ...prepared.plan,
          policySnapshot: {
            ...execPolicy,
            askFallback: "deny",
            autoAllowSkills: false,
            allowlistRules: [],
          },
        },
        argv: prepared.plan.argv,
        rawCommand: prepared.plan.commandText,
        cwd,
        agentId: undefined,
        sessionKey: undefined,
        execPolicy,
      },
      hostSecurity: execPolicy.security,
      hostAsk: execPolicy.ask,
    };
  }

  it.each(
    ["darwin", "linux"].flatMap((platform) => [
      { platform, command: "true label\\ ", allowed: true, expected: ["true", "label "] },
      { platform, command: "true \\\\ # note", allowed: true, expected: undefined },
      { platform, command: " true \\\\ # note", allowed: true, expected: undefined },
      { platform, command: "true \\\\ # note\n", allowed: true, expected: undefined },
      { platform, command: "true \\ # note", allowed: false, expected: undefined },
    ]),
  )(
    "analyzes the prepared payload in $platform node preflight for $command",
    async ({ platform, command, allowed, expected }) => {
      const result = await analyzeNodeApprovalRequirement(
        await prepareNodePreflight(platform, command),
      );
      expect(result).toMatchObject({
        analysisOk: allowed,
        allowlistSatisfied: allowed,
        autoReviewArgv: expected,
      });
    },
  );

  it.each([
    { command: "echo $HOME", lookup: true },
    { command: "true \\ # note", lookup: false },
  ])(
    "checks prepared exact-command policy only with source coverage for $command",
    async ({ command, lookup }) => {
      const params = await prepareNodePreflight("darwin", command);
      const agentId = "main";
      const file = applyAllowAlwaysDecision({
        file: { version: 1, defaults: { security: "allowlist", ask: "on-miss" } },
        agentId,
        decision: { kind: "exact-command", commandText: params.prepared.plan.commandText },
      });
      if (!file) {
        throw new Error("Expected an exact-command rule");
      }
      params.prepared.agentId = agentId;
      params.prepared.plan.policySnapshot = createExecApprovalPolicySnapshot({ file, agentId });
      const result = await analyzeNodeApprovalRequirement(params);
      expect(result).toMatchObject({
        analysisOk: lookup,
        nodeApprovalPolicyKnown: lookup,
        allowlistSatisfied: false,
      });
      if (!lookup) {
        expect(result.durableApprovalSatisfied).toBe(false);
      }
    },
  );

  it.each(["darwin", "linux"])(
    "keeps complete prepared coverage bound to the canonical command in %s node preflight",
    async (platform) => {
      const command = "sample %s \\\\ # note";
      const params = await prepareNodePreflight(platform, command);
      const cwd = params.prepared.cwd;
      const bin = makeExecApprovalsTempDir();
      const pattern = makeExecutable(bin, "sample");
      const env = makePathEnv(bin);
      const { segments } = await evaluate(command, { cwd, env, platform });
      const coverage = await resolveAllowAlwaysPatternCoverage({ segments, cwd, env, platform });
      expect(coverage).toMatchObject({ complete: true, patterns: [{ pattern }] });
      params.prepared.allowAlwaysCoverage = coverage;
      const result = await analyzeNodeApprovalRequirement(params);
      expect(result).toMatchObject({
        analysisOk: true,
        allowlistSatisfied: false,
        durableApprovalSatisfied: false,
        allowAlwaysPersistence: {
          kind: "patterns",
          patterns: coverage.patterns,
          commandText: params.prepared.plan.commandText,
        },
      });
    },
  );

  it.each(["darwin", "linux"])(
    "keeps %s node preflight one-shot without complete prepared coverage",
    async (platform) => {
      const params = await prepareNodePreflight(platform, "sample %s \\\\ # note");
      params.prepared.allowAlwaysCoverage = { complete: false, patterns: [] };
      const result = await analyzeNodeApprovalRequirement(params);
      expect(result.allowAlwaysPersistence.kind).toBe("one-shot");
    },
  );

  it("keeps the legacy sh login match without exposing rawless login commands", () => {
    const payload = "tool label\\ ";
    const command = ["sh", "-lc", payload];
    expect(resolveSystemRunCommandRequest({ command })).toMatchObject({
      ok: true,
      shellPayload: null,
    });
    expect(resolveSystemRunCommandRequest({ command, rawCommand: payload })).toMatchObject({
      ok: true,
      shellPayload: payload,
    });
  });

  it.each([
    ["python3 record.py\\ ", "record.py "],
    ["python3 \\ record.py", " record.py"],
  ])("binds and revalidates the exact script filename in %s", async (text, name) => {
    const cwd = makeExecApprovalsTempDir();
    makeExecutable(cwd, "python3");
    const path = makeExecutable(cwd, name);
    const result = await prepareSystemRunMutableFileBinding({
      command: { kind: "shell", text },
      cwd,
      env: makePathEnv(cwd),
    });
    if (!result.ok) {
      throw new Error(result.message);
    }
    const script = result.binding.operands.find((operand) => !operand.executable);
    if (!script || script.kind !== "mutable") {
      throw new Error("Expected a script binding");
    }
    expect(script.snapshot.path).toBe(path);
    expect(await revalidateApprovedMutableFileOperand({ ...script, cwd })).toBe(true);
    expect(await revalidateSystemRunMutableFileBinding({ binding: result.binding, cwd })).toEqual({
      ok: true,
    });
  });

  it.each([
    ["true \\ # note", "true ' #' note"],
    ["sh -c 'true \\ # note'", `sh -c "true ' #' note"`],
    ["true \\ ", "true ' '"],
    ["sh -c 'true label\\\t'", `sh -c "true 'label\t'"`],
  ])(
    "explains how to quote incomplete arguments with or without approval prompts for %s",
    async (command, quoted) => {
      const binding = await prepareSystemRunMutableFileBinding({
        command: { kind: "shell", text: command },
      });
      expect(binding.ok).toBe(false);
      if (!binding.ok) {
        const recovery = formatSystemRunBindingRecovery(binding.message);
        expect(recovery).toMatch(/quote.*argument/i);
        expect(buildGatewayExecAllowlistDeniedMessage(await evaluate(command))).toContain(recovery);
        expect(await prepareSystemRunMutableFileApproval({ command })).toMatchObject({
          ok: false,
          message: expect.stringMatching(/quote.*argument/i),
        });
      }
      expect(await evaluate(quoted)).toMatchObject({ allowlistSatisfied: true });
    },
  );

  it("preserves the exact script path when reading a prepared node approval plan", async () => {
    const cwd = makeExecApprovalsTempDir();
    const interpreter = makeExecutable(cwd, "python3");
    const script = makeExecutable(cwd, "record.py ");
    const prepared = await buildSystemRunApprovalPlan({
      command: [interpreter, "record.py "],
      cwd,
    });
    if (!prepared.ok) {
      throw new Error(prepared.message);
    }
    const plan = normalizeSystemRunApprovalPlan(structuredClone(prepared.plan));
    if (!plan) {
      throw new Error("Expected a normalized approval plan");
    }
    expect(plan.mutableFileOperand?.path).toBe(script);
    const recheck = () =>
      revalidateApprovedExecutionPaths({
        argv: plan.argv,
        cwd: plan.cwd ?? undefined,
        mutableFileOperand: plan.mutableFileOperand,
      });
    expect(await recheck()).toBeUndefined();
    writeFileSync(script, "changed");
    expect(await recheck()).toMatchObject({ kind: "script" });
  });

  it("requires complete input before applying a safe-bin profile", async () => {
    const dir = makeExecApprovalsTempDir();
    makeExecutable(dir, "cut");
    const options = {
      env: makePathEnv(dir),
      safeBins: resolveSafeBins(),
      trustedSafeBinDirs: await getTrustedSafeBinDirs({ extraDirs: [dir] }),
    };
    expect(await evaluate("cut -f 1 # label", options)).toMatchObject({
      allowlistSatisfied: true,
      segmentSatisfiedBy: ["safeBins"],
    });
    expect(await evaluate("cut -f 1 \\ # label", options)).toMatchObject({
      analysisOk: false,
      allowlistSatisfied: false,
    });
  });

  it.each([
    { command: `echo "$HOME"; python3 -c 'print(1)'`, analysisOk: false, first: ["echo", "$HOME"] },
    { command: `sh -c 'echo ok; python3 -c "print(1)"'`, analysisOk: true, first: ["echo", "ok"] },
  ])("keeps inline-eval segments visible for $command", async ({ command, analysisOk, first }) => {
    const result = await evaluate(command);
    expect(result).toMatchObject({ analysisOk, allowlistSatisfied: false });
    expect(result.segments.map((segment) => segment.argv)).toEqual([
      first,
      ["python3", "-c", "print(1)"],
    ]);
  });

  it("keeps glued allowlisted inline-eval commands one-shot in strict mode", async () => {
    const dir = makeExecApprovalsTempDir();
    const pythonPath = makeExecutable(dir, "python3");
    const env = makePathEnv(dir);
    const command = "python3 -xcprint";
    const result = await evaluate(command, {
      allowlist: [{ pattern: pythonPath }],
      cwd: dir,
      env,
    });
    expect(result).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
    expect(result.segments.map((segment) => segment.argv)).toEqual([["python3", "-xcprint"]]);
    expect(
      await resolveAllowAlwaysPersistenceDecision({
        segments: result.segments,
        authorizationPlan: result.authorizationPlan,
        commandText: command,
        platform: process.platform,
        cwd: dir,
        env,
        strictInlineEval: true,
      }),
    ).toEqual({ kind: "one-shot", reasons: expect.arrayContaining(["no-reusable-pattern"]) });
  });

  it.each(["NODE_OPTIONS=--x tool", "NODE_OPTIONS+=--x tool"])(
    "keeps env-assignment preludes prompt-only for allowlisted executables: %s",
    async (command) => {
      const dir = makeExecApprovalsTempDir();
      const toolPath = makeExecutable(dir, "tool");
      const result = await evaluate(command, {
        allowlist: [{ pattern: toolPath }],
        cwd: dir,
        env: makePathEnv(dir),
      });
      expect(result).toMatchObject({ analysisOk: true, allowlistSatisfied: false });
      expect(result.authorizationPlan?.groups[0]?.candidates[0]).toMatchObject({
        trustMode: "prompt-only",
        reasons: ["shell-env-assignment"],
      });
    },
  );

  it.each([
    ["./sh -c 'git status'", ["git"], null, [["./sh", "-c", "git status"]]],
    [
      "sleep 10 & echo done",
      ["sleep", "echo"],
      "background",
      [
        ["sleep", "10"],
        ["echo", "done"],
      ],
    ],
    ["echo safe \\\nunsafe", ["echo"], "line-continuation", null],
    ["tr x\n\\id", ["tr"], "line-continuation", null],
    ["\\ # note\ntrue", [], "unparsed-source", [["true"]]],
    ["true \\ # note", [], "unparsed-source", null],
    ["sh -c 'true > output \\ # note'", [], "unparsed-source", null],
    ["sh -c 'true \\\t# note'", [], "unparsed-source", [["sh", "-c", "true \\\t# note"], ["true"]]],
    ["y='a[$(id)]'; x=$((y)); :", [], "dynamic-assignment", null],
    ["x[y]=1; true", [], "dynamic-assignment", null],
    ["y='a[$(id)]'; x=([y]=1); true", [], "dynamic-assignment", null],
    ["y='a[$(id)]'; x=([y]+=1); true", [], "dynamic-assignment", null],
  ] as const)(
    "requires approval for unsafe shell syntax: %s",
    async (command, bins, reason, argv) => {
      const result = await evaluate(command, { safeBins: new Set(bins) });
      expect(result).toMatchObject({ analysisOk: reason === null, allowlistSatisfied: false });
      if (reason) {
        expect(result.authorizationPlan).toMatchObject({ ok: false, reason });
      } else {
        expect(result.segmentSatisfiedBy).toEqual([null]);
      }
      if (argv) {
        expect(result.segments.map((segment) => segment.argv)).toEqual(argv);
      }
      expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(true);
    },
  );
});
