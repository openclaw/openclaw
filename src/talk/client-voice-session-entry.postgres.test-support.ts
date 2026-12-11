import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { threadId } from "node:worker_threads";
import pg from "pg";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../agents/embedded-agent-runner/runs.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { CapturedSessionEntryReadSource } from "../config/sessions/session-entry-read-source.types.js";
import { createChatRunState } from "../gateway/server-chat-state.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import type { DedupeEntry } from "../gateway/server-shared.js";
import { prepareTalkClientControlAuthority } from "../gateway/talk/client-agent-consult.js";
import { resolveTalkAgentConsultAuthority } from "../gateway/talk/client-tool-authority.js";
import { talkClientHandlers } from "../gateway/talk/handlers/client.js";
import { prepareTalkSessionTarget } from "../gateway/talk/session-target.js";
import {
  installDatabaseProcessRole,
  withEngineStoreAdmission,
} from "../infra/database-engine/admission-scope.js";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawAgentDatabaseByPath,
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { consultRealtimeVoiceAgent } from "./agent-consult-runtime.js";
import { controlTalkAgentRun } from "./agent-run-control.js";
import { assertClientVoiceSessionOpen } from "./client-voice-session-read.js";
import { ensureClientVoiceAgentSessionEntry } from "./client-voice-session-write.js";
import {
  createOrResumeClientVoiceSession,
  registerClientVoiceConsultRun,
  resolveClientVoiceRunBinding,
} from "./client-voice-session.js";

const engine = process.argv[2];
Error.stackTraceLimit = 30;
assert(engine === "postgres" || engine === "sqlite");
assert.equal(threadId, 0);
const connection = process.env.OPENCLAW_TEST_TALK_ENTRY_PG_CONNECTION;
const stateDir = process.env.OPENCLAW_STATE_DIR;
assert(connection);
assert(stateDir);
installDatabaseProcessRole("gateway");
installDatabaseEngineSelection({
  effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine } }),
  ...(engine === "postgres" ? { postgres: { connection, schemaPrefix: "talk_entry" } } : {}),
});
const config = { agents: { ownership: "explicit" as const, entries: { warm: {}, cold: {} } } };
setRuntimeConfigSnapshot(config);

const agentPaths = ["warm", "cold"].map((agentId) => resolveOpenClawAgentSqlitePath({ agentId }));
try {
  // Bootstrap alone has synchronous admission; the runtime entry writer below does not.
  const state = withEngineStoreAdmission(() => openOpenClawStateDatabase());
  withEngineStoreAdmission(() => {
    const warm = openOpenClawAgentDatabase({ agentId: "warm" });
    closeOpenClawAgentDatabaseByPath(warm.path);
  });
  const assertSqlBoundary = () => {
    const query = () => state.db.prepare("SELECT 1").get();
    if (engine === "postgres") {
      assert.throws(query, /PostgreSQL connections must run in a worker/);
    } else {
      assert.doesNotThrow(query);
    }
  };
  assertSqlBoundary();
  assert.equal(existsSync(resolveOpenClawAgentSqlitePath({ agentId: "cold" })), false);
  for (const agentId of ["warm", "cold"]) {
    const sessionKey = `agent:${agentId}:voice-regression`;
    let committedSource: CapturedSessionEntryReadSource | undefined;
    const sessionId = await ensureClientVoiceAgentSessionEntry({
      agentId,
      sessionKey,
      onCommittedSource: (source, entry) => {
        assert.equal(typeof entry.sessionId, "string");
        committedSource = source;
      },
    });
    assert(
      committedSource,
      "entry identity and physical source must publish before startup returns",
    );
    assert.equal(committedSource.agentId, agentId);
    assert.equal(
      (await readSessionEntryReadOnlyInWorker({ agentId, sessionKey }))?.sessionId,
      sessionId,
    );
    assert.equal(await ensureClientVoiceAgentSessionEntry({ agentId, sessionKey }), sessionId);
    const voiceSessionId = await createOrResumeClientVoiceSession({
      agentId,
      sessionKey,
      origin: "client",
      transcriptCapable: true,
    });
    assert.equal(
      await assertClientVoiceSessionOpen({ agentId, sessionKey, voiceSessionId }),
      "client",
    );
    const runs: Array<{ sessionId: string; sessionKey?: string }> = [];
    const sessionTarget = await prepareTalkSessionTarget(config, sessionKey);
    const method = "talk.client.toolCall";
    const rpcCallId = `rpc-consult-${agentId}`;
    const dedupe = new Map<string, DedupeEntry>();
    const rawDedupeGet = dedupe.get.bind(dedupe);
    // Replay the internal chat.send dedupe slot after prepareVoiceSession + prepareChatSendSession
    // complete against real storage so no detached LLM turn starts in the probe child.
    dedupe.get = (key) =>
      rawDedupeGet(key) ??
      (key.startsWith("chat:talk-")
        ? {
            ts: Date.now(),
            ok: true,
            payload: { runId: key.slice("chat:".length), status: "in_flight" },
          }
        : undefined);
    const noopLog = () => {};
    const context = {
      getRuntimeConfig: () => config,
      getCommittedRuntimeConfig: () => config,
      resolveGatewayContext: undefined,
      chatRunState: createChatRunState(),
      dedupe,
      logGateway: {
        debug: noopLog,
        info: noopLog,
        warn: noopLog,
        error: noopLog,
      },
    } as unknown as GatewayRequestContext;
    let ackedRunId: string | undefined;
    let releaseConsultRun: (() => void) | undefined;
    try {
      assert.equal(getOpenClawAgentDatabaseIfOpen({ agentId }), undefined);
      await talkClientHandlers[method]!({
        req: { type: "req", id: rpcCallId, method },
        params: {
          sessionKey,
          ...(agentId === "warm" ? { voiceSessionId } : {}),
          callId: rpcCallId,
          name: "openclaw_agent_consult",
          args: { question: "What is on my calendar?" },
        },
        context,
        client: null,
        isWebchatConnect: () => false,
        sessionMutationAuthorization: {
          talkSessionTarget: sessionTarget,
          assertCurrent: () => sessionTarget.assertCurrent(config),
          assertTargetCurrent: () => sessionTarget.assertCurrent(config),
        },
        respond(ok, result, error) {
          assert.equal(
            ok,
            true,
            error ? `${error.code}: ${error.message}` : "talk.client.toolCall must succeed",
          );
          assert.partialDeepStrictEqual(result, {
            agentId,
            agentSessionKey: sessionKey,
          });
          ackedRunId = (result as { runId?: string }).runId;
        },
      });
      assert.equal(getOpenClawAgentDatabaseIfOpen({ agentId }), undefined);
      assert(
        typeof ackedRunId === "string" && ackedRunId.startsWith("talk-"),
        "talk.client.toolCall must acknowledge a runId",
      );
      releaseConsultRun = await registerClientVoiceConsultRun({
        agentId,
        sessionKey,
        voiceSessionId,
        runId: ackedRunId,
        config,
        source: {
          storePath: sessionTarget.storePath,
          assertCurrent: () => sessionTarget.assertCurrent(config),
        },
      });
      assert.equal(getOpenClawAgentDatabaseIfOpen({ agentId }), undefined);
      assert.deepEqual(resolveClientVoiceRunBinding(ackedRunId), {
        agentId,
        sessionKey,
        voiceSessionId,
      });
    } finally {
      releaseConsultRun?.();
    }
    const started = createDeferredCore<{ runId: string; operation: ReplyOperation }>();
    const finish = createDeferredCore();
    const steered: string[] = [];
    const consult = consultRealtimeVoiceAgent({
      cfg: config,
      agentRuntime: {
        ...createPluginRuntime().agent,
        runEmbeddedAgent: async (request) => {
          runs.push({ sessionId: request.sessionId, sessionKey: request.sessionKey });
          // Hold the consult's run open so a second utterance can steer it.
          await withSessionTurn(
            { sessionKey, sessionId, agentId, storePath: sessionTarget.storePath },
            async (operation) => {
              assert(operation);
              await operation.bindToolAuthoritySnapshotAsync({
                fingerprint: () => "voice-policy",
                fingerprintAsync: async () => "voice-policy",
                project: () => "voice-policy",
                projectAsync: async () => "voice-policy",
              });
              await operation.bindToolAuthorityRouteAsync({ provider: "synthetic", model: "test" });
              const handle = {
                ...createEmbeddedRunHandle({
                  runId: request.runId,
                  guarded: true,
                  queueMessage: async (text) => {
                    steered.push(text);
                  },
                }),
                kind: "embedded" as const,
                cancel: () => {},
              };
              const attachment = attachActiveEmbeddedRun(
                sessionId,
                handle,
                sessionKey,
                undefined,
                agentId,
                operation,
              );
              operation.setPhase("running");
              started.resolve({ runId: request.runId, operation });
              try {
                await finish.promise;
              } finally {
                detachActiveEmbeddedRun(
                  sessionId,
                  handle,
                  undefined,
                  undefined,
                  undefined,
                  attachment,
                );
              }
            },
          );
          return { payloads: [{ text: "Consult answered." }], meta: { durationMs: 1 } };
        },
      },
      logger: { warn: (message) => assert.fail(message) },
      agentId,
      sessionKey,
      messageProvider: "webchat",
      lane: "talk",
      runIdPrefix: "talk-consult-regression",
      args: { question: "What is on my calendar?" },
      transcript: [{ role: "user", text: "What is on my calendar?" }],
      surface: "a browser Talk session",
      userLabel: "User",
    });
    try {
      const { runId, operation } = await Promise.race([
        started.promise,
        consult.then(() => assert.fail("consult settled before its run started")),
      ]);
      let authorityReads = 0;
      const steer = await controlTalkAgentRun({
        sessionKey: sessionTarget.canonicalKey,
        runTarget: {
          runId,
          signal: operation.abortSignal,
          isCurrent: (resolvedSessionId) =>
            !operation.abortSignal.aborted &&
            (resolvedSessionId === undefined || resolvedSessionId === sessionId),
        },
        getToolAuthorityOverlayAsync: () => {
          authorityReads += 1;
          return prepareTalkClientControlAuthority({
            config,
            agentRuntime: createPluginRuntime().agent,
            sessionTarget,
            authority: resolveTalkAgentConsultAuthority(undefined),
          });
        },
        text: "Use the release branch instead.",
        mode: "steer",
      });
      assert.equal(steer.ok, true, steer.message);
      assert.equal(steer.queued, true);
      assert.deepEqual(steered, ["Use the release branch instead."]);
      // The injection's admission rereads caller policy instead of reusing the selection read.
      assert(authorityReads > 1);
    } finally {
      finish.resolve();
    }
    assert.deepEqual(await consult, { text: "Consult answered." });
    assert.deepEqual(runs, [{ sessionId, sessionKey }]);
    assertSqlBoundary();
  }
  console.log(`Talk entry initialization passed on the Gateway thread: ${engine}`);
} finally {
  await cleanupSessionStateForTest({ stateDir });
  if (engine === "postgres") {
    const client = new pg.Client({ connectionString: connection });
    await client.connect();
    try {
      for (const pathname of [resolveOpenClawStateSqlitePath(), ...agentPaths]) {
        if (!existsSync(pathname)) {
          continue;
        }
        using anchor = openNodeSqliteDatabase(pathname, { readOnly: true });
        const hasAnchor = anchor
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'openclaw_engine_anchor'",
          )
          .get();
        if (!hasAnchor) {
          continue;
        }
        const row = anchor.prepare("SELECT schema FROM openclaw_engine_anchor").get();
        if (typeof row?.schema === "string") {
          await client.query(
            `DROP SCHEMA IF EXISTS ${client.escapeIdentifier(row.schema)} CASCADE`,
          );
        }
      }
    } finally {
      await client.end();
    }
  }
}
