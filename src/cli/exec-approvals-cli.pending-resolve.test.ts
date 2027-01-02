import { Command } from "commander";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerExecApprovalsCli } from "./exec-approvals-cli.js";

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  return { callGatewayFromCli: vi.fn(), ...createCliRuntimeMock(vi) };
});

const { callGatewayFromCli, defaultRuntime, runtimeErrors, runtimeLogs } = mocks;

const requireRecord = createRequireRecord("record", "expected-label-capitalized");

function writtenJson(): Record<string, unknown> {
  return requireRecord(defaultRuntime.writeJson.mock.calls[0]?.[0], "written json");
}

function runtimeOutput(): string {
  return runtimeLogs.join("\n");
}

function expectOutput(...fragments: string[]) {
  const output = runtimeOutput();
  for (const fragment of fragments) {
    expect(output).toContain(fragment);
  }
}

async function runApprovalsCommand(args: string[]) {
  const program = new Command();
  program.exitOverride();
  registerExecApprovalsCli(program);
  await program.parseAsync(args, { from: "user" });
}

async function runWidePendingCommand() {
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "columns", { configurable: true, value: 240 });
  try {
    await runApprovalsCommand(["approvals", "pending"]);
  } finally {
    if (columns) {
      Object.defineProperty(process.stdout, "columns", columns);
    } else {
      Reflect.deleteProperty(process.stdout, "columns");
    }
  }
}

function pendingEntry(
  id: string,
  request: Record<string, string>,
  createdAgo: number,
  expiresIn = 60_000,
) {
  const now = Date.now();
  return { id, request, createdAtMs: now - createdAgo, expiresAtMs: now + expiresIn };
}

const resolveArgs = (id: string, decision: string, ...options: string[]) => [
  "approvals",
  "resolve",
  id,
  decision,
  ...options,
];

function approvalDisplayId(id: string): string {
  return /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127}$/.test(id)
    ? id
    : `id64_${Buffer.from(id, "utf16le").toString("base64url")}`;
}

function pendingApprovalSnapshot(params: {
  id: string;
  kind?: "exec" | "system-agent";
  allowedDecisions?: string[];
  expiresAtMs?: number;
}) {
  const kind = params.kind ?? "exec";
  const createdAtMs = Date.now() - 1_000;
  return {
    approval: {
      id: params.id,
      urlPath: `/approvals/${encodeURIComponent(params.id)}`,
      createdAtMs,
      status: "pending",
      expiresAtMs: params.expiresAtMs ?? Date.now() + 60_000,
      presentation:
        kind === "system-agent"
          ? {
              kind,
              title: "OpenClaw change",
              description: "Apply the requested change",
              proposalHash: "a".repeat(64),
              allowedDecisions: params.allowedDecisions ?? ["allow-once", "deny"],
            }
          : {
              kind,
              commandText: "echo hello",
              allowedDecisions: params.allowedDecisions ?? ["allow-once", "allow-always", "deny"],
            },
    },
  };
}

function terminalApprovalSnapshot(params: {
  id: string;
  decision: "allow-once" | "allow-always" | "deny";
  resolverId?: string;
}) {
  return {
    ...pendingApprovalSnapshot({ id: params.id }).approval,
    status: params.decision !== "deny" ? "allowed" : "denied",
    decision: params.decision,
    reason: "user",
    resolvedAtMs: Date.now(),
    resolver: { kind: "device", id: params.resolverId ?? "device-1" },
  };
}

vi.mock("./gateway-rpc.js", () => ({
  callGatewayFromCli: (method: string, opts: unknown, params?: unknown, extra?: unknown) =>
    mocks.callGatewayFromCli(method, opts, params, extra),
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: mocks.defaultRuntime,
}));

function mockResolution(
  id: string,
  decision: "allow-once" | "allow-always" | "deny",
  applied = true,
  resolverId?: string,
) {
  callGatewayFromCli.mockImplementation(async (method: string) =>
    method === "approval.get"
      ? pendingApprovalSnapshot({ id })
      : { applied, approval: terminalApprovalSnapshot({ id, decision, resolverId }) },
  );
}

describe("exec approvals pending and resolve CLI", () => {
  beforeEach(() => {
    runtimeLogs.length = 0;
    runtimeErrors.length = 0;
    callGatewayFromCli.mockClear();
    defaultRuntime.log.mockClear();
    defaultRuntime.error.mockClear();
    defaultRuntime.writeStdout.mockClear();
    defaultRuntime.writeJson.mockClear();
    defaultRuntime.exit.mockClear();
  });

  it.each(["10junk"])(
    "rejects a malformed grants list limit before the Gateway request (%s)",
    async (limit) => {
      await expect(
        runApprovalsCommand(["approvals", "grants", "list", "--limit", limit, "--json"]),
      ).rejects.toThrow("--limit must be a positive integer.");

      expect(callGatewayFromCli).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["1", "Standing grants (1+)"],
    ["2", "Standing grants (1)"],
  ])("reports a lower bound only when the grants page fills the limit %s", async (limit, title) => {
    callGatewayFromCli.mockResolvedValueOnce({
      grants: [
        {
          grantId: "grant-1",
          cronJobId: "job-1",
          cronJobName: "Weekly summary",
          command: "echo summary",
          cwd: null,
          createdAtMs: Date.now(),
          expiresAtMs: null,
          revokedAtMs: null,
          revokedBy: null,
          lastUsedAtMs: null,
          useCount: 0,
        },
      ],
    });

    await runApprovalsCommand(["approvals", "grants", "list", "--limit", limit]);

    expectOutput(title);
  });

  it("forwards a valid grants list limit as a number", async () => {
    callGatewayFromCli.mockResolvedValueOnce({ grants: [] });

    await runApprovalsCommand(["approvals", "grants", "list", "--limit", "25", "--json"]);

    const call = callGatewayFromCli.mock.calls[0];
    expect(call?.[0]).toBe("exec.approval.grants.list");
    expect(call?.[2]).toEqual({ limit: 25 });
  });

  it.each([null, undefined, {}, { grants: null }, { grants: {} }])(
    "rejects malformed grants list replies %j",
    async (reply) => {
      const message =
        "Gateway exec.approval.grants.list reply did not include a grants array. Try again, or contact the Gateway admin if the problem persists.";
      for (const flags of [[], ["--json"]]) {
        callGatewayFromCli.mockResolvedValueOnce(reply);
        await expect(
          runApprovalsCommand(["approvals", "grants", "list", ...flags]),
        ).rejects.toMatchObject({ message, humanOutput: message, machineOutput: message });
        expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
        expect(defaultRuntime.log).not.toHaveBeenCalled();
      }
    },
  );

  it.each([null, undefined, {}, { outcome: "unknown" }, { outcome: null }])(
    "rejects malformed grants revoke replies %j",
    async (reply) => {
      const message =
        "Gateway exec.approval.grants.revoke reply did not include a valid outcome. Try again, or contact the Gateway admin if the problem persists.";
      for (const flags of [[], ["--json"]]) {
        callGatewayFromCli.mockResolvedValueOnce(reply);
        await expect(
          runApprovalsCommand(["approvals", "grants", "revoke", "grant-1", ...flags]),
        ).rejects.toMatchObject({ message, humanOutput: message, machineOutput: message });
        expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
        expect(defaultRuntime.log).not.toHaveBeenCalled();
      }
    },
  );

  it("preserves valid grants revoke outcomes", async () => {
    for (const outcome of ["revoked", "already-revoked", "not-found"]) {
      callGatewayFromCli.mockResolvedValueOnce({ outcome });
      await runApprovalsCommand(["approvals", "grants", "revoke", "grant-1", "--json"]);
    }
    expect(defaultRuntime.writeJson.mock.calls).toEqual([
      [{ outcome: "revoked" }, 0],
      [{ outcome: "already-revoked" }, 0],
      [{ outcome: "not-found" }, 0],
    ]);
  });

  it.each(["10junk", "3651"])(
    "rejects an invalid grant lifetime without resolving the approval (%s)",
    async (expiresInDays) => {
      mockResolution("lifetime-invalid", "allow-always");

      await expect(
        runApprovalsCommand(
          resolveArgs("lifetime-invalid", "allow-always", "--expires-in-days", expiresInDays),
        ),
      ).rejects.toThrow("__exit__:1");

      expect(runtimeErrors).toEqual([
        "--expires-in-days must be a whole number of days between 1 and 3650.",
      ]);
      expect(callGatewayFromCli.mock.calls.map(([method]) => method)).toEqual(["approval.get"]);
    },
  );

  it.each(["3650"])("preserves the maximum grant lifetime (%s)", async (expiresInDays) => {
    mockResolution("lifetime-valid", "allow-always");

    await runApprovalsCommand(
      resolveArgs("lifetime-valid", "allow-always", "--expires-in-days", expiresInDays, "--json"),
    );

    expect(callGatewayFromCli.mock.calls[1]?.[0]).toBe("approval.resolve");
    expect(callGatewayFromCli.mock.calls[1]?.[2]).toEqual({
      id: "lifetime-valid",
      kind: "exec",
      decision: "allow-always",
      grantExpiresInDays: Number(expiresInDays),
    });
    expect(writtenJson()).toMatchObject({ applied: true, alreadyResolved: false });
  });

  it("renders pending approvals from all three approval kinds", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "exec.approval.list") {
        return [
          pendingEntry(
            "exec-\u202E1",
            {
              command: `printf '${"x".repeat(120)}' \u001B]52;c;--osc-hidden-action\u0007 --full-command-tail`,
              agentId: "m\u202Ea",
              sessionKey: "agent:main:discord:dm:1",
            },
            5_000,
          ),
        ];
      }
      if (method === "plugin.approval.list") {
        return [
          pendingEntry(
            "plugin:1",
            {
              title: "Publish package",
              description: "Publish the prepared plugin package",
              agentId: "release",
              sessionKey: "agent:release:main",
            },
            4_000,
            55_000,
          ),
          pendingEntry("plugin:blank", { title: " ", description: "\t" }, 3_500, 54_000),
        ];
      }
      if (method === "openclaw.approval.list") {
        return [
          pendingEntry(
            "system-agent:1",
            {
              title: "OpenClaw change",
              description: "Change the system configuration",
              command: "apply-system-change --force",
              agentId: "main",
              sessionKey: "agent:main:main",
            },
            3_000,
            -500,
          ),
        ];
      }
      return [];
    });

    await runApprovalsCommand(["approvals", "pending"]);

    expect(callGatewayFromCli.mock.calls.map((call) => call[0])).toEqual([
      "exec.approval.list",
      "plugin.approval.list",
      "openclaw.approval.list",
    ]);
    for (const call of callGatewayFromCli.mock.calls) {
      expect(call[3]).toEqual({ scopes: ["operator.admin"] });
    }
    const execDisplayId = approvalDisplayId("exec-\u202E1");
    expectOutput(
      "Pending approvals",
      execDisplayId,
      "m\\u{202E}a",
      approvalDisplayId("plugin:1"),
      approvalDisplayId("system-agent:1"),
      approvalDisplayId("plugin:blank"),
      "Publish package",
      "OpenClaw change: Change the system configuration",
      "\\u{9}",
      "Full request text",
      "--osc-hidden-action",
      "\\u{1B}]52;c;",
      "--full-command-tail",
      "Agent / Session",
      "Expires In",
    );
    expect(runtimeOutput()).not.toContain("apply-system-change");
    expect(runtimeErrors).toHaveLength(0);
  });

  it("preserves whitespace-bearing ids verbatim and keeps them distinct", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "exec.approval.list") {
        return [
          pendingEntry(" victim ", { command: "echo padded" }, 2_000),
          pendingEntry("victim", { command: "echo exact" }, 1_000),
          pendingEntry("bad-\uD800", { command: "echo surrogate" }, 500),
        ];
      }
      return [];
    });

    await runApprovalsCommand(["approvals", "pending", "--json"]);

    const ids = (writtenJson() as { approvals: { id: string }[] }).approvals.map(
      (entry) => entry.id,
    );
    expect(ids).toContain(" victim ");
    expect(ids).toContain("victim");
    expect(ids).not.toContain("bad-\uD800");
  });

  it.each(["C:\\x", "/home/qa/mcp"])(
    "preserves the JSON command %s in summary and full request text",
    async (command) => {
      const savedHome = process.env.OPENCLAW_HOME;
      process.env.OPENCLAW_HOME = "/home/qa";
      const description = `set config mcp.servers.docs to ${JSON.stringify({ command })}`;
      callGatewayFromCli.mockImplementation(async (method: string) => {
        if (method === "openclaw.approval.list") {
          return [pendingEntry("system-agent:json", { description }, 1_000)];
        }
        if (method === "exec.approval.list") {
          return [pendingEntry("exec:json", { command }, 2_000)];
        }
        if (method === "plugin.approval.list") {
          return [pendingEntry("plugin:json", { description: command }, 3_000)];
        }
        return [];
      });

      try {
        await runWidePendingCommand();
      } finally {
        if (savedHome === undefined) {
          delete process.env.OPENCLAW_HOME;
        } else {
          process.env.OPENCLAW_HOME = savedHome;
        }
      }

      const full = runtimeLogs.find((line) => line.startsWith("system-agent:json: "));
      expect(full).toBe(`system-agent:json: ${description}`);
      expect(runtimeOutput().split(description)).toHaveLength(3);
      const escapedCommand = command.replaceAll("\\", "\\\\");
      expectOutput(`exec:json: ${escapedCommand}`, `plugin:json: ${escapedCommand}`);
      expect(runtimeErrors).toHaveLength(0);
    },
  );

  it("escapes raw terminal controls in system-agent request text", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "openclaw.approval.list"
        ? [
            pendingEntry(
              "system-agent:control",
              { description: "safe\\n\u001b[31m\r\u202E" },
              1_000,
            ),
          ]
        : [],
    );
    await runApprovalsCommand(["approvals", "pending"]);
    expectOutput("system-agent:control: safe\\n\\u001b[31m\\u000d\\u202e");
    for (const control of ["\u001b", "\r", "\u202E"]) {
      expect(runtimeOutput()).not.toContain(control);
    }
  });

  it("preserves command JSON after a quoted config target", async () => {
    const command = "C:\\tools\\runner.exe";
    const prefix = "set config mcp.servers['docs\"'].command to ";
    const description = `${prefix}${JSON.stringify(command)}`;
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "openclaw.approval.list"
        ? [pendingEntry("system-agent:quoted", { title: "OpenClaw change", description }, 1_000)]
        : [],
    );
    await runWidePendingCommand();
    const fullPrefix = `system-agent:quoted: OpenClaw change: ${prefix}`;
    const full = runtimeLogs.find((line) => line.startsWith(fullPrefix));
    expect(full).toBe(`${fullPrefix}${JSON.stringify(command)}`);
    expect(runtimeOutput().split(description)).toHaveLength(3);
  });

  it("preserves JSON values while escaping raw controls inside quoted strings", async () => {
    const command = "x\u009b\u202e";
    const description = `set config x to ${JSON.stringify({ command })}`;
    const visible = 'set config x to {"command":"x\\u009b\\u202e"}';
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "openclaw.approval.list"
        ? [pendingEntry("system-agent:json-control", { description }, 1_000)]
        : [],
    );
    await runWidePendingCommand();
    const full = runtimeLogs.find((line) => line.startsWith("system-agent:json-control: "));
    expect(full).toBe(`system-agent:json-control: ${visible}`);
    expect(runtimeOutput().split(visible)).toHaveLength(3);
    expect(runtimeOutput()).not.toContain("\u009b");
    expect(runtimeOutput()).not.toContain("\u202e");
  });

  it("preserves the Gateway's distinct encodings of literal text and controls", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "openclaw.approval.list"
        ? [
            pendingEntry("system-agent:literal", { description: "literal \\\\u{1B}" }, 2_000),
            pendingEntry("system-agent:raw", { description: "literal \\u{1B}" }, 1_000),
          ]
        : [],
    );
    await runApprovalsCommand(["approvals", "pending"]);
    expectOutput("system-agent:literal: literal \\\\u{1B}", "system-agent:raw: literal \\u{1B}");
  });

  it("resolves an approval and prints the settled decision and resolver", async () => {
    const approvalId = "approval-\u202E1";
    const displayId = approvalDisplayId(approvalId);
    callGatewayFromCli.mockImplementation(
      async (method: string, _opts: unknown, params?: unknown) => {
        if (method === "approval.get") {
          const requestedId = requireRecord(params, "approval lookup params").id;
          if (requestedId === displayId) {
            throw new Error("approval not found");
          }
          return pendingApprovalSnapshot({ id: approvalId });
        }
        if (method === "approval.resolve") {
          return {
            applied: true,
            approval: terminalApprovalSnapshot({
              id: approvalId,
              decision: "allow-once",
              resolverId: "device-\u202E1",
            }),
          };
        }
        return {};
      },
    );

    await runApprovalsCommand(
      resolveArgs(
        displayId,
        "allow-once",
        "--url",
        "ws://127.0.0.1:18789",
        "--token",
        "test-token",
      ),
    );

    expect(callGatewayFromCli.mock.calls[2]?.[0]).toBe("approval.resolve");
    expect(callGatewayFromCli.mock.calls[2]?.[2]).toEqual({
      id: approvalId,
      kind: "exec",
      decision: "allow-once",
    });
    for (const call of callGatewayFromCli.mock.calls) {
      expect(call[3]).toEqual({
        scopes: ["operator.admin", "operator.approvals"],
      });
    }
    expect(runtimeOutput()).toContain(
      `Approval ${displayId} resolved allow-once by device:device-\\u{202E}1`,
    );
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it("treats an already-resolved same decision as idempotent success", async () => {
    const approvalId = "job\\u{41}";
    mockResolution(approvalId, "deny", false, "other-device");

    await runApprovalsCommand(resolveArgs(approvalId, "deny"));

    expect(callGatewayFromCli.mock.calls[0]?.[2]).toEqual({ id: approvalId });
    expect(callGatewayFromCli.mock.calls[1]?.[2]).toMatchObject({ id: approvalId });
    expect(runtimeOutput()).toContain("already resolved (same decision: deny)");
    expect(runtimeOutput()).toContain("device:other-device");
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it("rejects an id token that also exists as a raw approval id", async () => {
    const displayId = `id64_${Buffer.from("foo", "utf16le").toString("base64url")}`;
    callGatewayFromCli.mockImplementation(
      async (method: string, _opts: unknown, params?: unknown) => {
        if (method !== "approval.get") {
          throw new Error("resolve must not be called");
        }
        const id = String(requireRecord(params, "approval lookup params").id);
        return pendingApprovalSnapshot({ id });
      },
    );

    await expect(runApprovalsCommand(resolveArgs(displayId, "deny"))).rejects.toThrow("__exit__:1");

    expect(runtimeErrors[0]).toContain("matches both a raw id and a displayed id token");
    expect(callGatewayFromCli).toHaveBeenCalledTimes(2);
  });

  it("exits non-zero when an approval already has a different decision", async () => {
    mockResolution("approval-3", "deny", false);

    await expect(runApprovalsCommand(resolveArgs("approval-3", "allow-once"))).rejects.toThrow(
      "__exit__:1",
    );

    expect(runtimeErrors[0]).toContain("already resolved with deny by device:device-1");
    expect(defaultRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("exits non-zero with a bounded, well-formed error when an approval is not found", async () => {
    const prefix = `approval not found: ${"x".repeat(279)}`;
    callGatewayFromCli.mockRejectedValue(new Error(`${prefix}\u{1F680}tail\nignored`));

    await expect(runApprovalsCommand(resolveArgs("missing", "deny"))).rejects.toThrow("__exit__:1");

    expect(runtimeErrors).toEqual([`${prefix}...`]);
    expect(callGatewayFromCli).toHaveBeenCalledTimes(1);
  });

  it("lets the gateway decide that an approval expired", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "approval.get") {
        return pendingApprovalSnapshot({ id: "expired-1", expiresAtMs: Date.now() - 1 });
      }
      const pending = pendingApprovalSnapshot({ id: "expired-1" }).approval;
      return {
        applied: false,
        approval: {
          ...pending,
          status: "expired",
          reason: "timeout",
          resolvedAtMs: pending.expiresAtMs,
        },
      };
    });

    await expect(runApprovalsCommand(resolveArgs("expired-1", "deny"))).rejects.toThrow(
      "__exit__:1",
    );

    expect(runtimeErrors[0]).toBe(`Approval ${approvalDisplayId("expired-1")} expired.`);
    expect(callGatewayFromCli).toHaveBeenCalledTimes(2);
  });

  it("rejects decisions unavailable for the approval kind", async () => {
    callGatewayFromCli.mockResolvedValueOnce(
      pendingApprovalSnapshot({
        id: "system-agent:2",
        kind: "system-agent",
        allowedDecisions: ["allow-once", "deny"],
      }),
    );

    await expect(
      runApprovalsCommand(resolveArgs("system-agent:2", "allow-always")),
    ).rejects.toThrow("__exit__:1");

    expect(runtimeErrors[0]).toContain(
      "allow-always is not allowed for system-agent approvals; allowed decisions: allow-once, deny",
    );
    expect(callGatewayFromCli).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    undefined,
    {},
    { approval: null },
    { approval: {} },
    { approval: { status: "pending" } },
    { approval: { status: "pending", presentation: null } },
    { approval: { status: "pending", presentation: { kind: "exec" } } },
  ])("rejects malformed approval.get replies %j", async (reply) => {
    const message =
      "Gateway approval.get reply did not include a valid approval. Try again, or contact the Gateway admin if the problem persists.";
    callGatewayFromCli.mockResolvedValueOnce(reply);
    await expect(runApprovalsCommand(resolveArgs("bad-get", "deny"))).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it.each([
    null,
    undefined,
    {},
    { applied: true },
    { applied: "true", approval: terminalApprovalSnapshot({ id: "x", decision: "deny" }) },
    { applied: true, approval: null },
    { applied: true, approval: { id: "x" } },
  ])("rejects malformed approval.resolve replies %j", async (reply) => {
    const message =
      "Gateway approval.resolve reply did not include a valid outcome. Try again, or contact the Gateway admin if the problem persists.";
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "approval.get" ? pendingApprovalSnapshot({ id: "bad-resolve" }) : reply,
    );
    await expect(runApprovalsCommand(resolveArgs("bad-resolve", "deny"))).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("rejects an approval lookup with an unsupported presentation kind before resolving", async () => {
    const message =
      "Gateway approval.get reply did not include a valid approval. Try again, or contact the Gateway admin if the problem persists.";
    const lookup = pendingApprovalSnapshot({ id: "bogus-kind" });
    callGatewayFromCli.mockResolvedValueOnce({
      approval: {
        ...lookup.approval,
        presentation: { kind: "bogus", allowedDecisions: ["deny"] },
      },
    });
    await expect(runApprovalsCommand(resolveArgs("bogus-kind", "deny"))).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expect(callGatewayFromCli.mock.calls.map(([method]) => method)).toEqual(["approval.get"]);
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("rejects a pending approval.resolve reply that is not terminal", async () => {
    const message =
      "Gateway approval.resolve reply did not include a valid outcome. Try again, or contact the Gateway admin if the problem persists.";
    const pending = pendingApprovalSnapshot({ id: "still-pending" }).approval;
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "approval.get"
        ? { approval: pending }
        : { applied: true, approval: { ...pending, decision: "deny" } },
    );
    await expect(runApprovalsCommand(resolveArgs("still-pending", "deny"))).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("rejects an approval.resolve reply with a non-string resolver id", async () => {
    const message =
      "Gateway approval.resolve reply did not include a valid outcome. Try again, or contact the Gateway admin if the problem persists.";
    const terminal = terminalApprovalSnapshot({ id: "bad-resolver", decision: "deny" });
    callGatewayFromCli.mockImplementation(async (method: string) =>
      method === "approval.get"
        ? pendingApprovalSnapshot({ id: "bad-resolver" })
        : {
            applied: true,
            approval: { ...terminal, resolver: { kind: "device", id: 123 } },
          },
    );
    await expect(runApprovalsCommand(resolveArgs("bad-resolver", "deny"))).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("escapes hostile grant fields visibly in the standing-grant ledger", async () => {
    const now = Date.now();
    callGatewayFromCli.mockResolvedValueOnce({
      grants: [
        {
          grantId: "grant-1",
          cronJobId: "job-1",
          cronJobName: "night\u001B[2Jly",
          command: "echo hi \u001B]52;c;steal\u0007",
          cwd: null,
          createdAtMs: now - 60_000,
          expiresAtMs: null,
          revokedAtMs: now - 1_000,
          revokedBy: "ops\u001B[1;31madmin",
          lastUsedAtMs: null,
          useCount: 3,
        },
      ],
    });

    await runApprovalsCommand(["approvals", "grants", "list"]);

    const output = runtimeOutput();
    expect(output).not.toContain("\u001B");
    expectOutput("revoked by ops\\u{1B}", "night\\u{1B}", "\\u{1B}]52;c;steal");
  });
});
