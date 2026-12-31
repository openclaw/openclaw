import { describe, expect, it, vi } from "vitest";
import { resolveExecApprovalCommandDisplay } from "../../infra/exec-approval-command-display.js";
import { buildForwardedExecPendingPayload } from "../../infra/exec-approval-forwarder.messages.js";
import { formatExecCommand } from "../../infra/shell-wrapper-resolution.js";
import { buildSystemRunApprovalPlan } from "../../node-host/invoke-system-run-plan.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { expectObjectFields } from "../../test-utils/mock-call-assertions.js";
import { getOperatorApprovalDetailed } from "../operator-approval-store.js";
import { createChatAbortMarker } from "../server-chat-state.js";
import { cancelUnboundRunApprovals } from "./approval-run-cancellation.js";
import {
  createExecApprovalFixture,
  requestExecApproval,
  requestExecApprovalForTest,
} from "./exec-approval.test-support.js";

describe("exec approval admission", () => {
  function privateShellRequest(command: string) {
    const shell = "/tools/bash";
    const commandArgv = [shell, "-c", 'eval "unset OPENCLAW_EXEC_SCRIPT; ${OPENCLAW_EXEC_SCRIPT}"'];
    const script = command.replace("hunter2", "***");
    return {
      host: "gateway",
      command,
      commandArgv,
      resolvedPath: shell,
      cwd: "/work",
      warningText: `Shell ${JSON.stringify(commandArgv)}. Working directory "/work". Script ${JSON.stringify(script)}.`,
      nodeId: undefined,
      systemRunPlan: undefined,
    };
  }

  it("admits one complete masked private shell display", async (testContext) => {
    const params = privateShellRequest(`PGPASSWORD=hunter2 echo ${"x".repeat(9 * 1024)}`);
    const { request } = await requestExecApprovalForTest(testContext, params);
    expect(request.command).toBe(params.warningText);
    expect(request.warningText).toBeNull();
    expect(request.commandArgv).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain("hunter2");
  });

  it("keeps the masked command visible for a plain Gateway warning", async (testContext) => {
    const { request } = await requestExecApprovalForTest(testContext, {
      ...privateShellRequest("PGPASSWORD=hunter2 echo OK"),
      warningText: "Review this command",
    });
    expect(request.command).toContain("PGPASSWORD=*** echo OK");
    expect(request.warningText).toBe("Review this command");
  });

  it.for([
    { issue: "missing", suffix: "" },
    { issue: "inconsistent", suffix: ' Script "printf WRONG_SCRIPT".' },
  ])(
    "keeps the actual script visible when the script in a shell warning is $issue",
    async ({ suffix }, testContext) => {
      const params = privateShellRequest("PGPASSWORD=hunter2 printf ACTUAL_SCRIPT");
      const { id, request } = await requestExecApprovalForTest(testContext, {
        ...params,
        warningText: `Shell ${JSON.stringify(params.commandArgv)}. Working directory "/work".${suffix}`,
      });
      const card = buildForwardedExecPendingPayload({
        cfg: {},
        target: { channel: "test", to: "reviewer" },
        nowMs: 0,
        request: {
          id,
          createdAtMs: 0,
          expiresAtMs: 5000,
          request: { ...request, command: String(request.command), host: "gateway" },
        },
      });
      expect(request.command).toContain("PGPASSWORD=*** printf ACTUAL_SCRIPT");
      expect(card.text?.match(/ACTUAL_SCRIPT/g)).toHaveLength(1);
      expect(JSON.stringify([request, card])).not.toMatch(/WRONG_SCRIPT|hunter2/);
    },
  );

  it("shows the planned script once and preserves a separate warning", async (testContext) => {
    const params = privateShellRequest("PGPASSWORD=hunter2 printf OK");
    const script = "PGPASSWORD=*** '/usr/bin/printf' OK";
    const { request } = await requestExecApprovalForTest(testContext, {
      ...params,
      systemRunPlan: {
        argv: params.commandArgv,
        cwd: params.cwd,
        commandText: script,
        commandPreview: "PGPASSWORD=*** printf OK",
        agentId: null,
        sessionKey: null,
      },
      warningText: `Review this command\n${params.warningText}`,
    });
    expect(request.command).toBe(params.warningText.replace("printf", "'/usr/bin/printf'"));
    expect(request.warningText).toBe("Review this command");
    expect(request.systemRunPlan).toBeNull();
    expect(JSON.stringify(request)).not.toContain("hunter2");
  });

  it("rejects a private shell display that exceeds the limit after rendering", async (testContext) => {
    const fixture = await createExecApprovalFixture(testContext, { preparePersistence: false });
    await fixture.run(async () => {
      const params = privateShellRequest(`echo ${"x".repeat(16 * 1024 - 16)}`);
      await requestExecApproval({ ...fixture, params });
      expect(fixture.respond.mock.calls[0]?.[2]).toMatchObject({
        details: { reason: "EXEC_APPROVAL_COMMAND_DISPLAY_LIMIT" },
      });
      expect(fixture.broadcasts).toEqual([]);
    });
  });

  it.skipIf(process.platform === "win32")(
    "masks a prepared node shell payload through registration and forwarding",
    async (testContext) => {
      const command = "PGPASSWORD=hunter2 psql";
      const prepared = await buildSystemRunApprovalPlan({
        command: ["/bin/sh", "-c", command],
        rawCommand: command,
      });
      if (!prepared.ok) {
        throw new Error(prepared.message);
      }
      const plan = structuredClone(prepared.plan);
      expect(plan.commandText).toBe(formatExecCommand(plan.argv));
      const { request, id } = await requestExecApprovalForTest(testContext, {
        host: "node",
        command,
        commandArgv: plan.argv,
        systemRunPlan: prepared.plan,
      });
      const expected = plan.commandText.replace("hunter2", "***");
      const card = buildForwardedExecPendingPayload({
        cfg: {},
        target: { channel: "test", to: "reviewer" },
        nowMs: 0,
        request: {
          id,
          createdAtMs: 0,
          expiresAtMs: 5000,
          request: {
            ...request,
            command: String(request.command),
            host: "node",
            systemRunPlan: plan,
          },
        },
      });
      expect(card.text).not.toContain("hunter2");
      expect(card.text).toContain(expected);
      expect(request.command).toBe(expected);
      expect(request.systemRunPlan).toMatchObject({
        argv: plan.argv,
        commandText: plan.commandText,
      });
      expect(prepared.plan).toEqual(plan);
    },
  );

  it.for(["gateway", "node"])(
    "masks %s credentials before escaping tabs at registration",
    async (host, testContext) => {
      const command = "PGPASSWORD=hunter2\tpsql";
      const commandArgv = ["sh", "-c", command];
      const { request } = await requestExecApprovalForTest(testContext, {
        host,
        command,
        commandArgv,
        ...(host === "gateway" ? { nodeId: undefined, systemRunPlan: undefined } : {}),
      });
      const expected = "PGPASSWORD=***\\u{9}psql";
      expect(request.command).toBe(expected);
      expect(
        resolveExecApprovalCommandDisplay({ command: String(request.command) }).commandText,
      ).toBe(expected);
      if (host === "node") {
        expect(request.systemRunPlan).toMatchObject({ commandText: command, argv: commandArgv });
      } else {
        expect(request.commandArgv).toEqual(commandArgv);
      }
    },
  );

  it("rejects approval registration after the owning run was aborted", async (testContext) => {
    const fixture = await createExecApprovalFixture(testContext, { preparePersistence: false });
    return await fixture.run(async () => {
      const { manager, handlers, broadcasts, respond, context } = fixture;
      context.chatRunState.getOrCreate("run-aborted").abortMarker = createChatAbortMarker();

      await requestExecApproval({
        handlers,
        respond,
        context,
        params: {
          runId: "run-aborted",
          toolCallId: "tool-late",
          host: "gateway",
          command: "echo too-late",
          commandArgv: ["echo", "too-late"],
          systemRunPlan: undefined,
          nodeId: undefined,
        },
      });

      const [ok, , error] = respond.mock.calls[0] ?? [];
      expect(ok).toBe(false);
      expectObjectFields(error, {
        message: "The approval run was stopped. Start a new turn to request approval again.",
        details: { reason: "EXEC_APPROVAL_RUN_ABORTED" },
      });
      expect(await manager.listPendingRecords()).toEqual([]);
      expect(broadcasts).toEqual([]);
    });
  });

  it("cancels a Stop during approval preparation before prompting", async (testContext) => {
    const fixture = await createExecApprovalFixture(testContext);
    return await fixture.run(async () => {
      const { manager, handlers, broadcasts, respond, context } = fixture;
      const prompted = createDeferredCore();
      const broadcast = context.broadcast;
      context.broadcast = (event, payload) => {
        broadcast(event, payload);
        if (event === "exec.approval.requested") {
          prompted.resolve();
        }
      };
      const getSnapshot = manager.getSnapshot.bind(manager);
      const preparation = vi.spyOn(manager, "getSnapshot").mockImplementationOnce(async (id) => {
        const snapshot = await getSnapshot(id);
        context.chatRunState.getOrCreate("run-stopped-during-preparation").abortMarker =
          createChatAbortMarker();
        expect(
          await cancelUnboundRunApprovals({
            manager,
            runId: "run-stopped-during-preparation",
            publish: () => {},
          }),
        ).toBe(0);
        return snapshot;
      });
      try {
        const request = requestExecApproval({
          handlers,
          respond,
          context,
          params: {
            id: "stopped-preparation-approval",
            runId: "run-stopped-during-preparation",
            twoPhase: true,
            timeoutMs: 60_000,
          },
        });
        await Promise.race([request, prompted.promise]);
        if (manager.getLocalSnapshot("stopped-preparation-approval")?.resolvedAtMs === undefined) {
          await manager.expire("stopped-preparation-approval");
        }
        await request;
        expect(
          await getOperatorApprovalDetailed({
            id: "stopped-preparation-approval",
            databaseOptions: fixture.databaseOptions,
          }),
        ).toMatchObject({
          outcome: "found",
          record: { status: "cancelled", terminalReason: "run-aborted", decision: "deny" },
        });
        expect(await manager.listPendingRecords()).toEqual([]);
        expect(broadcasts.filter(({ event }) => event === "exec.approval.requested")).toEqual([]);
        expect(respond.mock.calls).toEqual([
          [
            false,
            undefined,
            expect.objectContaining({
              message: "The approval run was stopped. Start a new turn to request approval again.",
              details: { reason: "EXEC_APPROVAL_RUN_ABORTED" },
            }),
          ],
        ]);
      } finally {
        preparation.mockRestore();
      }
    });
  });
});
