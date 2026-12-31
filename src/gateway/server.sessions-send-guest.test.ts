import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import type {
  AgentCommandOpts,
  AgentCommandGatewayIngressOpts as IngressCommand,
} from "../agents/command/types.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import * as preparedRuntime from "../agents/prepared-model-runtime.js";
import { createAgentRunDirectAbortError } from "../agents/run-termination.js";
import * as replyDelivery from "../agents/tools/sessions-send-tool.a2a.js";
import { createSessionsSendTool } from "../agents/tools/sessions-send-tool.js";
import { withPersonalToolTurn } from "../auto-reply/reply/personal-tool-turn.test-support.js";
import { writeConfigFile } from "../config/io.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import * as pendingInputs from "../config/sessions/session-accessor.pending-inputs.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { getLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import { captureGatewayKernel } from "./server.capture-kernel.test-support.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";
import {
  agentCommandMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  resetTestPluginRegistry,
  setTestPluginRegistry,
} from "./test-helpers.js";

const MESSAGE = "Continue the retained review.";

let harness: GatewayServerHarness;
let kernel: Awaited<ReturnType<(typeof import("./server-kernel.js"))["createGatewayKernel"]>>;
installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    const cfg = rolePolicyConfig();
    const role = expectDefined(cfg.gateway?.roles?.definitions?.view, "guest role");
    role.scopes = ["operator.sessions.read", "operator.sessions.write"];
    role.sandbox = "required";
    cfg.tools = { sessions: { visibility: "all" } };
    await writeConfigFile(cfg);
    kernel = await captureGatewayKernel(async () => {
      harness = await startGatewayServerHarness();
    });
  },
  cleanup: async () => harness?.close(),
});

function persistApprovedInput(command: AgentCommandOpts) {
  return expectDefined(command.userTurnTranscriptRecorder, "real input recorder").persistApproved();
}

async function acceptGuestInput(input: AgentCommandOpts) {
  await persistApprovedInput(input);
  return { payloads: [], meta: { durationMs: 1 } };
}

async function withFollowup(
  run: (fixture: {
    send: (sessionKey?: string, args?: { timeoutSeconds?: number }) => Promise<unknown>;
    revoke: () => void;
    profileId: string;
    child: string;
    parent: string;
    foreign: string;
    runId: string;
    readInput: (sessionKey?: string) => Promise<{ pending: unknown; transcript: unknown }>;
    waitForCompletion: (signal: AbortSignal) => Promise<void>;
    observe: () => Promise<{ status: string; error?: string; stopReason?: string }>;
    invalidateAccepted: () => Promise<void>;
    handToAnotherPerson: () => Promise<void>;
  }) => Promise<void | (() => Promise<void>)>,
  sameSession = false,
  requesterOrigin?: DeliveryContext,
  ownHelper = false,
) {
  const context = kernel.gatewayRequestContext;
  const cfg = context.getRuntimeConfig();
  // A notice to a channel needs operator.write, which the guest role doesn't have.
  const roleName = requesterOrigin ? "none" : "view";
  const role = expectDefined(cfg.gateway?.roles?.definitions?.[roleName], "requester role");
  await prepareGatewayReplyRuntimeForTest({ force: true, config: cfg });
  agentCommandMock.mockReset();
  const runId = randomUUID();
  const parent = `agent:main:dashboard:followup-parent-${runId}`;
  const child = `agent:main:${ownHelper ? "subagent" : "dashboard"}:followup-child-${runId}`;
  const foreign = `agent:main:dashboard:followup-foreign-${runId}`;
  const client = roleClient(roleName, `followup-owner-${runId}`);
  client.connect.scopes = [...role.scopes];
  const profileId = expectDefined(client.authenticatedUserProfile, "original person").profileId;
  for (const [sessionKey, creatorId] of [
    [parent, profileId],
    [child, profileId],
    [foreign, "another-person"],
  ] as const) {
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId: sessionKey,
        lifecycleRevision: "retained-generation",
        updatedAt: 1,
        visibility: "shared",
        status: "done",
        createdVia: "operator",
        createdActor: { type: "human", source: "profile", id: creatorId },
        sandbox: "required",
        ...(sessionKey === child ? { spawnedBy: parent, parentSessionId: parent } : {}),
      },
    );
  }
  const readInput = async (sessionKey = sameSession ? parent : child) => {
    const scope = {
      agentId: "main",
      sessionKey,
      sessionId: sessionKey,
      storePath: (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).storePath,
    };
    return {
      pending: await pendingInputs.listSessionPendingInputs(scope),
      transcript: await loadTranscriptEvents(scope),
    };
  };
  const source = new AbortController();
  const captured = expectDefined(
    await prepareGatewayOperatorRunAuthority({
      client,
      context,
      sourceAuthority: {
        signal: source.signal,
        assertCurrent: () => source.signal.throwIfAborted(),
      },
    }),
    "guest authority",
  );
  const executionModule = await import("./agent-turn/agent-run-execution-phase.js");
  const execute = executionModule.startAgentRunExecution;
  const completed = createDeferred();
  const executions: Promise<void>[] = [];
  const execution = vi
    .spyOn(executionModule, "startAgentRunExecution")
    .mockImplementation((params) => {
      const pending = execute(params);
      executions.push(pending);
      if (params.runId === runId) {
        completed.resolve(pending);
      }
      return pending;
    });
  try {
    const afterSender = await withPluginRuntimeGatewayRequestScope(
      { client, context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
      () =>
        withPersonalToolTurn(
          {
            owner: {
              profileId,
              senderId: "followup-owner",
              name: "Followup owner",
              operatorAuthority: captured.authority,
            },
            sessionKey: parent,
            sessionId: parent,
          },
          async () => {
            const tool = createSessionsSendTool({
              config: cfg,
              agentSessionKey: parent,
              ...(sameSession || ownHelper ? {} : { completionOwner: "caller" as const }),
              idempotencyKey: runId,
              requesterOrigin,
            });
            return await run({
              send: (sessionKey = sameSession ? parent : child, args = {}) =>
                tool.execute("followup-child", {
                  sessionKey,
                  mode: "followup",
                  message: MESSAGE,
                  timeoutSeconds: 0,
                  ...args,
                }),
              revoke: () => source.abort(new Error("followup source revoked")),
              profileId,
              child,
              parent,
              foreign,
              runId,
              readInput,
              waitForCompletion: (signal) => withinTest(completed.promise, signal),
              observe: () =>
                expectDefined(context.lifecycleRuntime, "Gateway lifecycle observer").waitForAgent({
                  runId,
                  timeoutMs: 1,
                }),
              invalidateAccepted: async () => {
                const current = await loadSessionEntryAsync(parent, { agentId: "main" });
                await replaceSessionEntry(
                  { agentId: "main", sessionKey: parent },
                  {
                    ...expectDefined(current.entry, "current accepted session"),
                    sessionId: randomUUID(),
                    lifecycleRevision: randomUUID(),
                  },
                );
              },
              handToAnotherPerson: async () => {
                const current = await loadSessionEntryAsync(parent, { agentId: "main" });
                await replaceSessionEntry(
                  { agentId: "main", sessionKey: parent },
                  {
                    ...expectDefined(current.entry, "current accepted session"),
                    visibility: "private",
                    createdActor: { type: "human", source: "profile", id: "another-person" },
                  },
                );
              },
            });
          },
        ),
    );
    if (afterSender) {
      await afterSender();
    }
  } finally {
    await Promise.allSettled(executions);
    execution.mockRestore();
    captured.release();
  }
}

it("persists narrow followups but denies raw agent calls", async ({ signal }) => {
  await withFollowup(async ({ send, profileId, child, runId, readInput, waitForCompletion }) => {
    agentCommandMock.mockImplementation(acceptGuestInput);
    await expect(send()).resolves.toMatchObject({ details: { status: "accepted", runId } });
    await waitForCompletion(signal);
    const command = agentCommandMock.mock.calls[0]?.[0] as IngressCommand;
    expect(command).toMatchObject({ sessionKey: child, sessionId: child });
    expect(command.operatorAuthority).toMatchObject({
      profileId,
      scopes: expect.arrayContaining(["operator.sessions.write"]),
      rolePolicy: { sandboxRequired: true },
    });
    expect(command.operatorAuthority?.scopes).not.toContain("operator.write");
    const accepted = await readInput();
    expect(JSON.stringify(accepted.transcript)).toContain(MESSAGE);
    await expect(
      dispatchGatewayMethodInProcess("agent", {
        sessionKey: child,
        expectedExistingSessionId: child,
        expectedExistingSessionLifecycleRevision: "retained-generation",
        message: "Unbound input",
        idempotencyKey: "unbound-run",
      }),
    ).rejects.toThrow("missing scope: operator.write");
    expect(await readInput()).toEqual(accepted);
    expect(agentCommandMock).toHaveBeenCalledOnce();
  });
});

it.for(["success", "failure", "cancelled"] as const)(
  "settles a guest's accepted same-session followup with its actual %s outcome",
  async (outcome, { signal }) => {
    const warnings: unknown[] = [];
    const delivery = vi.spyOn(replyDelivery, "runSessionsSendA2AFlow");
    setLoggerOverride({ level: "warn", consoleLevel: "silent" });
    getLogger().attachTransport((record) => {
      warnings.push(record);
    });
    try {
      await withFollowup(async ({ send, parent, runId, readInput, waitForCompletion, observe }) => {
        agentCommandMock.mockImplementation(async (command) => {
          await persistApprovedInput(command);
          if (outcome === "failure" && command.runId === runId) {
            throw new Error("The saved review could not be read.");
          }
          if (outcome === "cancelled" && command.runId === runId) {
            throw createAgentRunDirectAbortError("rpc");
          }
          const { terminalReply } = prepareAgentRunTerminalReply({ rawText: "Review complete." });
          return {
            payloads: [{ text: "Review complete.", mediaUrl: null }],
            meta: { durationMs: 1, terminalReply },
          };
        });
        await expect(send()).resolves.toMatchObject({
          details: {
            status: "accepted",
            runId,
            targetDisposition: "queued",
            delivery: { status: "pending" },
          },
        });
        return async () => {
          await waitForCompletion(signal);
          expect((await waitForGatewayActiveWork(10_000)).drained).toBe(true);
          expect(agentCommandMock).toHaveBeenCalledOnce();
          expect(agentCommandMock.mock.calls[0]?.[0]).toMatchObject({ sessionKey: parent, runId });
          const accepted = await readInput();
          expect(JSON.stringify(accepted.transcript)).toContain(MESSAGE);
          expect(JSON.stringify(accepted.transcript)).not.toContain("missing scope");
          expect(JSON.stringify(warnings)).not.toContain("sessions_send reply flow failed");
          expect(JSON.stringify(warnings)).not.toContain(
            "sessions_send reply flow admission failed",
          );
          expect(delivery).toHaveBeenCalledOnce();
          expect(delivery.mock.calls[0]?.[0].reply).toMatchObject(
            {
              success: { status: "ok", replyText: "Review complete." },
              failure: { status: "error", error: "The saved review could not be read." },
              cancelled: { status: "error", stopReason: "rpc" },
            }[outcome],
          );
          if (outcome === "success") {
            expect((await observe()).status).toBe("ok");
          } else if (outcome === "failure") {
            expect(await observe()).toMatchObject({
              status: "error",
              error: "The saved review could not be read.",
            });
          } else {
            expect(await observe()).toMatchObject({ status: "error", stopReason: "rpc" });
          }
        };
      }, true);
    } finally {
      delivery.mockRestore();
      resetLogger();
      setLoggerOverride({ level: "silent", consoleLevel: "silent" });
    }
  },
);

it.for([
  { change: "nothing changes", notices: 1 },
  { change: "the chat is replaced", notices: 0 },
  { change: "the sender's access ends", notices: 0 },
  { change: "the chat goes to another person", notices: 0 },
] as const)(
  "sends a late self-followup notice $notices times when $change",
  async ({ change, notices }, { signal }) => {
    const gate = createEnteredGate();
    const sendText = vi.fn(async () => ({ channel: "feishu", messageId: "late-notice" }));
    setTestPluginRegistry(
      createTestRegistry([
        {
          pluginId: "feishu",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "feishu",
            outbound: {
              deliveryMode: "direct",
              resolveTarget: ({ to }) => ({ ok: true, to: to ?? "" }),
              sendText,
            },
            messaging: { normalizeTarget: (raw) => raw },
          }),
        },
      ]),
    );
    try {
      await withFollowup(
        async (chat) => {
          const { send, runId, waitForCompletion } = chat;
          agentCommandMock.mockImplementation(async (input) => {
            await persistApprovedInput(input);
            await gate.hold();
            throw new Error("The accepted review failed after its requester changed.");
          });
          await expect(send()).resolves.toMatchObject({
            details: {
              status: "accepted",
              runId,
              targetDisposition: "queued",
              delivery: { status: "pending" },
            },
          });
          return async () => {
            await withinTest(gate.entered, signal);
            if (change === "the chat is replaced") {
              await chat.invalidateAccepted();
            } else if (change === "the sender's access ends") {
              chat.revoke();
            } else if (change === "the chat goes to another person") {
              await chat.handToAnotherPerson();
            }
            gate.release();
            await waitForCompletion(signal);
            expect((await waitForGatewayActiveWork(10_000)).drained).toBe(true);
            expect(agentCommandMock).toHaveBeenCalledOnce();
            expect(sendText).toHaveBeenCalledTimes(notices);
          };
        },
        true,
        { channel: "feishu", to: "user:reviewer" },
      );
    } finally {
      gate.release();
      resetTestPluginRegistry();
    }
  },
);

it("rejects an unrelated target without persisting or executing input", async () => {
  await withFollowup(async ({ send, foreign, readInput }) => {
    const before = await readInput(foreign);
    await expect(send(foreign)).resolves.toMatchObject({ details: { status: "forbidden" } });
    expect(await readInput(foreign)).toEqual(before);
    expect(agentCommandMock).not.toHaveBeenCalled();
  });
});

it("returns a delivered send as accepted when the guest may not wait for its reply", async ({
  signal,
}) => {
  await withFollowup(async ({ send, runId, waitForCompletion }) => {
    const finish = createDeferred();
    agentCommandMock.mockImplementation(async (input) => {
      await persistApprovedInput(input);
      await finish.promise;
      return { payloads: [], meta: { durationMs: 1 } };
    });
    try {
      const sent = (await send(undefined, { timeoutSeconds: 30 })) as {
        details: Record<string, unknown>;
      };
      expect(sent.details).toMatchObject({
        status: "accepted",
        runId,
        targetDisposition: "queued",
        delivery: { status: "skipped" },
        replyWait: {
          status: "unavailable",
          reason: expect.stringContaining("sessions_history"),
        },
      });
      expect(sent.details).not.toHaveProperty("sentBeforeError");
      expect(JSON.stringify(sent.details)).not.toContain("operator.write");
    } finally {
      finish.resolve();
    }
    await waitForCompletion(signal);
  });
});

it("returns the answer of a guest's own helper to the waiting guest", async ({ signal }) => {
  await withFollowup(
    async ({ send, runId, waitForCompletion }) => {
      agentCommandMock.mockImplementation(async (input) => {
        await persistApprovedInput(input);
        const { terminalReply } = prepareAgentRunTerminalReply({ rawText: "Review complete." });
        return {
          payloads: [{ text: "Review complete.", mediaUrl: null }],
          meta: { durationMs: 1, terminalReply },
        };
      });
      await expect(send(undefined, { timeoutSeconds: 30 })).resolves.toMatchObject({
        details: { status: "ok", runId, reply: "Review complete." },
      });
      await waitForCompletion(signal);
      expect(agentCommandMock).toHaveBeenCalledOnce();
    },
    false,
    undefined,
    true,
  );
});

it("delivers a guest send with a reply wait exactly once", async ({ signal }) => {
  await withFollowup(async ({ send, runId, readInput, waitForCompletion }) => {
    agentCommandMock.mockImplementation(acceptGuestInput);
    await expect(send(undefined, { timeoutSeconds: 30 })).resolves.toMatchObject({
      details: { runId },
    });
    await waitForCompletion(signal);
    expect(agentCommandMock).toHaveBeenCalledOnce();
    expect(JSON.stringify((await readInput()).transcript).split(MESSAGE)).toHaveLength(2);
  });
});

it("retains an admitted followup through runtime preparation after access revocation", async ({
  signal,
}) => {
  await withFollowup(async ({ send, revoke, readInput, waitForCompletion }) => {
    agentCommandMock.mockImplementation(acceptGuestInput);
    const gate = createEnteredGate();
    const load = preparedRuntime.loadPublishedGatewayReplyDispatchRuntime;
    const held = vi
      .spyOn(preparedRuntime, "loadPublishedGatewayReplyDispatchRuntime")
      .mockImplementationOnce(async (params) => {
        const runtime = await load(params);
        await gate.hold();
        return runtime;
      });
    const stage = vi.spyOn(pendingInputs, "stageSessionPendingInput");
    const sending = send();
    const settled = sending.catch(() => undefined);
    try {
      await gate.waitForEntry(settled, "Followup ended before real runtime preparation", signal);
      revoke();
      gate.release();
      await expect(sending).resolves.toMatchObject({ details: { status: "accepted" } });
      await waitForCompletion(signal);
      expect(stage).toHaveBeenCalledOnce();
      expect(agentCommandMock).toHaveBeenCalledOnce();
      expect(JSON.stringify((await readInput()).transcript)).toContain(MESSAGE);
    } finally {
      gate.release();
      await settled;
      held.mockRestore();
      stage.mockRestore();
    }
  });
});
