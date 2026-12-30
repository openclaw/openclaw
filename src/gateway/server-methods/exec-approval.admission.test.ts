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
  it.for([
    { preference: 4_000, expected: 1_800_000 },
    { preference: 2_000_000, expected: 1_800_000 },
    { preference: 2_000_000, timeoutMs: 2_500, expected: 2_500 },
  ])(
    "keeps exec record validity independent of a $preference ms observation budget",
    async ({ preference, timeoutMs, expected }, testContext) => {
      const nowMs = 1_800_000_000_000;
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(nowMs);
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "approvals.exec": preference }));
      try {
        const { broadcasts } = await requestExecApprovalForTest(testContext, { timeoutMs });
        expect(
          broadcasts.find(({ event }) => event === "exec.approval.requested")?.payload,
        ).toMatchObject({
          createdAtMs: nowMs,
          expiresAtMs: nowMs + expected,
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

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
