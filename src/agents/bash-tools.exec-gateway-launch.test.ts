import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createTestApprovalManager } from "../gateway/exec-approval-manager.test-support.js";
import * as commandExplanation from "../infra/command-explainer/extract.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import * as controlGuard from "../infra/exec-control-command-guard.js";
import { mergeGatewayAgentCliPath } from "../infra/openclaw-cli-shim.js";
import type { ProcessExecutionSubjectV1 } from "../infra/process-exec-policy-types.js";
import type { PluginTrustedProcessExecPolicyRegistration } from "../plugins/host-hooks.js";
import { projectPluginContributions } from "../plugins/registry-contributions.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { revokePluginRecord } from "../plugins/registry-lifecycle.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { SpawnInput, TargetLaunch } from "../process/supervisor/types.js";
import { registerBundledLinuxProcessOwnerFixture } from "../test-utils/sealed-runtime-process-fixture.js";
import * as hostShared from "./bash-tools.exec-host-shared.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { createRunExit, runtimeManagedRun } from "./bash-tools.exec-runtime.test-support.js";
import type { ExecApprovalTransport } from "./exec-approval-transport.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const defaults = {
  host: "gateway",
  security: "full",
  ask: "off",
  bypassHostApprovalFloors: true,
} as const;
const config = {
  tools: {
    exec: {
      policies: [
        { plugin: "guard", policy: "review", role: "restrict" as const, requireExactBinding: true },
      ],
    },
  },
};

describe.skipIf(process.platform === "win32")("Gateway prepared launch", () => {
  const suiteDirs = useAutoCleanupTempDirTracker(afterAll);
  beforeAll(async () => {
    await registerBundledLinuxProcessOwnerFixture(suiteDirs.make("gateway-owner-"));
  });
  beforeEach(() => {
    vi.stubEnv("BASH_ENV", undefined);
    vi.stubEnv("ENV", undefined);
    vi.stubEnv("SHELL", "/bin/sh");
    const original = getActivePluginRegistry();
    return () => {
      vi.unstubAllEnvs();
      setActivePluginRegistry(original ?? createEmptyPluginRegistry());
    };
  });
  function register(
    evaluate: NonNullable<PluginTrustedProcessExecPolicyRegistration["evaluate"]>,
    observe?: PluginTrustedProcessExecPolicyRegistration["observe"],
  ) {
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "guard",
        source: "runtime",
        policy: { target: "process.exec", id: "review", description: "review", evaluate },
      },
    ];
    if (observe) {
      registry.trustedToolPolicies.push({
        pluginId: "guard",
        source: "runtime",
        policy: { target: "process.exec", id: "audit", description: "audit", observe },
      });
    }
    const owner = createPluginRecord({ id: "guard", source: "runtime" });
    registry.plugins.push(owner);
    setActivePluginRegistry(registry);
    return { registry, owner };
  }
  it("binds the actual shell, executable and script before dispatch and rejects changed inputs", async () => {
    const cwd = await realpath(tempDirs.make("gateway-launch-"));
    const script = path.join(cwd, "ready.sh");
    await writeFile(script, 'printf "%s:%s" "$OPENCLAW_SHELL" "${PATH%%:*}"');
    const evaluate = vi.fn(async (_subject: ProcessExecutionSubjectV1) => ({
      kind: "abstain" as const,
    }));
    register(evaluate);
    const shim = path.join(cwd, "cli-bin");
    const tool = createExecTool({
      ...defaults,
      cwd,
      config,
      pathPrepend: mergeGatewayAgentCliPath([shim]),
    });
    const digest = async (file: string) => ({
      path: await realpath(file),
      digest: `sha256:${sha256Hex(await readFile(file))}`,
    });
    const shell = await digest("/bin/sh");
    for (const [command, selected, expected, operand] of [
      ["/usr/bin/printf ready", "'/usr/bin/printf' ready", "ready", "/usr/bin/printf"],
      ["/bin/sh ready.sh", "'/bin/sh' ready.sh", `exec:${shim}`, script],
    ] as const) {
      const result = await tool.execute(command, { command });
      expect(result.details).toMatchObject({ status: "completed", aggregated: expected });
      expect(evaluate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          bindingLevel: "exact",
          cwd,
          process: { invocation: "shell", shell: "/bin/sh", command: selected },
          mutableFiles: expect.arrayContaining([shell, await digest(operand)]),
          riskSignals: expect.objectContaining({ hasScriptOperand: operand === script }),
          environment: expect.objectContaining({
            names: expect.arrayContaining([
              "OPENCLAW_SHELL",
              "OPENCLAW_EXEC_SCRIPT",
              "OPENCLAW_PREPEND_PATH",
            ]),
          }),
        }),
        expect.objectContaining({ requireExactBinding: true }),
      );
    }
    for (const key of ["BASH_ENV", "ENV"]) {
      vi.stubEnv(key, "/dev/null");
      const denied = await createExecTool({ ...defaults, cwd, config }).execute("startup", {
        command: "/bin/sh ready.sh",
      });
      expect(denied.details.status).toBe("failed");
      expect(JSON.stringify(denied)).toContain("exact command binding required (got dynamic)");
      vi.stubEnv(key, undefined);
    }
    evaluate.mockImplementationOnce(async () => {
      await writeFile(script, "printf updated");
      return { kind: "abstain" };
    });
    await expect(tool.execute("changed", { command: "/bin/sh ready.sh" })).rejects.toThrow(
      "approval script operand changed before execution",
    );
    const pipeline = { command: "printf ready | cat" };
    for (const request of [pipeline, { command: "/usr/bin/printf ready", pty: true }]) {
      const denied = await tool.execute("unbound", request);
      expect(JSON.stringify(denied)).toContain("exact command binding required");
    }
    expect(evaluate).toHaveBeenCalledTimes(3);
    const normal = await createExecTool({ ...defaults, cwd }).execute("normal", pipeline);
    expect(normal.details).toMatchObject({ status: "completed", aggregated: "ready" });
  });

  function timeoutRun(input: SpawnInput, status: TargetLaunch) {
    input.onTargetLaunch?.(status);
    return {
      ...runtimeManagedRun(input),
      wait: async () =>
        createRunExit({ reason: "overall-timeout", exitCode: null, timedOut: true }),
    };
  }

  const observer = { plugin: "guard", policy: "audit", role: "observe" } as const;
  it("reports exact dry-run eligibility without changing dispatch or waiting on the observer", async () => {
    vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "0");
    const cwd = await realpath(tempDirs.make("gateway-observe-"));
    await writeFile(path.join(cwd, "ready.sh"), "printf ready");
    const command = "/bin/sh ready.sh";
    const evaluate = vi.fn(() => ({ kind: "abstain" as const }));
    const release = Promise.withResolvers<void>();
    const events: unknown[] = [];
    register(evaluate, async (event) => {
      events.push([event.stage, event.decision, event.bindingLevel]);
      await release.promise;
    });
    using spawn = vi.spyOn(getProcessSupervisor(), "spawn");
    try {
      for (const policies of [[observer], [...config.tools.exec.policies, observer]]) {
        const tool = createExecTool({
          ...defaults,
          cwd,
          config: { tools: { exec: { policies } } },
        });
        const result = await tool.execute("eligible", { command });
        expect(result.details).toMatchObject({ status: "completed", aggregated: "ready" });
        expect(spawn).toHaveBeenCalledOnce();
        const restricted = policies.length === 2;
        expect(spawn.mock.calls[0]?.[0].env?.OPENCLAW_EXEC_SCRIPT).toBe(
          restricted ? "'/bin/sh' ready.sh" : command,
        );
        expect(evaluate).toHaveBeenCalledTimes(restricted ? 1 : 0);
        await vi.waitFor(() => expect(events).toEqual([["final", "allow", "exact"]]));
        events.length = 0;
        spawn.mockClear();
      }
    } finally {
      release.resolve();
    }
  });

  it.each([
    ["not-started", "deny", "run-aborted"],
    ["unconfirmed", "deny", "launch-unconfirmed"],
    ["admitted", "allow", undefined],
  ] as const)(
    "audits a direct %s launch independently of the timeout result",
    async (status, decision, reasonCode) => {
      const events: unknown[] = [];
      register(
        () => ({ kind: "abstain" }),
        (event) => {
          events.push([event.stage, event.decision, event.reasonCode]);
        },
      );
      using spawn = vi
        .spyOn(getProcessSupervisor(), "spawn")
        .mockImplementationOnce(async (input) => timeoutRun(input, status));
      const tool = createExecTool({
        ...defaults,
        cwd: tempDirs.make("direct-"),
        config: { tools: { exec: { policies: [observer] } } },
      });
      const result = await tool.execute("direct", { command: "printf ready" });
      expect(result.details).toMatchObject({ timedOut: true, exitReason: "overall-timeout" });
      expect(spawn).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(events).toEqual([["final", decision, reasonCode]]));
    },
  );

  it("audits only intentional Gateway inspection refusals before policy, approval or dispatch", async () => {
    const observe = vi.fn();
    const evaluate = vi.fn(() => ({ kind: "abstain" as const }));
    register(evaluate, observe);
    const request = vi.fn();
    const admitShellCall = vi.fn();
    using spawn = vi.spyOn(getProcessSupervisor(), "spawn");
    const tool = createExecTool({
      ...defaults,
      cwd: tempDirs.make("inspect-"),
      admitShellCall,
      createApprovalTransport: () => ({
        observeToolAttempts: false,
        bindExecution: vi.fn(),
        assertExecution: vi.fn(),
        review: vi.fn(),
        request,
        waitDecision: vi.fn(),
      }),
      config: { tools: { exec: { policies: [...config.tools.exec.policies, observer] } } },
    });
    const failure = new Error("inspection interrupted");
    using guard = vi
      .spyOn(controlGuard, "rejectUnsafeExecControlShellCommand")
      .mockRejectedValueOnce(failure);
    await expect(tool.execute("error", { command: "printf ready" })).rejects.toBe(failure);
    expect(guard).toHaveBeenCalledOnce();
    using parser = vi
      .spyOn(commandExplanation, "explainShellCommand")
      .mockRejectedValueOnce(new Error("parser unavailable"));
    await expect(tool.execute("refusal", { command: "printf ready" })).rejects.toThrow(
      "Bash command parser failed",
    );
    expect(parser).toHaveBeenCalled();
    await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
    expect(observe.mock.calls[0]?.[0]).toMatchObject({
      stage: "final",
      decision: "deny",
      reasonCode: "host-denied",
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(admitShellCall).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  for (const detached of [false, true]) {
    for (const scenario of [
      "dispatches the prepared launch",
      "times out before admission",
      "times out after admission",
      "stops a changed script",
      "keeps the retained owner",
      "rejects a revoked owner",
    ] as const) {
      it(`${detached ? "detached" : "blocking"} approval ${scenario}`, async (context) => {
        const cwd = await realpath(tempDirs.make("gateway-approval-"));
        const command = "/bin/sh ready.sh";
        const script = path.join(cwd, "ready.sh");
        await writeFile(script, 'printf "dispatch:%s" "$OPENCLAW_SHELL"');
        const manager = createTestApprovalManager(context);
        const waiting = Promise.withResolvers<string>();
        const delivery = Promise.withResolvers<string>();
        const followup = vi
          .spyOn(hostShared, "sendExecApprovalFollowupResult")
          .mockImplementation(async (_, text) => delivery.resolve(text));
        const spawn = vi.spyOn(getProcessSupervisor(), "spawn");
        context.onTestFinished(() => {
          spawn.mockRestore();
          followup.mockRestore();
        });
        const subjects: ProcessExecutionSubjectV1[] = [];
        const final = Promise.withResolvers<void>();
        const decisions: [string, number][] = [];
        const { registry, owner } = register(
          async (subject) => {
            subjects.push(subject);
            return { kind: "ask" };
          },
          (event) => {
            decisions.push([event.decision, spawn.mock.calls.length]);
            if (event.stage === "final") {
              final.resolve();
            }
          },
        );
        const transport: ExecApprovalTransport = {
          observeToolAttempts: false,
          bindExecution: vi.fn(),
          assertExecution: vi.fn(),
          review: vi.fn(),
          request: async ({ id }) => {
            const record = manager.create({ command }, 60000, id);
            await manager.register(record, 60000);
            return { id, expiresAtMs: record.expiresAtMs, hasAlternateDeliveryRoute: true };
          },
          waitDecision: async ({ id }) => {
            const decision = manager.awaitDecision(id);
            if (!decision) {
              throw new Error("approval not registered");
            }
            waiting.resolve(id);
            const resolved = await decision;
            if (resolved === "allow-once" && !(await manager.consumeAllowOnce(id))) {
              throw new Error("approval not consumed");
            }
            return { decision: resolved };
          },
        };
        const tool = createExecTool({
          ...defaults,
          cwd,
          config: {
            tools: {
              exec: {
                policies: [...config.tools.exec.policies, observer],
              },
            },
          },
          createApprovalTransport: () => transport,
          approvalFollowupMode: detached ? "direct" : undefined,
        });
        const pending = tool.execute("delayed", { command });
        if (detached) {
          expect((await pending).details.status).toBe("approval-pending");
        } else {
          await Promise.race([
            waiting.promise,
            pending.then(({ details }) => {
              throw new Error(`Execution ended before approval: ${details.status}`);
            }),
          ]);
        }
        const id = await waiting.promise;
        expect(spawn).not.toHaveBeenCalled();
        expect(subjects).toHaveLength(1);
        const [subject] = subjects;
        assert.isDefined(subject);
        expect(subject.bindingLevel).toBe("exact");
        const changed = scenario === "stops a changed script";
        const revoked = scenario === "rejects a revoked owner";
        if (changed) {
          await writeFile(script, "printf updated");
        } else if (revoked) {
          revokePluginRecord(registry, owner);
        } else if (scenario === "keeps the retained owner") {
          const next = createEmptyPluginRegistry();
          next.plugins.push(owner, createPluginRecord({ id: "sibling" }));
          projectPluginContributions(registry, owner, next);
          setActivePluginRegistry(next);
        }
        const prelaunch = scenario === "times out before admission";
        const timedOut = prelaunch || scenario === "times out after admission";
        if (timedOut) {
          spawn.mockImplementationOnce(async (input) =>
            timeoutRun(input, prelaunch ? "not-started" : "admitted"),
          );
        }
        expect(await manager.resolve(id, "allow-once", "operator")).toBe(true);
        const result = detached ? await delivery.promise : (await pending).details;
        await final.promise;
        expect(subjects).toHaveLength(1);
        expect(decisions).toEqual([
          ["ask", 0],
          changed || revoked ? ["deny", 0] : [prelaunch ? "deny" : "allow", 1],
        ]);
        if (timedOut) {
          expect(spawn).toHaveBeenCalledOnce();
          if (detached) {
            expect(result).toContain(", timeout)");
          } else {
            expect(result).toMatchObject({ timedOut: true, exitReason: "overall-timeout" });
          }
          return;
        }
        if (changed || revoked) {
          expect(JSON.stringify(result)).toContain(
            revoked ? "selected process policy" : "operand changed before execution",
          );
          expect(spawn).not.toHaveBeenCalled();
          return;
        }
        if (detached) {
          expect(result).toContain("dispatch:exec");
        } else {
          expect(result).toMatchObject({ status: "completed", aggregated: "dispatch:exec" });
        }
        expect(spawn).toHaveBeenCalledTimes(1);
        const [call] = spawn.mock.calls;
        assert.isDefined(call);
        const [input] = call;
        expect(input).toMatchObject({
          mode: "child",
          cwd,
          argv: ["/bin/sh", "-c", expect.any(String)],
        });
        const selected = "'/bin/sh' ready.sh";
        expect(subject.process).toEqual({
          invocation: "shell",
          shell: "/bin/sh",
          command: selected,
        });
        expect(input.env?.OPENCLAW_EXEC_SCRIPT).toBe(selected);
        const hash = createHash("sha256");
        for (const key of Object.keys(input.env ?? {}).toSorted()) {
          hash.update(`${key}\0${input.env?.[key]}\0`);
        }
        expect(subject.environment.valuesDigest).toBe(`sha256:${hash.digest("hex")}`);
      });
    }
  }
});
