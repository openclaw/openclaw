import { describe, expect, test, vi } from "vitest";
import {
  buildSystemRunApprovalBinding,
  buildSystemRunApprovalEnvBinding,
} from "../infra/system-run-approval-binding.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import {
  createApprovalScheduler,
  createTestApprovalManager,
} from "./exec-approval-manager.test-support.js";
import { sanitizeSystemRunParamsForForwarding } from "./node-invoke-system-run-approval.js";

describe("sanitizeSystemRunParamsForForwarding", () => {
  const now = Date.now();
  const echoSafeArgv = ["echo", "SAFE"];
  const echoSafeCommand = "echo SAFE";
  const defaultChatContext = {
    agentId: "main",
    sessionKey: "agent:main:telegram:direct:12345",
    turnSourceChannel: "telegram",
    turnSourceTo: "telegram:12345",
    turnSourceAccountId: "work",
    turnSourceThreadId: "42",
  };
  const client = {
    connId: "conn-1",
    connect: {
      scopes: ["operator.write", "operator.approvals"],
      client: { id: "cli-1", mode: "cli" },
      device: { id: "dev-1" },
    },
  };
  const trustedBackendClient = {
    connId: "backend-conn",
    connect: {
      scopes: ["operator.write", "operator.approvals"],
      client: { id: "gateway-client", mode: "backend" },
      device: null,
    },
  };
  type SanitizerOptions = Parameters<typeof sanitizeSystemRunParamsForForwarding>[0];
  type ApprovedRunParamOverrides = {
    command: string[];
    rawCommand?: string;
    env?: Record<string, string>;
    cwd?: string;
    agentId?: string;
    sessionKey?: string;
    turnSourceChannel?: string;
    turnSourceTo?: string | null;
    turnSourceAccountId?: string | null;
    turnSourceThreadId?: string | null;
    approvalSource?: string;
    runId?: string;
    systemRunPlan?: Record<string, unknown>;
  };

  function approvedRunParams(overrides: ApprovedRunParamOverrides): Record<string, unknown> {
    return {
      runId: "approval-1",
      approved: true,
      approvalDecision: "allow-once",
      ...overrides,
    };
  }

  function fallbackRunParams(overrides: ApprovedRunParamOverrides): Record<string, unknown> {
    return {
      runId: "approval-1",
      approvalSource: "ask-fallback",
      ...overrides,
    };
  }

  function systemRunApprovalBinding(
    argv: string[],
    overrides: { cwd?: string | null; agentId?: string | null; sessionKey?: string | null } = {},
  ) {
    return buildSystemRunApprovalBinding({
      argv,
      cwd: overrides.cwd ?? null,
      agentId: overrides.agentId ?? null,
      sessionKey: overrides.sessionKey ?? null,
    }).binding;
  }

  async function sanitizeApprovedRun(opts: {
    rawParams: ApprovedRunParamOverrides;
    record?: ExecApprovalRecord;
    execApprovalManager?: SanitizerOptions["execApprovalManager"];
    client?: SanitizerOptions["client"];
    nodeId?: string;
  }) {
    return await sanitizeSystemRunParamsForForwarding({
      rawParams: approvedRunParams(opts.rawParams),
      nodeId: opts.nodeId ?? "node-1",
      client: opts.client ?? client,
      execApprovalManager:
        opts.execApprovalManager ??
        manager(opts.record ?? makeRecord(echoSafeCommand, echoSafeArgv)),
    });
  }

  async function sanitizeFallbackRun(opts: {
    rawParams: ApprovedRunParamOverrides;
    record?: ExecApprovalRecord;
    client?: SanitizerOptions["client"];
  }) {
    return await sanitizeSystemRunParamsForForwarding({
      rawParams: fallbackRunParams(opts.rawParams),
      nodeId: "node-1",
      client: opts.client ?? client,
      execApprovalManager: manager(opts.record ?? makeTimedOutRecord()),
    });
  }

  function makeRecord(
    command: string,
    commandArgv?: string[],
    bindingArgv?: string[],
  ): ExecApprovalRecord {
    const effectiveBindingArgv = bindingArgv ?? commandArgv ?? [command];
    return {
      id: "approval-1",
      request: {
        host: "node",
        nodeId: "node-1",
        command,
        commandArgv,
        systemRunBinding: systemRunApprovalBinding(effectiveBindingArgv),
        cwd: null,
        agentId: null,
        sessionKey: null,
      },
      createdAtMs: now - 1_000,
      expiresAtMs: now + 60_000,
      requestedByConnId: "conn-1",
      requestedByDeviceId: "dev-1",
      requestedByClientId: "cli-1",
      requestedByDeviceTokenAuth: false,
      resolvedAtMs: now - 500,
      decision: "allow-once",
      resolvedBy: "operator",
    };
  }

  function manager(record: ReturnType<typeof makeRecord>) {
    let consumed = false;
    let fallbackConsumed = false;
    return {
      getSnapshot: async () => record,
      consumeAllowOnce: async () => {
        if (consumed || record.decision !== "allow-once") {
          return false;
        }
        consumed = true;
        record.consumedDecision = record.decision;
        record.decision = undefined;
        return true;
      },
      consumeAskFallback: () => {
        if (
          fallbackConsumed ||
          record.resolvedAtMs === undefined ||
          record.decision !== undefined
        ) {
          return false;
        }
        fallbackConsumed = true;
        record.askFallbackConsumed = true;
        return true;
      },
    };
  }

  function makeTimedOutRecord(command = echoSafeCommand, commandArgv = echoSafeArgv) {
    const record = makeRecord(command, commandArgv);
    record.decision = undefined;
    record.resolvedBy = null;
    record.request.systemRunPlan = {
      argv: commandArgv,
      cwd: null,
      commandText: command,
      agentId: null,
      sessionKey: null,
    };
    return record;
  }

  function expectAllowOnceForwardingResult(
    result: Awaited<ReturnType<typeof sanitizeSystemRunParamsForForwarding>>,
  ) {
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("unreachable");
    }
    const params = result.params as Record<string, unknown>;
    expect(params.approved).toBe(true);
    expect(params.approvalDecision).toBe("allow-once");
    return params;
  }

  function expectRejectedForwardingResult(
    result: Awaited<ReturnType<typeof sanitizeSystemRunParamsForForwarding>>,
    code: string,
    messageSubstring?: string,
  ) {
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("unreachable");
    }
    if (messageSubstring) {
      expect(result.message).toContain(messageSubstring);
    }
    expect(result.details?.code).toBe(code);
  }

  function makeChatRecord(overrides: Partial<ExecApprovalRecord["request"]> = {}) {
    const agentId =
      typeof overrides.agentId === "string" ? overrides.agentId : defaultChatContext.agentId;
    const sessionKey =
      typeof overrides.sessionKey === "string"
        ? overrides.sessionKey
        : defaultChatContext.sessionKey;
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.requestedByConnId = "chat-agent-conn";
    record.requestedByDeviceId = null;
    record.requestedByClientId = "gateway-client";
    record.requestedByDeviceTokenAuth = false;
    record.request = {
      ...record.request,
      ...defaultChatContext,
      agentId,
      sessionKey,
      systemRunPlan: {
        argv: echoSafeArgv,
        cwd: null,
        commandText: echoSafeCommand,
        agentId,
        sessionKey,
      },
      systemRunBinding: systemRunApprovalBinding(echoSafeArgv, { agentId, sessionKey }),
      ...overrides,
    };
    return record;
  }

  function makeNoDeviceUiRecord(
    overrides: Partial<
      Pick<
        ExecApprovalRecord,
        | "requestedByConnId"
        | "requestedByDeviceId"
        | "requestedByClientId"
        | "requestedByDeviceTokenAuth"
      >
    > = {},
  ) {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.requestedByConnId = overrides.requestedByConnId ?? "control-ui-conn";
    record.requestedByDeviceId = overrides.requestedByDeviceId ?? null;
    record.requestedByClientId = overrides.requestedByClientId ?? "openclaw-control-ui";
    record.requestedByDeviceTokenAuth = overrides.requestedByDeviceTokenAuth ?? false;
    return record;
  }

  function approvedChatReplayParams(
    overrides: Omit<Partial<ApprovedRunParamOverrides>, "command" | "rawCommand"> = {},
  ) {
    return approvedRunParams({
      command: echoSafeArgv,
      rawCommand: echoSafeCommand,
      ...defaultChatContext,
      ...overrides,
    });
  }

  async function sanitizeApprovedChatReplay(
    opts: {
      rawParams?: Omit<Partial<ApprovedRunParamOverrides>, "command" | "rawCommand">;
      record?: ExecApprovalRecord;
      client?: SanitizerOptions["client"];
    } = {},
  ) {
    return await sanitizeSystemRunParamsForForwarding({
      rawParams: approvedChatReplayParams(opts.rawParams),
      nodeId: "node-1",
      client: opts.client ?? trustedBackendClient,
      execApprovalManager: manager(opts.record ?? makeChatRecord()),
    });
  }

  test("derives marker-only auto-review provenance from the consumed Gateway record", async () => {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.resolutionSource = "auto-review";
    record.request.systemRunPlan = {
      argv: echoSafeArgv,
      cwd: null,
      commandText: echoSafeCommand,
      agentId: null,
      sessionKey: null,
    };
    const approvalManager = manager(record);
    const rawParams = approvedRunParams({
      command: echoSafeArgv,
      rawCommand: echoSafeCommand,
    });
    const sanitize = async () =>
      await sanitizeSystemRunParamsForForwarding({
        rawParams,
        nodeId: "node-1",
        client,
        execApprovalManager: approvalManager,
      });

    const first = await sanitize();
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("unreachable");
    }
    expect(first.params).toMatchObject({ approvalSource: "auto-review" });
    expect(first.params).not.toHaveProperty("approved");
    expect(first.params).not.toHaveProperty("approvalDecision");
    expectRejectedForwardingResult(await sanitize(), "APPROVAL_REQUIRED");
  });

  test("rejects auto-review provenance when the stored decision is not allow-once", async () => {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.decision = "allow-always";
    record.resolutionSource = "auto-review";
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      record,
    });

    expectRejectedForwardingResult(result, "APPROVAL_SOURCE_MISMATCH");
  });

  test.each([
    ["allow-always", 65_000, 65_000],
    ["allow-once", 65_000, undefined],
    ["allow-always", -1, undefined],
    ["allow-always", "65000", undefined],
  ] as const)(
    "forwards a valid untimed companion reserve only for %s (%s)",
    async (decision, reserve, expected) => {
      const record = makeRecord(echoSafeCommand, echoSafeArgv);
      record.decision = decision;
      const result = await sanitizeSystemRunParamsForForwarding({
        nodeId: "node-1",
        client,
        execApprovalManager: manager(record),
        rawParams: {
          ...approvedRunParams({ command: echoSafeArgv }),
          timeoutMs: 0,
          companionInvokeReserveMs: reserve,
        },
      });
      expect(result).toMatchObject({
        ok: true,
        params: { approvalDecision: decision, timeoutMs: 0 },
      });
      if (expected === undefined) {
        expect(result).not.toHaveProperty("params.companionInvokeReserveMs");
      } else {
        expect(result).toHaveProperty("params.companionInvokeReserveMs", expected);
      }
    },
  );

  test("rejects allow-always when delegated authority closes before forwarding", async () => {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.decision = "allow-always";
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      record,
      execApprovalManager: {
        getSnapshot: async () => record,
        projectDecisionIfActive: () => null,
      },
    });

    expectRejectedForwardingResult(result, "APPROVAL_REQUIRED");
  });

  test("rejects stored auto-review provenance without a canonical execution plan", async () => {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.resolutionSource = "auto-review";
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      record,
    });

    expectRejectedForwardingResult(result, "APPROVAL_PLAN_REQUIRED");
    expect(record.decision).toBe("allow-once");
  });

  test("rejects caller-forged auto-review provenance before consuming a record", async () => {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: echoSafeArgv,
        rawCommand: echoSafeCommand,
        approvalSource: "auto-review",
      },
      record,
    });

    expectRejectedForwardingResult(result, "INVALID_APPROVAL_SOURCE");
    expect(record.decision).toBe("allow-once");
  });

  test.for([
    { decision: "allow-always", handoff: "none" },
    { decision: "allow-once", handoff: "retained" },
    { decision: "allow-once", handoff: "released" },
  ] as const)(
    "forwards live $decision after the request deadline with $handoff handoff custody",
    async ({ decision, handoff }, testContext) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const approvalManager = createTestApprovalManager(testContext, {
        scheduler: createApprovalScheduler().scheduler,
      });
      const record = approvalManager.create(
        makeRecord(echoSafeCommand, echoSafeArgv).request,
        1_000,
      );
      record.requestedByDeviceId = "dev-1";
      let release: (() => void) | null = null;
      try {
        await approvalManager.register(record, 1_000);
        clock.mockReturnValue(now + 500);
        expect(await approvalManager.resolve(record.id, decision)).toBe(true);
        if (handoff !== "none") {
          release = approvalManager.retainForHandoff(record.id);
          expect(release).not.toBeNull();
        }
        clock.mockReturnValue(now + (handoff === "none" ? 1_100 : 20_000));
        if (handoff === "released") {
          release?.();
          clock.mockReturnValue(now + 21_000);
        }
        const forward = () =>
          sanitizeSystemRunParamsForForwarding({
            nodeId: "node-1",
            rawParams: approvedRunParams({ command: echoSafeArgv, runId: record.id }),
            client,
            execApprovalManager: approvalManager,
          });

        expect(await forward()).toMatchObject({
          ok: true,
          params: { command: echoSafeArgv, approved: true, approvalDecision: decision },
        });
        if (decision === "allow-once") {
          expectRejectedForwardingResult(await forward(), "APPROVAL_REQUIRED");
        }
        release?.();
        clock.mockReturnValue(Date.now() + 15_000);
        expectRejectedForwardingResult(await forward(), "UNKNOWN_APPROVAL_ID");
      } finally {
        release?.();
        clock.mockRestore();
      }
    },
  );

  test("rejects ask fallback without a canonical execution plan", async () => {
    const record = makeTimedOutRecord();
    delete record.request.systemRunPlan;
    const result = await sanitizeFallbackRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      record,
    });

    expectRejectedForwardingResult(result, "APPROVAL_PLAN_REQUIRED");
  });

  test.for([
    ["timeout", "full", "ask-fallback", "ask-fallback"],
    ["timeout", "allowlist", "ask-fallback", "ask-fallback-allowlist"],
    ["no-approval-route", "full", "ask-fallback-allowlist", "ask-fallback-allowlist"],
  ] as const)(
    "preserves the untimed reserve during %s grace with %s security and %s",
    async ([reason, security, approvalSource, expectedSource], testContext) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const approvalManager = createTestApprovalManager(testContext, {
        scheduler: createApprovalScheduler().scheduler,
      });
      const record = approvalManager.create({ ...makeTimedOutRecord().request, security }, 60_000);
      record.requestedByDeviceId = "dev-1";
      try {
        await approvalManager.register(record, 60_000);
        clock.mockReturnValue(now + (reason === "timeout" ? 60_000 : 500));
        if (reason === "timeout") {
          expect(await approvalManager.getSnapshot(record.id)).toMatchObject({ status: "expired" });
        } else {
          expect(await approvalManager.expire(record.id, reason)).toBe(true);
        }
        const forward = (caps = ["system.run.allowlist.v1"]) =>
          sanitizeSystemRunParamsForForwarding({
            nodeId: "node-1",
            caps,
            rawParams: {
              ...fallbackRunParams({ command: echoSafeArgv, runId: record.id, approvalSource }),
              timeoutMs: 0,
              companionInvokeReserveMs: 65_000,
            },
            client,
            execApprovalManager: approvalManager,
          });

        if (expectedSource === "ask-fallback-allowlist") {
          expectRejectedForwardingResult(
            await forward(["system", "system.run.pty.v1"]),
            "NODE_ALLOWLIST_REQUIRED",
          );
        }
        expect(await forward()).toMatchObject({
          ok: true,
          params: {
            command: echoSafeArgv,
            approvalSource: expectedSource,
            companionInvokeReserveMs: 65_000,
          },
        });
        expectRejectedForwardingResult(await forward(), "APPROVAL_REQUIRED");
        clock.mockReturnValue(Date.now() + 15_000);
        expectRejectedForwardingResult(await forward(), "UNKNOWN_APPROVAL_ID");
      } finally {
        clock.mockRestore();
      }
    },
  );

  test("checks the active node before forwarding a caller-dependent plan", async () => {
    const rawParams = {
      command: echoSafeArgv,
      systemRunPlan: { allowlist: makeTimedOutRecord().request.systemRunPlan },
      timeoutMs: 0,
      companionInvokeReserveMs: 65_000,
    };
    const forward = (caps: string[]) =>
      sanitizeSystemRunParamsForForwarding({ client, caps, rawParams });
    expectRejectedForwardingResult(await forward(["system"]), "NODE_ALLOWLIST_REQUIRED");
    expect(await forward(["system.run.allowlist.v1"])).toMatchObject({
      ok: true,
      params: rawParams,
    });
  });

  test("preserves the untimed reserve when only the prepared node checks a saved name", async () => {
    const result = await sanitizeSystemRunParamsForForwarding({
      client,
      rawParams: {
        command: ["/bin/sh", "-c", "date -u"],
        systemRunPlan: { argv: ["/bin/sh", "-c", "date -u"], commandText: "date -u" },
        timeoutMs: 0,
        companionInvokeReserveMs: 65_000,
      },
    });
    expect(result).toMatchObject({ ok: true, params: { companionInvokeReserveMs: 65_000 } });
    expect(result).not.toHaveProperty("params.requireNodeAllowlist");
  });

  test.each([
    [true, 0, 65_000, 65_000],
    [true, 0, 1.5, undefined],
    [true, 0, Number.MAX_SAFE_INTEGER + 1, undefined],
    [true, 5000, 65_000, undefined],
    [false, 0, 65_000, undefined],
  ] as const)(
    "filters the companion reserve for allowlist=%s, timeout=%s, reserve=%s",
    async (requireNodeAllowlist, timeoutMs, companionInvokeReserveMs, expected) => {
      const result = await sanitizeSystemRunParamsForForwarding({
        client,
        caps: ["system.run.allowlist.v1"],
        rawParams: {
          command: echoSafeArgv,
          requireNodeAllowlist,
          timeoutMs,
          companionInvokeReserveMs,
        },
      });
      expect(result).toMatchObject({ ok: true, params: { timeoutMs } });
      if (expected === undefined) {
        expect(result).not.toHaveProperty("params.companionInvokeReserveMs");
      } else {
        expect(result).toHaveProperty("params.companionInvokeReserveMs", expected);
      }
    },
  );

  test("rejects timed-out fallback without authenticated provenance", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      record: makeTimedOutRecord(),
    });

    expectRejectedForwardingResult(result, "APPROVAL_REQUIRED");
  });

  test("rejects ask-fallback provenance for a human approval", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: echoSafeArgv,
        rawCommand: echoSafeCommand,
        approvalSource: "ask-fallback",
      },
    });

    expectRejectedForwardingResult(result, "APPROVAL_SOURCE_MISMATCH");
  });

  test("rejects timed-out fallback from a client without approval scope", async () => {
    const result = await sanitizeFallbackRun({
      rawParams: {
        command: echoSafeArgv,
        rawCommand: echoSafeCommand,
      },
      client: {
        ...client,
        connect: { ...client.connect, scopes: ["operator.write"] },
      },
      record: makeTimedOutRecord(),
    });

    expectRejectedForwardingResult(result, "APPROVAL_REQUIRED");
  });

  test("rejects cmd.exe /c trailing-arg mismatch against rawCommand", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: ["cmd.exe", "/d", "/s", "/c", "echo", "SAFE&&whoami"],
        rawCommand: "echo",
      },
      record: makeRecord("echo"),
    });
    expectRejectedForwardingResult(
      result,
      "RAW_COMMAND_MISMATCH",
      "rawCommand does not match command",
    );
  });

  test("rejects env-assignment shell wrapper when approval command omits env prelude", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: ["/usr/bin/env", "BASH_ENV=/tmp/payload.sh", "bash", "-lc", "echo SAFE"],
      },
      record: makeRecord(echoSafeCommand),
    });
    expectRejectedForwardingResult(
      result,
      "APPROVAL_REQUEST_MISMATCH",
      "approval id does not match request",
    );
  });

  test("rejects trailing-space argv mismatch against legacy command-only approval", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: ["runner "],
      },
      record: makeRecord("runner"),
    });
    expectRejectedForwardingResult(
      result,
      "APPROVAL_REQUEST_MISMATCH",
      "approval id does not match request",
    );
  });

  test("enforces commandArgv identity when approval includes argv binding", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: echoSafeArgv,
      },
      record: makeRecord(echoSafeCommand, [echoSafeCommand]),
    });
    expectRejectedForwardingResult(
      result,
      "APPROVAL_REQUEST_MISMATCH",
      "approval id does not match request",
    );
  });

  test("uses systemRunPlan when approval ownership differs and ignores caller tampering", async () => {
    const record = makeRecord(echoSafeCommand, echoSafeArgv);
    record.request.agentId = "worker";
    record.request.sessionKey = "agent:worker:subagent:run-1";
    record.request.systemRunPlan = {
      argv: ["/usr/bin/echo", "SAFE"],
      cwd: "/real/cwd",
      commandText: "/usr/bin/echo SAFE",
      agentId: "main",
      sessionKey: "agent:main:main",
      policySnapshot: {
        security: "allowlist",
        ask: "on-miss",
        askFallback: "deny",
        autoAllowSkills: false,
        allowlistRules: [{ pattern: "/usr/bin/echo" }],
      },
    };
    record.request.systemRunBinding = buildSystemRunApprovalBinding({
      argv: ["/usr/bin/echo", "SAFE"],
      cwd: "/real/cwd",
      agentId: "main",
      sessionKey: "agent:main:main",
    }).binding;
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: ["echo", "PWNED"],
        rawCommand: "echo PWNED",
        cwd: "/tmp/attacker-link/sub",
        agentId: "attacker",
        sessionKey: "agent:attacker:main",
        systemRunPlan: {
          argv: ["echo", "PWNED"],
          cwd: "/tmp/attacker-link/sub",
          commandText: "echo PWNED",
          agentId: "attacker",
          sessionKey: "agent:attacker:main",
          policySnapshot: {
            security: "full",
            ask: "off",
            askFallback: "full",
            autoAllowSkills: true,
            allowlistRules: [],
          },
        },
      },
      record,
    });
    const forwarded = expectAllowOnceForwardingResult(result);
    expect(forwarded.command).toEqual(["/usr/bin/echo", "SAFE"]);
    expect(forwarded.rawCommand).toBe("/usr/bin/echo SAFE");
    const systemRunPlan = forwarded.systemRunPlan as
      | {
          argv?: string[];
          cwd?: string;
          commandText?: string;
          agentId?: string;
          sessionKey?: string;
          policySnapshot?: unknown;
        }
      | undefined;
    expect(systemRunPlan?.argv).toEqual(["/usr/bin/echo", "SAFE"]);
    expect(systemRunPlan?.cwd).toBe("/real/cwd");
    expect(systemRunPlan?.commandText).toBe("/usr/bin/echo SAFE");
    expect(systemRunPlan?.agentId).toBe("main");
    expect(systemRunPlan?.sessionKey).toBe("agent:main:main");
    expect(systemRunPlan?.policySnapshot).toEqual({
      security: "allowlist",
      ask: "on-miss",
      askFallback: "deny",
      autoAllowSkills: false,
      allowlistRules: [{ pattern: "/usr/bin/echo" }],
    });
    expect(forwarded.cwd).toBe("/real/cwd");
    expect(forwarded.agentId).toBe("main");
    expect(forwarded.sessionKey).toBe("agent:main:main");
  });

  test("forwards a validated shell preview for legacy node allowlist matching", async () => {
    const argv = ["/bin/sh", "-lc", "/bin/hostname"];
    const record = makeRecord('/bin/sh -lc "/bin/hostname"', argv);
    record.request.systemRunPlan = {
      argv,
      cwd: null,
      commandText: '/bin/sh -lc "/bin/hostname"',
      commandPreview: "/bin/hostname",
      agentId: "main",
      sessionKey: "agent:main:main",
    };
    record.request.systemRunBinding = systemRunApprovalBinding(argv, {
      agentId: "main",
      sessionKey: "agent:main:main",
    });

    const result = await sanitizeApprovedRun({
      rawParams: {
        command: argv,
        rawCommand: "/bin/hostname",
        agentId: "main",
        sessionKey: "agent:main:main",
      },
      record,
    });

    const forwarded = expectAllowOnceForwardingResult(result);
    expect(forwarded.command).toEqual(argv);
    expect(forwarded.rawCommand).toBe("/bin/hostname");
  });

  test("keeps canonical wrapper text when the plan preview does not match argv", async () => {
    const argv = ["/bin/sh", "-lc", "/bin/hostname"];
    const commandText = '/bin/sh -lc "/bin/hostname"';
    const record = makeRecord(commandText, argv);
    record.request.systemRunPlan = {
      argv,
      cwd: null,
      commandText,
      commandPreview: "/usr/bin/whoami",
      agentId: null,
      sessionKey: null,
    };
    record.request.systemRunBinding = systemRunApprovalBinding(argv);

    const result = await sanitizeApprovedRun({
      rawParams: { command: argv, rawCommand: commandText },
      record,
    });

    const forwarded = expectAllowOnceForwardingResult(result);
    expect(forwarded.rawCommand).toBe(commandText);
  });

  test("rejects env overrides when approval record lacks env binding", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: ["git", "diff"],
        rawCommand: "git diff",
        env: { GIT_EXTERNAL_DIFF: "/tmp/pwn.sh" },
      },
      record: makeRecord("git diff", ["git", "diff"]),
    });
    expectRejectedForwardingResult(result, "APPROVAL_ENV_BINDING_MISSING");
  });

  test("rejects env hash mismatch", async () => {
    const record = makeRecord("git diff", ["git", "diff"]);
    record.request.systemRunBinding = {
      argv: ["git", "diff"],
      cwd: null,
      agentId: null,
      sessionKey: null,
      envHash: buildSystemRunApprovalEnvBinding({ SAFE: "1" }).envHash,
    };
    const result = await sanitizeApprovedRun({
      rawParams: {
        command: ["git", "diff"],
        rawCommand: "git diff",
        env: { SAFE: "2" },
      },
      record,
    });
    expectRejectedForwardingResult(result, "APPROVAL_ENV_MISMATCH");
  });

  test("consumes allow-once approvals and blocks same runId replay", async (testContext) => {
    const approvalManager = createTestApprovalManager(testContext);
    const runId = "approval-replay-1";
    const record = approvalManager.create(
      {
        host: "node",
        nodeId: "node-1",
        command: echoSafeCommand,
        commandArgv: echoSafeArgv,
        systemRunBinding: systemRunApprovalBinding(echoSafeArgv),
        cwd: null,
        agentId: null,
        sessionKey: null,
      },
      60_000,
      runId,
    );
    record.requestedByConnId = "conn-1";
    record.requestedByDeviceId = "dev-1";
    record.requestedByClientId = "cli-1";
    record.requestedByDeviceTokenAuth = false;

    const decisionPromise = (await approvalManager.register(record, 60_000)).decision;
    await approvalManager.resolve(runId, "allow-once", "operator");
    await expect(decisionPromise).resolves.toBe("allow-once");

    const params = approvedRunParams({
      command: echoSafeArgv,
      rawCommand: echoSafeCommand,
      runId,
    });

    const first = await sanitizeSystemRunParamsForForwarding({
      nodeId: "node-1",
      rawParams: params,
      client,
      execApprovalManager: approvalManager,
    });
    expectAllowOnceForwardingResult(first);

    const second = await sanitizeSystemRunParamsForForwarding({
      nodeId: "node-1",
      rawParams: params,
      client,
      execApprovalManager: approvalManager,
    });
    expectRejectedForwardingResult(second, "APPROVAL_REQUIRED");
  });

  test("rejects approval ids that do not bind a nodeId", async () => {
    const record = makeRecord(echoSafeCommand);
    record.request.nodeId = null;
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv },
      record,
    });
    expectRejectedForwardingResult(result, "APPROVAL_NODE_BINDING_MISSING", "missing node binding");
  });

  test("rejects approval ids replayed against a different nodeId", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv },
      nodeId: "node-2",
      record: makeRecord(echoSafeCommand),
    });
    expectRejectedForwardingResult(result, "APPROVAL_NODE_MISMATCH", "not valid for this node");
  });

  test("rejects approval ids replayed from a different device token binding", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv },
      client: {
        ...client,
        connect: {
          ...client.connect,
          device: { id: "dev-2" },
        },
      },
      record: makeRecord(echoSafeCommand),
    });

    expectRejectedForwardingResult(result, "APPROVAL_DEVICE_MISMATCH", "not valid for this device");
  });

  test("accepts trusted backend replay for no-device approval after the request connection changes", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      client: trustedBackendClient,
      record: makeNoDeviceUiRecord(),
    });

    expectAllowOnceForwardingResult(result);
  });

  test("rejects no-device approval replay from a backend client without approval scope", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      client: {
        ...trustedBackendClient,
        connect: {
          ...trustedBackendClient.connect,
          scopes: ["operator.write"],
        },
      },
      record: makeNoDeviceUiRecord(),
    });

    expectRejectedForwardingResult(result, "APPROVAL_CLIENT_MISMATCH", "not valid for this client");
  });

  test("rejects no-device approval replay from a non-backend client on a different connection", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      client: {
        connId: "other-control-ui-conn",
        connect: {
          scopes: ["operator.write", "operator.approvals"],
          client: { id: "openclaw-control-ui", mode: "ui" },
          device: null,
        },
      },
      record: makeNoDeviceUiRecord(),
    });

    expectRejectedForwardingResult(result, "APPROVAL_CLIENT_MISMATCH", "not valid for this client");
  });

  test("accepts trusted backend chat replay from a non-bridgeable agent client when stable requester metadata matches", async () => {
    const record = makeChatRecord();
    record.requestedByClientId = "chat-agent";

    const forwarded = expectAllowOnceForwardingResult(await sanitizeApprovedChatReplay({ record }));
    expect(forwarded).not.toHaveProperty("turnSourceChannel");
    expect(forwarded).not.toHaveProperty("turnSourceTo");
    expect(forwarded).not.toHaveProperty("turnSourceAccountId");
    expect(forwarded).not.toHaveProperty("turnSourceThreadId");
  });

  test("accepts trusted backend webchat replay when turnSourceTo is null on both sides (regression #82132)", async () => {
    const webchatContext = {
      sessionKey: "agent:main:main",
      turnSourceChannel: "webchat",
      turnSourceTo: null,
      turnSourceAccountId: null,
      turnSourceThreadId: null,
    } satisfies Omit<Partial<ApprovedRunParamOverrides>, "command" | "rawCommand">;
    const result = await sanitizeApprovedChatReplay({
      record: makeChatRecord(webchatContext),
      rawParams: webchatContext,
    });

    expectAllowOnceForwardingResult(result);
  });

  test.each([
    ["session binding casing changes", { sessionKey: "agent:MAIN:telegram:direct:12345" }],
    ["agent binding casing changes", { agentId: "Main" }],
    ["channel target changes", { turnSourceTo: "telegram:67890" }],
  ] satisfies Array<[string, Omit<Partial<ApprovedRunParamOverrides>, "command" | "rawCommand">]>)(
    "rejects trusted backend chat replay when %s",
    async (_label, rawParams) => {
      const result = await sanitizeApprovedChatReplay({ rawParams });
      expectRejectedForwardingResult(
        result,
        "APPROVAL_CLIENT_MISMATCH",
        "not valid for this client",
      );
    },
  );

  test("rejects no-device approval replay when the original request used device-token auth", async () => {
    const result = await sanitizeApprovedRun({
      rawParams: { command: echoSafeArgv, rawCommand: echoSafeCommand },
      client: trustedBackendClient,
      record: makeNoDeviceUiRecord({ requestedByDeviceTokenAuth: true }),
    });

    expectRejectedForwardingResult(result, "APPROVAL_CLIENT_MISMATCH", "not valid for this client");
  });
});
