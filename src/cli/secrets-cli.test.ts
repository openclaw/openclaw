import "../test-utils/prepare-compiled-subprocesses.js";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  expectObjectFields,
  mockCall,
  mockFirstObjectArg,
} from "../test-utils/mock-call-assertions.js";
import { expectedCliError } from "./expected-cli-error.js";
import { registerSecretsCli } from "./secrets-cli.js";

const execFileAsync = promisify(execFile);
const missingPlan = path.join(os.tmpdir(), "openclaw-secrets-cli-missing-plan.json");

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  const runtime = createCliRuntimeMock(vi);
  return {
    callGatewayFromCli: vi.fn(),
    runSecretsAudit: vi.fn(),
    resolveSecretsAuditExitCode: vi.fn(),
    runSecretsConfigureInteractive: vi.fn(),
    runSecretsApply: vi.fn(),
    confirm: vi.fn(),
    ...runtime,
  };
});

const {
  callGatewayFromCli,
  runSecretsAudit,
  resolveSecretsAuditExitCode,
  runSecretsConfigureInteractive,
  runSecretsApply,
  confirm,
  defaultRuntime,
  runtimeLogs,
  runtimeErrors,
} = mocks;

vi.mock("./gateway-rpc.js", () => ({
  addGatewayClientOptions: (cmd: Command) => cmd,
  callGatewayFromCli: (method: string, opts: unknown, params?: unknown, extra?: unknown) =>
    mocks.callGatewayFromCli(method, opts, params, extra),
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: mocks.defaultRuntime,
}));

vi.mock("./one-shot-exit.js", () => ({
  exitCliAfterOutput: (runtime: typeof mocks.defaultRuntime, exitCode: number) =>
    runtime.exit(exitCode),
}));

vi.mock("../secrets/audit.js", () => ({
  runSecretsAudit: (options: unknown) => mocks.runSecretsAudit(options),
  resolveSecretsAuditExitCode: (report: unknown, check: boolean) =>
    mocks.resolveSecretsAuditExitCode(report, check),
}));

vi.mock("../secrets/configure.js", () => ({
  runSecretsConfigureInteractive: (options: unknown) =>
    mocks.runSecretsConfigureInteractive(options),
}));

vi.mock("../secrets/apply.js", () => ({
  runSecretsApply: (options: unknown) => mocks.runSecretsApply(options),
}));

vi.mock("@clack/prompts", () => ({
  confirm: (options: unknown) => mocks.confirm(options),
}));

function createManualSecretsPlan() {
  return {
    version: 1,
    protocolVersion: 1,
    generatedAt: "2026-02-26T00:00:00.000Z",
    generatedBy: "manual",
    targets: [],
  };
}

function createConfigureInteractiveResult(options?: {
  targets?: unknown[];
  changed?: boolean;
  resolvabilityComplete?: boolean;
}) {
  return {
    plan: {
      version: 1,
      protocolVersion: 1,
      generatedAt: "2026-02-26T00:00:00.000Z",
      generatedBy: "openclaw secrets configure",
      targets: options?.targets ?? [],
    },
    preflight: createSecretsApplyResult({
      changed: options?.changed,
      resolvabilityComplete: options?.resolvabilityComplete,
    }),
  };
}

function createConfigureInteractiveResultWithPlanBytes(bytes: number) {
  const configured = createConfigureInteractiveResult({
    targets: [
      {
        type: "models.providers.apiKey",
        path: "models.providers.openai.apiKey",
        pathSegments: ["models", "providers", "openai", "apiKey"],
        ref: {
          source: "file",
          provider: "default",
          id: "",
        },
        providerId: "openai",
      },
    ],
  });
  const target = configured.plan.targets[0] as { ref: { id: string } };
  const emptyBytes = Buffer.byteLength(`${JSON.stringify(configured.plan, null, 2)}\n`, "utf8");
  target.ref.id = "x".repeat(bytes - emptyBytes);
  expect(Buffer.byteLength(`${JSON.stringify(configured.plan, null, 2)}\n`, "utf8")).toBe(bytes);
  return configured;
}

function createAuditReport(options: {
  status: string;
  plaintextCount?: number;
  unresolvedRefCount?: number;
  refsChecked?: number;
}) {
  return {
    version: 1,
    status: options.status,
    filesScanned: [],
    summary: {
      plaintextCount: options.plaintextCount ?? 0,
      unresolvedRefCount: options.unresolvedRefCount ?? 0,
      shadowedRefCount: 0,
      storeResidueCount: 0,
      legacyResidueCount: 0,
    },
    resolution: {
      refsChecked: options.refsChecked ?? 0,
      skippedExecRefs: 0,
      resolvabilityComplete: true,
    },
    findings: [],
  };
}

function createSecretsApplyResult(options?: {
  mode?: "dry-run" | "write";
  changed?: boolean;
  resolvabilityComplete?: boolean;
}) {
  return {
    mode: options?.mode ?? "dry-run",
    changed: options?.changed ?? false,
    changedFiles: options?.changed ? ["/tmp/openclaw.json"] : [],
    checks: {
      resolvability: true,
      resolvabilityComplete: options?.resolvabilityComplete ?? true,
    },
    refsChecked: 0,
    skippedExecRefs: 0,
    warningCount: 0,
    warnings: [],
  };
}

async function withPlanFile(
  run: (planPath: string) => Promise<void>,
  contents = `${JSON.stringify(createManualSecretsPlan())}\n`,
) {
  const planPath = path.join(
    os.tmpdir(),
    `openclaw-secrets-cli-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
  try {
    await fs.writeFile(planPath, contents, "utf8");
    await run(planPath);
  } finally {
    await fs.rm(planPath, { force: true });
  }
}

describe("secrets CLI", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const runSecrets = async (args: string[]) => {
    const program = new Command();
    program.exitOverride();
    registerSecretsCli(program);
    await program.parseAsync(args, { from: "user" });
  };

  beforeEach(() => {
    runtimeLogs.length = 0;
    runtimeErrors.length = 0;
    callGatewayFromCli.mockReset();
    runSecretsAudit.mockReset();
    resolveSecretsAuditExitCode.mockReset();
    runSecretsConfigureInteractive.mockReset();
    runSecretsApply.mockReset();
    confirm.mockReset();
    defaultRuntime.log.mockClear();
    defaultRuntime.error.mockClear();
    defaultRuntime.writeStdout.mockClear();
    defaultRuntime.writeJson.mockClear();
    defaultRuntime.exit.mockClear();
  });

  it("calls secrets.reload and prints human output", async () => {
    callGatewayFromCli.mockResolvedValue({ ok: true, warningCount: 1 });
    await runSecrets(["secrets", "reload"]);
    const reloadCall = mockCall(callGatewayFromCli);
    expect(reloadCall[0]).toBe("secrets.reload");
    if (reloadCall[1] === undefined) {
      throw new Error("Expected secrets.reload params");
    }
    expect(reloadCall[2]).toBeUndefined();
    expectObjectFields(reloadCall[3], { expectFinal: false });
    expect(runtimeLogs.at(-1)).toBe("Secrets reloaded with 1 warning(s).");
    expect(runtimeErrors).toHaveLength(0);
  });

  it("prints JSON when requested", async () => {
    callGatewayFromCli.mockResolvedValue({ ok: true, warningCount: 0 });
    await runSecrets(["secrets", "reload", "--json"]);
    expect(runtimeLogs.at(-1)).toContain('"ok": true');
  });

  const badOk: unknown[] = [undefined, null, true, [], {}, { ok: false }];
  const badCounts: unknown[] = [null, "2", true, -1, 1.5, 2 ** 53];
  it.each([
    ...badOk.map((reply) => ({ reply })),
    { reply: { ok: "true", warningCount: 0 } },
    ...badCounts.map((warningCount) => ({ reply: { ok: true, warningCount } })),
  ])("rejects malformed secrets.reload reply $reply", async ({ reply }) => {
    const msg =
      "OpenClaw couldn't verify the secrets reload result. Check the affected integration on the target Gateway or ask its administrator to confirm the rotation before retrying.";
    callGatewayFromCli.mockResolvedValue(reply);
    await expect(runSecrets(["secrets", "reload"])).rejects.toStrictEqual(expectedCliError(msg));
    expect([...runtimeLogs, ...runtimeErrors]).toEqual([]);
    await expect(runSecrets(["secrets", "reload", "--json"])).rejects.toThrow("__exit__:1");
    const failure = { ok: false, error: { type: "cli_error", message: msg } };
    expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(failure);
    expect(runtimeLogs.map((line) => JSON.parse(line))).toEqual([failure]);
    expect(runtimeErrors).toEqual([]);
  });

  const validReplies = [{ ok: true }, { ok: true, warningCount: 0, extra: 1 }];
  it.each(validReplies)("accepts valid secrets.reload reply %j", async (reply) => {
    callGatewayFromCli.mockResolvedValue(reply);
    await runSecrets(["secrets", "reload"]);
    await runSecrets(["secrets", "reload", "--json"]);
    expect(runtimeLogs).toEqual(["Secrets reloaded.", JSON.stringify(reply, null, 2)]);
    expect(runtimeErrors).toEqual([]);
  });

  it.each([
    {
      name: "apply",
      prepare: async () => {
        await fs.rm(missingPlan, { force: true });
      },
      args: ["secrets", "apply", "--from", missingPlan, "--json"],
      exitCode: 1,
      message: `Secrets plan file not found: ${missingPlan}`,
    },
  ])("prints one JSON failure when $name fails", async (testCase) => {
    await testCase.prepare();

    await expect(runSecrets(testCase.args)).rejects.toThrow(`__exit__:${testCase.exitCode}`);

    expect(defaultRuntime.writeJson).toHaveBeenCalledTimes(1);
    expect(runtimeLogs).toHaveLength(1);
    expect(JSON.parse(runtimeLogs[0] ?? "")).toEqual({
      ok: false,
      error: { type: "cli_error", message: testCase.message },
    });
    expect(runtimeErrors).toHaveLength(0);
  });

  it("explains Gateway reload failures without duplicate doctor noise", async () => {
    callGatewayFromCli.mockRejectedValue(
      new Error(
        "gateway closed (1006 abnormal closure). Gateway target: ws://127.0.0.1:18789 Source: local loopback Config: /tmp/openclaw.json Bind: loopback Possible causes: - Gateway not yet ready. Run `openclaw doctor` for diagnostics.",
      ),
    );

    await expect(runSecrets(["secrets", "reload"])).rejects.toThrow("__exit__:1");

    expect(runtimeErrors.at(-1)).toContain(
      "Could not reload secrets because the Gateway did not respond: gateway closed (1006 abnormal closure).",
    );
    expect(runtimeErrors.at(-1)).toContain("openclaw gateway status --deep");
    expect(runtimeErrors.at(-1)).not.toContain("Gateway target:");
    expect(runtimeErrors.at(-1)).not.toContain("diagnostics..");
  });

  it("rethrows a typed configure failure instead of wrapping it in the generic remedy", async () => {
    const { ExpectedCliError } = await import("./expected-cli-error.js");
    const typed = new ExpectedCliError({
      message: "secrets configure requires an interactive terminal.",
      humanOutput: "Secrets configure is interactive and needs a terminal. Use a real command.",
      machineOutput: "secrets configure requires an interactive terminal.",
    });
    runSecretsConfigureInteractive.mockRejectedValue(typed);

    await expect(runSecrets(["secrets", "configure"])).rejects.toBe(typed);
    // The generic catch (which suggests a read-only `secrets audit`) must not run.
    expect(runtimeErrors.some((line) => line.includes("Secrets configure failed"))).toBe(false);
  });

  it("writes one audit report before exiting with the check code", async () => {
    const report = createAuditReport({ status: "findings", plaintextCount: 1 });
    runSecretsAudit.mockResolvedValue(report);
    resolveSecretsAuditExitCode.mockReturnValue(1);

    await expect(runSecrets(["secrets", "audit", "--check", "--json"])).rejects.toThrow(
      "__exit__:1",
    );
    expect(mockFirstObjectArg(runSecretsAudit).allowExec).toBe(false);
    const exitCodeCall = mockCall(resolveSecretsAuditExitCode);
    if (exitCodeCall[0] === undefined) {
      throw new Error("Expected secrets audit result for exit-code resolution");
    }
    expect(exitCodeCall[1]).toBe(true);
    expect(defaultRuntime.writeJson).toHaveBeenCalledTimes(1);
    expect(mockFirstObjectArg(defaultRuntime.writeJson)).toBe(report);
    expect(runtimeLogs).toHaveLength(1);
    expect(runtimeErrors).toHaveLength(0);
  });

  it("forwards --allow-exec to secrets audit", async () => {
    runSecretsAudit.mockResolvedValue(createAuditReport({ status: "clean", refsChecked: 1 }));
    resolveSecretsAuditExitCode.mockReturnValue(0);

    await runSecrets(["secrets", "audit", "--allow-exec"]);
    expect(mockFirstObjectArg(runSecretsAudit).allowExec).toBe(true);
  });

  it.each([
    ["configure", false],
    ["apply", false],
    ["dry-run", false],
    ["configure", true],
    ["apply", true],
  ] as const)(
    "prints %s warnings before completion without duplication (JSON=%s)",
    async (mode, json) => {
      const warning =
        'Auth profile "other-account" retains its plaintext credential. Add an explicit auth-profile target to migrate this account.';
      const applyOnlyWarning = "Additional apply warning.";
      const result = {
        ...createSecretsApplyResult({ mode: mode === "dry-run" ? "dry-run" : "write" }),
        warningCount: 4,
        warnings: [warning, applyOnlyWarning, warning, applyOnlyWarning],
      };
      const output = json ? runtimeErrors : runtimeLogs;
      runSecretsApply.mockImplementation(
        async ({
          write,
          onWarnings,
        }: Parameters<typeof import("../secrets/apply.js").runSecretsApply>[0]) => {
          if (write) {
            await onWarnings?.(result.warnings);
            expect(output).toContain(`- warning: ${applyOnlyWarning}`);
            expect(runtimeLogs.some((line) => line.startsWith("Secrets applied"))).toBe(false);
            expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
          }
          return result;
        },
      );
      if (mode === "configure") {
        const configured = createConfigureInteractiveResult();
        runSecretsConfigureInteractive.mockResolvedValue({
          ...configured,
          preflight: { ...configured.preflight, warningCount: 2, warnings: [warning, warning] },
        });
        await runSecrets(["secrets", "configure", "--apply", "--yes", ...(json ? ["--json"] : [])]);
      } else {
        await withPlanFile(async (planPath) => {
          await runSecrets([
            "secrets",
            "apply",
            "--from",
            planPath,
            ...(mode === "dry-run" ? ["--dry-run"] : []),
            ...(json ? ["--json"] : []),
          ]);
        });
      }
      expect(output.filter((line) => line === `- warning: ${warning}`)).toHaveLength(1);
      expect(output.filter((line) => line === `- warning: ${applyOnlyWarning}`)).toHaveLength(1);
      if (json) {
        expect(runtimeLogs).toHaveLength(1);
        expect(JSON.parse(runtimeLogs[0] ?? "")).toEqual(result);
      }
    },
  );

  it("shows the irreversibility warning before applying configured targets (#83883)", async () => {
    const configured = createConfigureInteractiveResult({
      changed: true,
      targets: [
        {
          type: "skills.entries.apiKey",
          path: "skills.entries.qa-secret-test.apiKey",
          pathSegments: ["skills", "entries", "qa-secret-test", "apiKey"],
          ref: { source: "env", provider: "default", id: "QA_SECRET_TEST_API_KEY" },
        },
      ],
    });
    runSecretsConfigureInteractive.mockResolvedValue(configured);
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    runSecretsApply.mockResolvedValue(createSecretsApplyResult({ mode: "write", changed: true }));

    await runSecrets(["secrets", "configure"]);

    expect(runSecretsConfigureInteractive).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[1]?.[0]).toMatchObject({
      message: expect.stringContaining("one-way"),
    });
    expect(runSecretsApply).toHaveBeenCalledExactlyOnceWith({
      plan: configured.plan,
      write: true,
      allowExec: false,
      onWarnings: expect.any(Function),
    });
    expect(runtimeLogs.at(-1)).toContain("Secrets applied");
  });

  it("cancels apply when the interactive irreversibility warning is declined (#83883)", async () => {
    runSecretsConfigureInteractive.mockResolvedValue(
      createConfigureInteractiveResult({ changed: true }),
    );
    confirm.mockResolvedValueOnce(true);
    confirm.mockResolvedValueOnce(false);

    await runSecrets(["secrets", "configure"]);

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(runSecretsApply).not.toHaveBeenCalled();
    expect(runtimeLogs.at(-1)).toContain("Apply cancelled");
  });

  it("forwards --agent to secrets configure", async () => {
    runSecretsConfigureInteractive.mockResolvedValue(createConfigureInteractiveResult());
    confirm.mockResolvedValue(false);

    await runSecrets(["secrets", "configure", "--agent", "ops"]);
    expectObjectFields(mockFirstObjectArg(runSecretsConfigureInteractive), {
      agentId: "ops",
      allowExecInPreflight: false,
    });
  });

  it("writes generated secrets plan files at the apply limit", async () => {
    const planPath = path.join(
      os.tmpdir(),
      `openclaw-secrets-configure-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
    );
    runSecretsConfigureInteractive.mockResolvedValue(
      createConfigureInteractiveResultWithPlanBytes(16 * 1024 * 1024),
    );
    confirm.mockResolvedValue(false);

    try {
      await runSecrets(["secrets", "configure", "--plan-out", planPath]);

      expect((await fs.stat(planPath)).size).toBe(16 * 1024 * 1024);
      expect(runtimeLogs).toContain(`Plan written to ${planPath}`);
      expect(runSecretsApply).not.toHaveBeenCalled();
    } finally {
      await fs.rm(planPath, { force: true });
    }
  });

  it("rejects generated secrets plan files that exceed the apply limit", async () => {
    const planPath = path.join(
      os.tmpdir(),
      `openclaw-secrets-configure-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
    );
    runSecretsConfigureInteractive.mockResolvedValue(
      createConfigureInteractiveResultWithPlanBytes(16 * 1024 * 1024 + 1),
    );

    try {
      await expect(runSecrets(["secrets", "configure", "--plan-out", planPath])).rejects.toThrow(
        "__exit__:1",
      );

      expect(runtimeErrors.at(-1)).toContain("Secrets plan exceeds 16777216 bytes");
      await expect(fs.access(planPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(confirm).not.toHaveBeenCalled();
      expect(runSecretsApply).not.toHaveBeenCalled();
    } finally {
      await fs.rm(planPath, { force: true });
    }
  });

  it.each([{ bytes: [0xff] }, { bytes: [0xe2, 0x82] }])(
    "rejects malformed UTF-8 secrets plans (%j)",
    async ({ bytes: bad }) => {
      runSecretsApply.mockResolvedValue(createSecretsApplyResult());
      await withPlanFile(async (planPath) => {
        const plan = {
          ...createManualSecretsPlan(),
          providerUpserts: { proof: { source: "file", path: "/tmp/SENTINEL.json", mode: "json" } },
        };
        const raw = JSON.stringify(plan);
        const at = raw.indexOf("SENTINEL");
        await fs.writeFile(
          planPath,
          Buffer.concat([
            Buffer.from(raw.slice(0, at)),
            Buffer.from(bad),
            Buffer.from(raw.slice(at + "SENTINEL".length)),
          ]),
        );
        await expect(runSecrets(["secrets", "apply", "--from", planPath])).rejects.toThrow(
          "__exit__:1",
        );
        expect(runtimeErrors.join("\n")).toContain("must be valid UTF-8");
        expect(runSecretsApply).not.toHaveBeenCalled();
      });
    },
  );

  it("preserves valid UTF-8 secrets plans with literal replacement characters", async () => {
    runSecretsApply.mockResolvedValue(createSecretsApplyResult());
    const plan = {
      ...createManualSecretsPlan(),
      providerUpserts: { proof: { source: "file", path: "/tmp/合法 � 😀.json", mode: "json" } },
    };
    await withPlanFile(
      async (planPath) => {
        await runSecrets(["secrets", "apply", "--from", planPath]);
        expect(runSecretsApply).toHaveBeenCalledExactlyOnceWith({
          plan,
          write: true,
          allowExec: false,
          onWarnings: expect.any(Function),
        });
      },
      JSON.stringify(plan) + "\r\n",
    );
  });

  it("identifies the invalid agent selector without blaming scrub options", async () => {
    const target = {
      type: "auth-profiles.api_key.key",
      path: "profiles.openai:manual.key",
      agentId: "main",
      ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
    };
    const targets = [target, { ...target, agentId: "客服" }];
    await withPlanFile(
      async (planPath) => {
        await expect(runSecrets(["secrets", "apply", "--from", planPath])).rejects.toThrow(
          "__exit__:1",
        );
        expect(runSecretsApply).not.toHaveBeenCalled();
        expect(runtimeErrors.at(-1)).toContain("targets[1].agentId");
        expect(runtimeErrors.at(-1)).not.toContain("scrub");
      },
      JSON.stringify({ ...createManualSecretsPlan(), targets }),
    );
  });

  it.each([
    { scrubEnv: false },
    { scrubAuthProfilesForProviderTargets: false },
    { options: { scrubEnv: "false" } },
  ])("rejects invalid scrub options before applying (%j)", async (options) => {
    await withPlanFile(
      async (planPath) => {
        await expect(runSecrets(["secrets", "apply", "--from", planPath])).rejects.toThrow(
          "__exit__:1",
        );
        expect(runSecretsApply).not.toHaveBeenCalled();
        expect(runtimeErrors.join("\n")).toContain("booleans inside plan.options");
      },
      JSON.stringify({ ...createManualSecretsPlan(), ...options }),
    );
  });

  it("rejects oversized secrets plan files before parsing", async () => {
    await withPlanFile(async (planPath) => {
      await fs.truncate(planPath, 16 * 1024 * 1024 + 1);
      await expect(
        runSecrets(["secrets", "apply", "--from", planPath, "--dry-run"]),
      ).rejects.toThrow("__exit__:1");

      expect(runSecretsApply).not.toHaveBeenCalled();
      expect(runtimeErrors.at(-1)).toContain("Secrets plan file exceeds 16777216 bytes");
    });
  });

  it.skipIf(process.platform === "win32")(
    "rejects FIFO secrets plan paths without blocking",
    async () => {
      runSecretsApply.mockResolvedValue(createSecretsApplyResult());
      await withPlanFile(async (planPath) => {
        await runSecrets(["secrets", "apply", "--from", planPath, "--dry-run"]);
      });
      runSecretsApply.mockReset();
      runtimeLogs.length = 0;
      runtimeErrors.length = 0;

      const tmpDir = tempDirs.make("openclaw-secrets-cli-fifo-");
      const fifoPath = path.join(tmpDir, "plan.json");
      await execFileAsync("mkfifo", [fifoPath]);

      let timedOut = false;
      let timeout: NodeJS.Timeout | undefined;
      const parse = runSecrets(["secrets", "apply", "--from", fifoPath, "--dry-run"]);

      try {
        await expect(
          Promise.race([
            parse,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => {
                timedOut = true;
                reject(new Error("Timed out waiting for FIFO plan rejection"));
              }, 1_000);
            }),
          ]),
        ).rejects.toThrow("__exit__:1");

        expect(runSecretsApply).not.toHaveBeenCalled();
        expect(runtimeErrors.at(-1)).toContain("Secrets plan path is not a regular file");
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
        if (timedOut) {
          const releaseWriter = execFileAsync("sh", ["-c", 'printf x > "$1"', "sh", fifoPath]);
          await Promise.allSettled([parse, releaseWriter]);
        }
      }
    },
  );

  it("forwards --allow-exec to secrets apply write mode", async () => {
    await withPlanFile(async (planPath) => {
      runSecretsApply.mockResolvedValue(createSecretsApplyResult({ mode: "write" }));

      await runSecrets(["secrets", "apply", "--from", planPath, "--allow-exec"]);
      expectObjectFields(mockFirstObjectArg(runSecretsApply), {
        write: true,
        allowExec: true,
      });
    });
  });

  it("shows a user-friendly error when the secrets plan file is malformed JSON", async () => {
    await withPlanFile(async (planPath) => {
      await expect(runSecrets(["secrets", "apply", "--from", planPath])).rejects.toThrow(
        "__exit__:1",
      );

      expect(runtimeErrors.at(-1)).toContain(`Malformed JSON in secrets plan file: ${planPath}`);
      expect(runSecretsApply).not.toHaveBeenCalled();
    }, "{invalid json");
  });

  it("treats --help as the required --from value", async () => {
    await expect(runSecrets(["secrets", "apply", "--from", "--help"])).rejects.toThrow(
      "__exit__:1",
    );

    expect(runtimeErrors.join("\n")).toContain("Secrets plan file not found: --help");
    expect(runSecretsApply).not.toHaveBeenCalled();
  });

  it("preserves causes for unrelated apply errors with a similar message", async () => {
    await withPlanFile(async (planPath) => {
      runSecretsApply.mockRejectedValueOnce(
        new Error("Secrets plan file not found during apply", {
          cause: new Error("provider diagnostic"),
        }),
      );

      await expect(runSecrets(["secrets", "apply", "--from", planPath])).rejects.toThrow(
        "__exit__:1",
      );

      expect(runtimeErrors.join("\n")).toContain(
        "Secrets plan file not found during apply | provider diagnostic",
      );
    });
  });

  it("does not print skipped-exec note when apply dry-run skippedExecRefs is zero", async () => {
    await withPlanFile(async (planPath) => {
      runSecretsApply.mockResolvedValue(createSecretsApplyResult({ resolvabilityComplete: false }));

      await runSecrets(["secrets", "apply", "--from", planPath, "--dry-run"]);
      const skippedExecNotes = runtimeLogs.filter((line) =>
        line.includes("Secrets apply dry-run note: skipped"),
      );
      expect(skippedExecNotes).toStrictEqual([]);
    });
  });

  it("does not print skipped-exec note when configure preflight skippedExecRefs is zero", async () => {
    runSecretsConfigureInteractive.mockResolvedValue(
      createConfigureInteractiveResult({ resolvabilityComplete: false }),
    );
    confirm.mockResolvedValue(false);

    await runSecrets(["secrets", "configure"]);
    const preflightSkippedExecNotes = runtimeLogs.filter((line) =>
      line.includes("Preflight note: skipped"),
    );
    expect(preflightSkippedExecNotes).toStrictEqual([]);
  });

  it("forwards --allow-exec to configure preflight and apply", async () => {
    runSecretsConfigureInteractive.mockResolvedValue(createConfigureInteractiveResult());
    runSecretsApply.mockResolvedValue(createSecretsApplyResult({ mode: "write" }));

    await runSecrets(["secrets", "configure", "--apply", "--yes", "--allow-exec"]);
    expect(mockFirstObjectArg(runSecretsConfigureInteractive).allowExecInPreflight).toBe(true);
    expectObjectFields(mockFirstObjectArg(runSecretsApply), {
      write: true,
      allowExec: true,
    });
  });
});
