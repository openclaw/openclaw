import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { prepareEmbeddedRunSession } from "../../agents/embedded-agent-runner/run/session-bootstrap.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../../config/sessions/session-sqlite-target.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as nodeSqlite from "../../infra/node-sqlite.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { createAgentDatabaseStartupObservation } from "../../state/agent-database-startup-observation.js";
import { unregisterOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  isOpenClawAgentDatabaseOpen,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import type { RespondFn } from "../server-methods/response-types.js";
import { prepareAgentRequestPreflight } from "./agent-request-preflight.js";
import { prepareAgentRequestRouting } from "./agent-request-routing.js";
import { createAgentTurnIo } from "./io.js";

async function route(
  cfg: OpenClawConfig,
  request: Parameters<typeof prepareAgentRequestRouting>[0]["request"],
  refused?: RespondFn,
) {
  const respond = refused ?? vi.fn<RespondFn>();
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  const preflight = expectDefined(
    await prepareAgentRequestPreflight({
      request,
      context,
      client: null,
      io: createAgentTurnIo(respond),
    }),
    "agent request preflight",
  );
  const routing = await prepareAgentRequestRouting({
    ...preflight,
    context,
    respond,
    isRawModelRun: false,
    agentDedupeKeys: [`agent:${request.idempotencyKey}`],
    reserveDedupe: vi.fn(),
    bindDedupeSessionTarget: vi.fn(),
    clearDedupe: vi.fn(),
    authorizeSession: async () => null,
  });
  if (!refused) {
    expect(respond).not.toHaveBeenCalled();
  }
  return routing;
}

it.each([
  { chat: "existing", create: false, sessionId: "first", runs: true },
  { chat: "missing", create: false, sessionId: undefined, runs: false },
  { chat: "missing", create: undefined, sessionId: undefined, runs: true },
])(
  "routes to a $chat chat with createSessionIfMissing=$create",
  async ({ create, sessionId, runs }) => {
    await withOpenClawTestState({ label: "missing-session" }, async (state) => {
      const storePath = state.statePath("sessions.json");
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        session: { store: storePath },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      try {
        const sessionKey = "agent:main:resend";
        if (sessionId) {
          await replaceSessionEntry(
            { agentId: "main", storePath, sessionKey },
            { sessionId, updatedAt: 1 },
          );
        }
        const respond = vi.fn<RespondFn>();
        const routing = await route(
          cfg,
          {
            message: "hello",
            sessionKey,
            createSessionIfMissing: create,
            idempotencyKey: "resend",
          },
          respond,
        );
        expect(Boolean(routing)).toBe(runs);
        if (!runs) {
          expect(respond).toHaveBeenCalledExactlyOnceWith(
            false,
            undefined,
            expect.objectContaining({
              message: expect.stringContaining("did not start a turn."),
            }),
          );
        }
      } finally {
        clearRuntimeConfigSnapshot();
      }
    });
  },
);

it("checks access to a chat found by session ID before waking recovery", async () => {
  await withOpenClawTestState({ label: "session-id-recovery" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      session: { store: state.statePath("sessions.json") },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    try {
      const sessionKey = "agent:main:waiting";
      const target = { agentId: "main", storePath: cfg.session?.store, sessionKey };
      const ready = { sessionId: "waiting-id", updatedAt: 1 };
      const pending = { ...ready, pendingProjectGitUrl: "https://example.com/project.git" };
      await replaceSessionEntry(target, pending);
      const unavailable = new GatewayOperatorAccessUnavailableError();
      const recovery = createAgentDatabaseStartupObservation(
        new Map(),
        new AbortController().signal,
      );
      const prioritize = vi.fn();
      const settled = new Promise<void>(() => {});
      const resume = Object.assign(
        vi.fn(async () => {
          await replaceSessionEntry(target, ready);
        }),
        { settled },
      );
      resume.mockRejectedValueOnce(unavailable);
      recovery.registerInputRecovery("main", {
        sessions: new Map([[sessionKey, Promise.resolve()]]),
        completion: new Promise(() => {}),
        prioritize,
        deferred: new Map([[sessionKey, resume]]),
      });
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      context.agentDatabaseStartup = recovery;
      context.resolveGatewayContext = () => context;
      const respond = vi.fn();
      const request = {
        message: "hello",
        agentId: "main",
        sessionId: "waiting-id",
        idempotencyKey: "waiting",
      };
      const preflight = expectDefined(
        await prepareAgentRequestPreflight({
          request,
          context,
          client: null,
          io: createAgentTurnIo(respond),
        }),
        "agent request preflight",
      );
      const routeAs = (refusal: ErrorShape | null) =>
        prepareAgentRequestRouting({
          ...preflight,
          context,
          respond,
          isRawModelRun: false,
          agentDedupeKeys: ["agent:waiting"],
          reserveDedupe: vi.fn(),
          bindDedupeSessionTarget: vi.fn(),
          clearDedupe: vi.fn(),
          authorizeSession: async () => refusal,
        });
      const refusal = errorShape(ErrorCodes.FORBIDDEN, "No access to this chat.");
      expect(await routeAs(refusal)).toBeUndefined();
      expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, refusal);
      expect.soft(prioritize).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      await expect(routeAs(null)).rejects.toBe(unavailable);
      expect(resume).toHaveBeenCalledOnce();
      expect(await routeAs(null)).toMatchObject({ requestedSessionKey: sessionKey });
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });
});

it("preserves exact, padded, case-insensitive, omitted and blank agent selectors", async () => {
  await withOpenClawTestState({ label: "agent-selector-routing" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {}, work: {} },
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    try {
      for (const [agentId, expectedAgentId, requestedSessionKey] of [
        ["work", "work", "agent:work:main"],
        [" work ", "work", "agent:work:main"],
        ["WORK", "work", "agent:work:main"],
        [undefined, "main", undefined],
        [" ", "main", undefined],
      ]) {
        expect(
          await route(cfg, {
            message: "hello",
            ...(agentId === undefined ? {} : { agentId }),
            deliver: false,
            idempotencyKey: "raw-selector-control",
          }),
        ).toMatchObject({
          agentId: expectedAgentId,
          requestedSessionKey,
        });
      }
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });
});

it.each([
  { caller: "creation", createSessionIfMissing: false },
  { caller: "creation", createSessionIfMissing: true },
  { caller: "Gateway", createSessionIfMissing: false },
  { caller: "Gateway", createSessionIfMissing: true },
  { caller: "embedded", createSessionIfMissing: false },
])(
  "routes $caller session IDs (createSessionIfMissing=$createSessionIfMissing)",
  async ({ caller, createSessionIfMissing }) => {
    await withOpenClawTestState({ label: "session-id-routing" }, async (state) => {
      const storePath = state.statePath("sessions.json");
      const cfg: OpenClawConfig = {
        agents:
          caller === "creation"
            ? { entries: { main: {} } }
            : { ownership: "explicit", entries: { main: {}, ops: {} } },
        session: { store: storePath },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      try {
        if (caller === "creation") {
          await replaceSessionEntry(
            { agentId: "main", storePath, sessionKey: "agent:main:existing" },
            { sessionId: "existing-id", updatedAt: 1 },
          );
          expect(
            await route(cfg, {
              message: "start a named session",
              agentId: "main",
              sessionId: "new-id",
              createSessionIfMissing,
              idempotencyKey: "creation",
            }),
          ).toMatchObject({
            agentId: "main",
            requestedSessionId: "new-id",
            requestedSessionKey: createSessionIfMissing ? "agent:main:explicit:new-id" : undefined,
          });
          return;
        }
        const sessionKey = caller === "embedded" ? "unknown" : "global";
        for (const agentId of ["main", "ops"]) {
          await replaceSessionEntry(
            { agentId, storePath, sessionKey },
            { sessionId: `${agentId}-session`, updatedAt: 1 },
          );
          const target = resolveSqliteTargetFromSessionStorePath(storePath, { agentId });
          await closeOpenClawAgentDatabaseByPathAsync(target.path);
          unregisterOpenClawAgentDatabase({ agentId, path: target.path });
          expect(isOpenClawAgentDatabaseOpen(target.path)).toBe(false);
        }
        const openDatabase = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
        if (caller === "Gateway") {
          expect(
            await route(cfg, {
              message: "resume",
              sessionId: "ops-session",
              createSessionIfMissing,
              idempotencyKey: "lookup",
            }),
          ).toMatchObject({ agentId: "ops", requestedSessionKey: sessionKey });
        } else {
          const prepared = await prepareEmbeddedRunSession({
            config: cfg,
            sessionId: "ops-session",
            sessionFile: sessionKey,
            workspaceDir: state.workspaceDir,
            prompt: "resume",
            runId: "lookup",
            timeoutMs: 1000,
          });
          expect(prepared.params).toMatchObject({ sessionKey, agentId: "ops" });
        }
        expect(openDatabase).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        clearRuntimeConfigSnapshot();
      }
    });
  },
);
