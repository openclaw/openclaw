import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../agents/run-termination.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../../infra/device-identity-async.js";
import * as sessionLifecycle from "../../sessions/session-controller.lifecycle.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { admitChatSend } from "./chat-send-admission.js";
import { prepareChatAdmission } from "./chat-send-admission.test-support.js";
import { expectRpcError } from "./rpc-response.test-support.js";

const logMocks = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/chat-abort" ? { ...logger, info: logMocks.info } : logger;
    },
  };
});

it.aroundEach((runTest) =>
  withOpenClawTestState({ label: "chat-admission" }, async () => {
    await loadOrCreateProcessDeviceIdentityAsync();
    await runTest();
  }),
);

const mainAgents = () => ({ ownership: "explicit" as const, entries: { main: {} } });
function seedSession(sessionKey: string, sessionId: string) {
  replaceSessionEntrySync({ agentId: "main", sessionKey }, { sessionId, updatedAt: 1 });
}

async function prepareLocalAdmission(name: string, getRuntimeConfig: () => OpenClawConfig) {
  const cfg = getRuntimeConfig();
  setRuntimeConfigSnapshot(cfg, cfg);
  const sessionKey = `agent:main:dashboard:${name}`;
  const runId = `${name}-input`;
  seedSession(sessionKey, `${name}-session`);
  const context = createDirectChatContext({ getRuntimeConfig });
  const { request, session } = await prepareChatAdmission({
    client: null,
    params: { sessionKey, message: "Keep this input", idempotencyKey: runId },
    context,
  });
  return { request, session, context, runId, sessionKey, client: null, respond: vi.fn() };
}

function cleanupAdmission(
  admitted: Awaited<ReturnType<typeof admitChatSend>> | undefined,
  runId: string,
) {
  if (admitted?.ok) {
    admitted.value.cleanupAdmittedRun();
  }
  clearAgentRunContext(runId);
}

it.each(["restart", "stop", "interruption", "timeout"] as const)(
  "preserves client retry only when an unstarted chat admission is interrupted by %s",
  async (reason) => {
    const cfg: OpenClawConfig = { agents: mainAgents() };
    const params = await prepareLocalAdmission("pending-restart", () => cfg);
    const { session, sessionKey, context, runId, respond } = params;
    const target = {
      scope: session.storePath,
      identities: [sessionKey, session.backingSessionId],
    };
    const entered = createDeferred();
    const release = createDeferred();
    const blocker = sessionLifecycle.runSessionMutation({
      ...target,
      prepare: async () => {
        entered.resolve();
        await release.promise;
      },
      run: async () => {},
    });
    await entered.promise;
    const queued = createDeferred();
    const begin = sessionLifecycle.beginSessionEffect;
    using observation = vi.spyOn(sessionLifecycle, "beginSessionEffect");
    observation.mockImplementationOnce((effect) => {
      const admission = begin(effect);
      queued.resolve();
      return admission;
    });
    const pending = admitChatSend(params);
    let retried: Awaited<ReturnType<typeof admitChatSend>> | undefined;
    try {
      await awaitGateBeforeSettlement(queued.promise, pending, "chat skipped pending admission");
      await sessionLifecycle.startSessionControllerInterruption({
        ...target,
        reason:
          reason === "restart"
            ? createAgentRunRestartAbortError()
            : reason === "stop"
              ? createAgentRunDirectAbortError("rpc")
              : reason === "timeout"
                ? Object.assign(new Error("Session work timed out"), { name: "TimeoutError" })
                : new Error("Session effect interrupted"),
      }).released;
      expect(await pending).toMatchObject({ ok: false });
      expect(rpcSourceTesting.has(runId)).toBe(false);
      expect(context.dedupe.has(session.pendingChatSendKey)).toBe(false);
      if (reason === "restart") {
        expectRpcError(respond, {
          code: "UNAVAILABLE",
          retryable: true,
          details: { reason: "gateway-restarting" },
        });
        expect(context.chatRunState.hasAbortMarker(runId)).toBe(false);
        expect(context.dedupe.has(`chat:${runId}`)).toBe(false);
        release.resolve();
        await blocker;
        retried = await admitChatSend(params);
        expect(retried.ok).toBe(true);
      } else {
        expect(respond).toHaveBeenCalledWith(
          true,
          expect.objectContaining({
            runId,
            status: "timeout",
            stopReason: reason === "stop" ? "rpc" : reason === "timeout" ? "timeout" : "aborted",
          }),
          undefined,
          expect.objectContaining({ cached: true }),
        );
        expect(context.chatRunState.hasAbortMarker(runId)).toBe(true);
      }
    } finally {
      release.resolve();
      await blocker;
      await pending;
      cleanupAdmission(retried, runId);
    }
  },
);

// A reservation that expires while admission waits cancels the run as a timeout, and says so.
it("names the timeout when a pending chat reservation expires before admission", async () => {
  const cfg: OpenClawConfig = { agents: mainAgents() };
  const params = await prepareLocalAdmission("pending-expiry", () => cfg);
  const { session, sessionKey, runId } = params;
  const target = { scope: session.storePath, identities: [sessionKey, session.backingSessionId] };
  const entered = createDeferred();
  const release = createDeferred();
  const blocker = sessionLifecycle.runSessionMutation({
    ...target,
    prepare: async () => {
      entered.resolve();
      await release.promise;
    },
    run: async () => {},
  });
  await entered.promise;
  const queued = createDeferred();
  const begin = sessionLifecycle.beginSessionEffect;
  using observation = vi.spyOn(sessionLifecycle, "beginSessionEffect");
  observation.mockImplementationOnce((effect) => {
    const admission = begin(effect);
    queued.resolve();
    return admission;
  });
  logMocks.info.mockClear();
  const pending = admitChatSend(params);
  try {
    await awaitGateBeforeSettlement(queued.promise, pending, "chat skipped pending admission");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60_000);
    release.resolve();
    await blocker;
    expect(await pending).toMatchObject({ ok: false });
    expect(logMocks.info.mock.calls).toEqual([
      [`chat run cancelled cause=timeout sessionKey=${sessionKey} runId=${runId}`],
    ]);
  } finally {
    vi.useRealTimers();
    release.resolve();
    await blocker;
    await pending;
    cleanupAdmission(undefined, runId);
  }
});

it.each<[name: string, patch: OpenClawConfig, allowed: boolean]>([
  [
    "unrelated plugin settings",
    {
      plugins: {
        entries: {
          "memory-core": {
            config: { memoryPolicy: { excludeSessions: { chatTypes: ["group"] } } },
          },
        },
      },
    },
    true,
  ],
  [
    "selected model",
    { agents: { ...mainAgents(), defaults: { model: { primary: "openai/changed" } } } },
    false,
  ],
  ["tool policy", { tools: { deny: ["exec"] } }, false],
  ["global plugin enablement", { plugins: { enabled: false } }, false],
  ["plugin allowlist", { plugins: { allow: ["memory-core"] } }, false],
  ["plugin denylist", { plugins: { deny: ["openai"] } }, false],
  ["harness enablement", { plugins: { entries: { codex: { enabled: false } } } }, false],
  ["plugin slot", { plugins: { slots: { contextEngine: "other" } } }, false],
])("rechecks prepared chat facts across a reload of %s", async (_name, patch, allowed) => {
  const cfg: OpenClawConfig = {
    agents: mainAgents(),
    plugins: {
      entries: {
        "memory-core": { config: { memoryPolicy: { excludeSessions: { chatTypes: [] } } } },
        codex: { enabled: true },
      },
    },
  };
  let currentConfig = cfg;
  const params = await prepareLocalAdmission("reload-preparation", () => currentConfig);
  currentConfig = {
    ...cfg,
    ...patch,
    plugins: {
      ...cfg.plugins,
      ...patch.plugins,
      entries: { ...cfg.plugins?.entries, ...patch.plugins?.entries },
    },
  };
  setRuntimeConfigSnapshot(currentConfig, currentConfig);
  let admitted: Awaited<ReturnType<typeof admitChatSend>> | undefined;
  try {
    admitted = await admitChatSend(params);
    expect(admitted.ok).toBe(allowed);
    if (!allowed) {
      expectRpcError(params.respond, {
        message: expect.stringContaining("Session preparation changed"),
      });
    }
  } finally {
    cleanupAdmission(admitted, params.runId);
  }
});
