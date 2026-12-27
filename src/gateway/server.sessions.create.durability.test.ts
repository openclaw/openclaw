import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { loadPersistedPluginModelCatalogs } from "../agents/plugin-model-catalog-execution.js";
import { preparePluginModelCatalogSave } from "../agents/plugin-model-catalog-save.js";
import {
  encodePluginModelCatalogRelativePath,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "../agents/plugin-model-catalog.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import * as sessionInputActors from "../config/sessions/session-input-actor.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { recordSessionParticipantInWorker } from "../config/sessions/session-sharing-store.async.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import { readLoggingConfig } from "../logging/config.js";
import { applyLoggingConfig } from "../logging/logger.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import {
  getRpcSource,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import { runOutsideStoreWriterContext } from "../shared/store-writer-queue.js";
import { invalidateGatewayDeviceRevocation } from "./device-revocation.js";
import type { StartChatDispatchParams } from "./server-methods/chat-send-agent-dispatch.types.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { initializeRepository } from "./server.sessions.create.projects.test-support.js";
import {
  chatSendOwner,
  dashboardTitleScheduleMocks,
  setupSessionCreateTestHarness,
} from "./server.sessions.create.test-support.js";
import { rpcReq } from "./test-helpers.js";
import { sessionHookMocks } from "./test/server-sessions.test-helpers.js";

const dispatch = vi.hoisted(() => ({ start: vi.fn<(params: StartChatDispatchParams) => void>() }));
const turnBoundary = vi.hoisted(() => ({
  committing: false,
  afterPrepare: undefined as (() => void | Promise<void>) | undefined,
  afterCommit: undefined as (() => void) | undefined,
}));
vi.mock("../state/openclaw-agent-execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/openclaw-agent-execution.js")>();
  return {
    ...actual,
    captureOpenClawAgentDatabaseExecutionAsync: async (
      ...args: Parameters<typeof actual.captureOpenClawAgentDatabaseExecutionAsync>
    ): ReturnType<typeof actual.captureOpenClawAgentDatabaseExecutionAsync> => {
      const owner = await actual.captureOpenClawAgentDatabaseExecutionAsync(...args);
      return {
        ...owner,
        get fileIdentity() {
          return owner.fileIdentity;
        },
        runExisting: (source, operation, options) =>
          owner.runExisting(
            source,
            (worker) =>
              operation({
                execute: async (command, commandOptions) => {
                  const committing =
                    (command.type === "session.actor.acceptInput" ||
                      command.type === "session.actor.adoptRun") &&
                    typeof command.input === "object" &&
                    command.input !== null &&
                    "turn" in command.input &&
                    command.input.turn !== undefined;
                  if (!committing) {
                    return worker.execute(command, commandOptions);
                  }
                  turnBoundary.committing = true;
                  try {
                    await turnBoundary.afterPrepare?.();
                    const result = await worker.execute(command, commandOptions);
                    turnBoundary.afterCommit?.();
                    return result;
                  } finally {
                    turnBoundary.committing = false;
                  }
                },
              }),
            options,
          ),
      };
    },
  };
});
vi.mock("./server-methods/chat-send-agent-dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-methods/chat-send-agent-dispatch.js")>()),
  startChatDispatch: dispatch.start,
}));
const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness();

beforeEach(() => {
  dispatch.start.mockClear();
});

afterEach(() => {
  turnBoundary.committing = false;
  turnBoundary.afterPrepare = undefined;
  turnBoundary.afterCommit = undefined;
  vi.restoreAllMocks();
});

function releaseDispatches() {
  for (const [turn] of dispatch.start.mock.calls) {
    turn.admission.cleanupAdmittedRun();
    clearAgentRunContext(turn.session.clientRunId, turn.admission.lifecycleGeneration);
  }
}

async function drainDispatches(storePath: string, identities: string[]) {
  const released = captureSessionControllerSettlement({ scope: storePath, identities });
  releaseDispatches();
  await released;
}

async function matchingTranscript(scope: Parameters<typeof loadTranscriptEvents>[0], text: string) {
  return (await loadTranscriptEvents(scope)).filter((event) =>
    JSON.stringify(event).includes(text),
  );
}

async function accepted<T extends Record<string, unknown>>(
  request: ReturnType<typeof rpcReq<T>>,
  payload: Partial<T> = {},
) {
  const reply = await request;
  expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true, payload });
  return expectDefined(reply.payload, "successful RPC payload");
}

function captureInitial(key: string, beforeSend?: () => void) {
  let initial: GatewayRequestHandlerOptions | undefined;
  const settled = createDeferred();
  const send = chatSendOwner.handleDirectExternalChatSend;
  const intercept = vi
    .spyOn(chatSendOwner, "handleDirectExternalChatSend")
    .mockImplementation(async (options) => {
      if (options.params.sessionKey === key) {
        initial = options;
        beforeSend?.();
      }
      try {
        await send(options);
      } finally {
        if (options.params.sessionKey === key) {
          settled.resolve();
        }
      }
    });
  return {
    get options() {
      return expectDefined(initial, "initial request");
    },
    get runId() {
      return String(this.options.params.idempotencyKey);
    },
    settled: settled.promise,
    restore: () => intercept.mockRestore(),
  };
}

async function inputFixture(key: string, options?: Parameters<typeof openClient>[0]) {
  const { storePath } = await createSessionStoreDir();
  const connection = await openClient(options);
  const target = { agentId: "main", sessionKey: key, storePath };
  const send = (message: string, idempotencyKey: string) =>
    rpcReq<{ status: string }>(connection.ws, "chat.send", {
      sessionKey: key,
      message,
      idempotencyKey,
    });
  return Object.assign(connection, {
    storePath,
    key,
    target,
    create: (params: Record<string, unknown> = {}, runStarted?: boolean) =>
      accepted(
        rpcReq<{ sessionId: string; runStarted: boolean }>(connection.ws, "sessions.create", {
          agentId: "main",
          key,
          ...params,
        }),
        runStarted === undefined ? {} : { runStarted },
      ),
    send,
    retry: (message: string, runId: string, status = "started") =>
      accepted(send(message, runId), { status }),
    history: () =>
      rpcReq<{
        messages: unknown[];
        pendingInputs: { items: Array<{ state: string; message: unknown }> };
      }>(connection.ws, "chat.history", { sessionKey: key }),
    read: () => expectDefined(loadSessionEntry(target), "persisted session"),
    settlement: () => captureSessionControllerSettlement({ scope: storePath, identities: [key] }),
    drain: () => drainDispatches(storePath, [key]),
  });
}

async function expectUncommittedInput(
  target: { agentId: string; sessionKey: string; storePath: string },
  entry: NonNullable<ReturnType<typeof loadSessionEntry>>,
) {
  const scope = { ...target, sessionId: entry.sessionId };
  expect(await listSessionPendingInputs(scope)).toEqual({ items: [], total: 0 });
  expect(await loadTranscriptEvents(scope)).toEqual([
    expect.objectContaining({ type: "session", id: entry.sessionId }),
  ]);
  return scope;
}

test("queues a create message on an active key without replacing its writer", async () => {
  const fixture = await inputFixture("agent:main:dashboard:active-create");
  const runId = "original-writer";
  try {
    const { sessionId } = await fixture.create();
    await accepted(fixture.send("First message", runId), { status: "started" });
    expect(fixture.read().activeWriterRunId).toBe(runId);
    registerAgentRunContext(runId, { ...fixture.target, sessionId, projectSessionActive: true });
    await fixture.create({ message: "Follow up" }, true);
    expect(fixture.read().activeWriterRunId).toBe(runId);
    expect(await listSessionPendingInputs({ ...fixture.target, sessionId })).toMatchObject({
      items: [{ state: "queued", message: { content: "Follow up" } }],
    });
  } finally {
    await fixture.drain();
    fixture.ws.close();
  }
});

test("persists and dispatches concurrent Gateway inputs while participant writes queue", async () => {
  dashboardTitleScheduleMocks.schedule.mockImplementation(() => {});
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  const inputs = Array.from({ length: 2 }, (_, index) => ({
    agentId: "main",
    key: `agent:main:dashboard:concurrent-initial-${index}`,
    message: `Persist concurrent Gateway initial input ${index}.`,
  }));
  const competingWrites: Promise<unknown>[] = [];
  const intervenedInputs = new Set<string>();
  const acquire = sessionInputActors.acquireSessionInputActor;
  vi.spyOn(sessionInputActors, "acquireSessionInputActor").mockImplementation(async (...args) => {
    const input = await acquire(...args);
    if (input) {
      const accept = input.actor.acceptInput;
      vi.spyOn(input.actor, "acceptInput").mockImplementationOnce(async (...command) => {
        const recordParticipant = (promptedAt: number) =>
          recordSessionParticipantInWorker(
            { agentId: "main", storePath, sessionKey: input.actor.target.sessionKey },
            {
              identity: {
                type: "observation",
                pluginId: null,
                accountId: null,
                senderKind: "unknown",
                id: "gateway-client",
              },
              promptedAt,
              sessionAgentId: "main",
            },
          );
        await recordParticipant(1);
        intervenedInputs.add(input.actor.target.sessionKey);
        const pending = accept(...command);
        // This independent writer must wait behind the complete input admission.
        competingWrites.push(runOutsideStoreWriterContext(() => recordParticipant(2)));
        return pending;
      });
    }
    return input;
  });
  try {
    const created = await Promise.all(
      inputs.map((params) =>
        rpcReq<{ sessionId: string; runStarted: boolean }>(ws, "sessions.create", params),
      ),
    );
    for (const [index, response] of created.entries()) {
      expect(response.ok, JSON.stringify(response)).toBe(true);
      expect(response.payload?.runStarted, JSON.stringify(response)).toBe(true);
      const input = inputs[index]!;
      const scope = {
        agentId: input.agentId,
        sessionKey: input.key,
        sessionId: expectDefined(response.payload?.sessionId, "created session ID"),
        storePath,
      };
      expect(await matchingTranscript(scope, input.message)).toHaveLength(1);
    }
    expect(intervenedInputs).toEqual(new Set(inputs.map((input) => input.key)));
    expect(dispatch.start).toHaveBeenCalledTimes(inputs.length);
  } finally {
    await Promise.all(competingWrites);
    await drainDispatches(
      storePath,
      inputs.map((input) => input.key),
    );
    ws.close();
  }
});

test.for([
  "before-input",
  "after-preparation",
  "transaction-refused",
  "commit-refused",
  "revoked-after-preparation",
  "permission-revoked-at-commit",
  "idle-commit-refused",
] as const)("keeps only the created session when input fails at %s", async (fault, { signal }) => {
  dashboardTitleScheduleMocks.schedule.mockImplementation(() => {});
  const fixture = await inputFixture(`agent:main:dashboard:initial-failure-${fault}`);
  const { key, target } = fixture;
  let { ws } = fixture;
  const message = "Only retain this initial input after its admission commits.";
  const failure = new Error(`initial input ${fault}`);
  const hit = vi.fn();
  const catalogAgentDir = path.join(path.dirname(fixture.storePath), "unrelated-catalog-agent");
  const catalog = {
    pluginId: "durability-test",
    contents: JSON.stringify({
      generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
      providers: {
        fixture: {
          baseUrl: "https://fixture.example/v1",
          api: "openai-completions",
          models: [],
        },
      },
    }),
  };
  if (fault === "idle-commit-refused") {
    // Warm this independent database before the fault hook observes worker admissions.
    await replacePersistedPluginModelCatalogs({
      agentDir: catalogAgentDir,
      pluginCatalogWrites: {
        [encodePluginModelCatalogRelativePath(catalog.pluginId)]: JSON.stringify({
          generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
          providers: {},
        }),
      },
    });
    const saveCatalog = await preparePluginModelCatalogSave(catalogAgentDir, process.env);
    turnBoundary.afterPrepare = async () => {
      turnBoundary.afterPrepare = undefined;
      // Reproduce discovery settling inside the input-command interval, without timing sleeps.
      await saveCatalog([catalog]);
    };
  }
  const initial = captureInitial(key, () => {
    if (fault === "before-input") {
      hit();
      throw failure;
    }
  });
  const refuse = probe.admission(workerAdmission, (request, grant, callback) => {
    const facts = isRecord(request.facts) ? request.facts.publication : undefined;
    // Model-catalog and other worker writes may settle while the input command waits.
    // Refuse only this session actor, not every commit during that interval.
    const committingInput =
      turnBoundary.committing &&
      isRecord(facts) &&
      facts.kind === "session-actor-admission" &&
      isRecord(facts.snapshot) &&
      isRecord(facts.snapshot.target) &&
      facts.snapshot.target.sessionKey === key;
    if (fault === "permission-revoked-at-commit" && committingInput && request.stage === "commit") {
      hit();
      const options = initial.options;
      invalidateGatewayDeviceRevocation(
        options.context,
        expectDefined(options.client?.connect.device?.id, "authenticated device"),
        "operator",
      );
    }
    if (
      committingInput &&
      ((fault === "transaction-refused" && request.stage === "transaction") ||
        ((fault === "commit-refused" || fault === "idle-commit-refused") &&
          request.stage === "commit"))
    ) {
      hit();
      throw failure;
    }
    callback(request, grant);
  });
  if (fault === "after-preparation" || fault === "revoked-after-preparation") {
    turnBoundary.afterPrepare = () => {
      turnBoundary.afterPrepare = undefined;
      hit();
      if (fault === "after-preparation") {
        throw failure;
      }
      const run = expectDefined(getRpcSource(initial.runId), "admitted run");
      run.adapter.abortStopReason = "restart";
      requestRpcSourceCancellation(run, failure);
    };
  }
  try {
    const params = { agentId: "main", key, message };
    let created: Awaited<ReturnType<typeof fixture.create>> | undefined;
    if (fault === "permission-revoked-at-commit") {
      // Revocation suppresses this request's wire response. Join its real handler
      // and native settlement instead of waiting for an intentionally absent ACK.
      const responses: unknown[] = [];
      const requestId = "revoked-create";
      const onMessage = (raw: unknown) => responses.push(JSON.parse(String(raw)));
      ws.on("message", onMessage);
      try {
        ws.send(JSON.stringify({ type: "req", id: requestId, method: "sessions.create", params }));
        await withinTest(initial.settled, signal);
        await fixture.settlement();
        const closed = once(ws, "close");
        ws.close();
        await withinTest(closed, signal);
        expect(responses).not.toContainEqual(
          expect.objectContaining({
            type: "res",
            id: requestId,
            ok: true,
            payload: expect.objectContaining({ runStarted: true }),
          }),
        );
      } finally {
        ws.off("message", onMessage);
      }
      fixture.ws = ws = (await openClient()).ws;
    } else if (fault === "idle-commit-refused") {
      created = await fixture.create();
      expect((await fixture.send(message, fault)).ok).toBe(false);
      await fixture.settlement();
    } else {
      created = await fixture.create({ message }, false);
    }
    expect(hit).toHaveBeenCalledOnce();
    if (fault === "idle-commit-refused") {
      const catalogs = await loadPersistedPluginModelCatalogs(catalogAgentDir);
      expect(catalogs).toEqual([catalog]);
    }
    expect(dispatch.start).not.toHaveBeenCalled();
    const before = fixture.read();
    if (created) {
      expect(before.sessionId).toBe(created.sessionId);
    }
    const scope = await expectUncommittedInput(target, before);
    const described = await rpcReq<{ sessionId: string }>(ws, "sessions.describe", {
      key,
      agentId: "main",
    });
    expect(described.ok, JSON.stringify(described)).toBe(true);

    // Same source identity remains retryable: no ACK transferred custody before the failure.
    refuse.mockRestore();
    initial.restore();
    const runId = fault === "idle-commit-refused" ? fault : initial.runId;
    await fixture.retry(message, runId);
    expect(fixture.read().sessionId).toBe(before.sessionId);
    expect(await matchingTranscript(scope, message)).toHaveLength(1);
    if (fault === "idle-commit-refused") {
      expect(await listSessionPendingInputs(scope)).toEqual({ items: [], total: 0 });
      expect(await matchingTranscript(scope, message)).toMatchObject([
        { message: { role: "user", content: message, idempotencyKey: `${runId}:user` } },
      ]);
    }
    expect(dispatch.start).toHaveBeenCalledOnce();
  } finally {
    turnBoundary.afterPrepare = undefined;
    refuse.mockRestore();
    initial.restore();
    await fixture.drain();
    ws.close();
  }
});

test("dispatches a committed initial turn once when its worker response is lost", async () => {
  const fixture = await inputFixture("agent:main:dashboard:initial-committed-lost-worker-response");
  const { storePath, ws, key, target } = fixture;
  const message = "Dispatch this committed initial input exactly once.";
  const hit = vi.fn();
  turnBoundary.afterCommit = () => {
    turnBoundary.afterCommit = undefined;
    hit();
    throw new Error("Native turn committed but its command response was lost");
  };
  dashboardTitleScheduleMocks.schedule.mockImplementation(() => {});
  try {
    const created = await fixture.create({ message }, true);
    expect(hit).toHaveBeenCalledOnce();
    const before = fixture.read();
    expect(before.sessionId).toBe(created.sessionId);
    const scope = { ...target, sessionId: before.sessionId };
    expect(await listSessionPendingInputs(scope)).toEqual({ items: [], total: 0 });
    expect(await matchingTranscript(scope, message)).toHaveLength(1);
    expect(dispatch.start).toHaveBeenCalledOnce();
  } finally {
    turnBoundary.afterCommit = undefined;
    await drainDispatches(storePath, [key]);
    ws.close();
  }
});

test("dispatches the original bytes of a committed initial input", async () => {
  dashboardTitleScheduleMocks.schedule.mockImplementation(() => {});
  const fixture = await inputFixture("agent:main:dashboard:initial-redaction");
  const { ws } = fixture;
  const message = "Check initial-secret before execution.";
  const previousLogging = readLoggingConfig();
  applyLoggingConfig({ redactPatterns: ["initial-secret"] });
  try {
    await fixture.create({ message }, true);
    const turn = expectDefined(dispatch.start.mock.calls[0]?.[0], "admitted initial dispatch");
    const persisted = expectDefined(
      turn.userTurn.recorder.getPersistedMessage?.(),
      "canonical input",
    );
    expect(persisted.content).toBe(message);
    expect(turn.turn.ctx).toMatchObject({
      Body: persisted.content,
      BodyForAgent: persisted.content,
      BodyForCommands: persisted.content,
      RawBody: persisted.content,
    });
    const history = await fixture.history();
    expect(history.ok, JSON.stringify(history)).toBe(true);
    expect(JSON.stringify(history.payload?.messages)).toContain("initial-secret");
    expect(JSON.stringify(history.payload?.messages)).toContain(JSON.stringify(persisted.content));
  } finally {
    await fixture.drain();
    applyLoggingConfig(previousLogging);
    ws.close();
  }
});

test("recovers a create after the original connection closes during profile preparation", async ({
  signal,
}) => {
  dashboardTitleScheduleMocks.schedule.mockImplementation(() => {});
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  const params = {
    agentId: "main",
    idempotencyKey: "reconnect-once",
    message: "Synthetic reconnect request",
  };
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const access = await import("./server-methods/users-model-account-access.js");
  const profiles = await import("../state/user-channel-identity-operations.js");
  const prepare = access.prepareSessionModelAccountAccess;
  const read = profiles.prepareUserProfileRolePolicyAuthority;
  vi.spyOn(access, "prepareSessionModelAccountAccess").mockImplementationOnce(
    async (options, model) => {
      const connection = expectDefined(options.client?.connectionSignal, "connected client");
      connection.addEventListener("abort", () => closed.resolve(), { once: true });
      vi.spyOn(profiles, "prepareUserProfileRolePolicyAuthority").mockImplementationOnce(
        async (...args) => {
          const identity = await read(...args);
          entered.resolve();
          await resume.promise;
          return identity;
        },
      );
      return prepare(options, model);
    },
  );
  const first = rpcReq(ws, "sessions.create", params, signal).catch(() => undefined);
  let next: typeof ws | undefined;
  let keys: string[] = [];
  try {
    await Promise.race([
      entered.promise,
      first.then((r) => {
        throw new Error(`missed profile gate ${r?.ok} ${r?.error?.code}`);
      }),
    ]);
    ws.close();
    await closed.promise;
    const retry = await openClient();
    next = retry.ws;
    const send = () =>
      rpcReq<{ key: string; sessionId: string; runStarted: boolean }>(
        retry.ws,
        "sessions.create",
        params,
        signal,
      );
    const both = Promise.all([send(), send()]);
    const conflict = await rpcReq(
      retry.ws,
      "sessions.create",
      { ...params, message: "Different intent" },
      signal,
    );
    expect(conflict.error?.code).toBe("INVALID_REQUEST");
    const reduced = await openClient({ scopes: ["operator.write"] });
    const downgraded = await rpcReq(reduced.ws, "sessions.create", params, signal);
    reduced.ws.close();
    expect(downgraded.error?.code).toBe("FORBIDDEN");
    resume.resolve();
    const replies = await both;
    keys = [...new Set(replies.flatMap((r) => (r.payload?.key ? [r.payload.key] : [])))];
    const rows = await accepted(
      rpcReq<{ sessions: { key: string }[] }>(retry.ws, "sessions.list", {}),
    );
    const created = rows.sessions.filter((s) => s.key.includes(":dashboard:"));
    let messages = 0;
    for (const { key: sessionKey } of created) {
      const target = { agentId: "main", storePath, sessionKey };
      const { sessionId } = expectDefined(loadSessionEntry(target), "persisted session");
      messages += (await matchingTranscript({ ...target, sessionId }, params.message)).length;
    }
    expect(replies.map((r) => r.ok)).toEqual([true, true]);
    expect(keys).toHaveLength(1);
    expect(created).toHaveLength(1);
    expect(messages).toBe(1);
    expect(dispatch.start).toHaveBeenCalledOnce();
    expect((await rpcReq(next, "chat.history", { sessionKey: keys[0] })).ok).toBe(true);
  } finally {
    resume.resolve();
    ws.close();
    next?.close();
    if (keys.length) {
      await drainDispatches(storePath, keys);
    }
  }
});

test.for([
  { stage: "worktree validation", worktreeBaseRef: undefined },
  { stage: "local base lookup", worktreeBaseRef: "feature" },
])(
  "recovers a create after the original connection closes during $stage",
  async ({ worktreeBaseRef }, { signal }) => {
    const { dir } = await createSessionStoreDir();
    const repo = await initializeRepository(dir, "validate-once");
    const params = {
      agentId: "main",
      cwd: repo,
      idempotencyKey: `validate-${worktreeBaseRef ?? "checkout"}`,
      worktree: true,
      worktreeBaseRef,
      worktreeName: "validate-once",
    };
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const git = await import("../agents/worktrees/git.js");
    const { insideGitCheckout, runGit } = git;
    if (worktreeBaseRef) {
      await git.requireGit(repo, ["branch", worktreeBaseRef]);
      vi.spyOn(git, "runGit").mockImplementation(async (...args) => {
        const result = await runGit(...args);
        if (args[1].includes(`${worktreeBaseRef}^{commit}`)) {
          entered.resolve();
          await resume.promise;
        }
        return result;
      });
    } else {
      vi.spyOn(git, "insideGitCheckout").mockImplementationOnce(async (start) => {
        const inside = await insideGitCheckout(start);
        entered.resolve();
        await resume.promise;
        return inside;
      });
    }
    const { ws } = await openClient();
    const first = rpcReq(ws, "sessions.create", params, signal).catch(() => undefined);
    let next: typeof ws | undefined;
    try {
      await Promise.race([
        entered.promise,
        first.then((reply) => {
          throw new Error(`missed worktree validation: ${JSON.stringify(reply?.error)}`);
        }),
      ]);
      const closed = once(ws, "close");
      ws.close();
      await closed;
      next = (await openClient()).ws;
      const retry = accepted(rpcReq<{ key: string }>(next, "sessions.create", params, signal));
      const conflict = await rpcReq(
        next,
        "sessions.create",
        { ...params, worktreeName: "different" },
        signal,
      );
      expect(conflict.error?.code).toBe("INVALID_REQUEST");
      resume.resolve();

      const { key } = await retry;
      const { sessions } = await accepted(
        rpcReq<{ sessions: { key: string }[] }>(next, "sessions.list", {}),
      );
      const created = sessions.filter((session) => session.key.includes(":dashboard:"));
      expect(created.map((session) => session.key)).toEqual([key]);
    } finally {
      resume.resolve();
      await first;
      ws.close();
      next?.close();
    }
  },
);

test("recovers a create after the original connection closes when no parent hook runs", async ({
  signal,
}) => {
  const fixture = await inputFixture("agent:main:hook-parent");
  await fixture.create();
  sessionHookMocks.hasInternalHookListeners.mockReturnValue(false);
  const params = {
    agentId: "main",
    parentSessionKey: fixture.key,
    emitCommandHooks: true,
    idempotencyKey: "hook-once",
  };
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const targets = await import("./session-create-target.js");
  const read = targets.readSessionCreateTarget;
  vi.spyOn(targets, "readSessionCreateTarget").mockImplementationOnce(async (...args) => {
    const target = await read(...args);
    entered.resolve();
    await resume.promise;
    return target;
  });
  const first = rpcReq(fixture.ws, "sessions.create", params, signal).catch(() => undefined);
  let next: typeof fixture.ws | undefined;
  try {
    await Promise.race([
      entered.promise,
      first.then((reply) => {
        throw new Error(`missed target read: ${JSON.stringify(reply?.error)}`);
      }),
    ]);
    const closed = once(fixture.ws, "close");
    fixture.ws.close();
    await closed;
    next = (await openClient()).ws;
    const retry = accepted(rpcReq<{ key: string }>(next, "sessions.create", params, signal));
    const conflict = await rpcReq(
      next,
      "sessions.create",
      { ...params, emitCommandHooks: false },
      signal,
    );
    expect(conflict.error?.code).toBe("INVALID_REQUEST");
    resume.resolve();

    const { key } = await retry;
    const { sessions } = await accepted(
      rpcReq<{ sessions: { key: string }[] }>(next, "sessions.list", {}),
    );
    const created = sessions.filter((session) => session.key.includes(":dashboard:"));
    expect(created.map((session) => session.key)).toEqual([key]);
  } finally {
    resume.resolve();
    await first;
    fixture.ws.close();
    next?.close();
  }
});

test.for([
  { outcome: "succeeds", exitCode: 0, retryAfterFailure: false },
  { outcome: "fails", exitCode: 1, retryAfterFailure: false },
  { outcome: "has already failed", exitCode: 1, retryAfterFailure: true },
])(
  "does not repeat worktree setup that $outcome after the original connection closes",
  async ({ outcome, exitCode, retryAfterFailure }, { signal }) => {
    const { dir } = await createSessionStoreDir();
    const repo = await initializeRepository(dir, "setup-once");
    const runs = path.join(dir, "setup-runs");
    const release = path.join(dir, "setup-release");
    const setup = path.join(repo, ".openclaw", "worktree-setup.sh");
    await fs.mkdir(path.dirname(setup));
    await fs.writeFile(
      setup,
      `#!/bin/sh\necho run >> "${runs}"\nwhile [ ! -e "${release}" ]; do sleep 0.05; done\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    const connection = {
      client: { id: "cli", version: "1.0.0", platform: "test", mode: "cli" },
      scopes: ["operator.admin"],
    } satisfies Parameters<typeof openClient>[0];
    const params = {
      agentId: "main",
      cwd: repo,
      idempotencyKey: `setup-${outcome}`,
      worktree: true,
      worktreeName: "setup-once",
    };
    const service = await import("./session-create-service.js");
    const create = service.createGatewaySession;
    const settled = Promise.withResolvers<void>();
    vi.spyOn(service, "createGatewaySession").mockImplementationOnce(async (request) => {
      try {
        return await create(request);
      } finally {
        settled.resolve();
      }
    });
    const { ws } = await openClient(connection);
    const first = rpcReq(ws, "sessions.create", params, signal).catch(() => undefined);
    let next: typeof ws | undefined;
    try {
      await Promise.race([
        vi.waitFor(async () => expect(await fs.readFile(runs, "utf8")).toBe("run\n"), 20_000),
        first.then((reply) => {
          throw new Error(`setup did not start: ${JSON.stringify(reply?.error)}`);
        }),
      ]);
      const closed = once(ws, "close");
      ws.close();
      await closed;
      if (retryAfterFailure) {
        await fs.writeFile(release, "");
        await settled.promise;
      }
      next = (await openClient(connection)).ws;
      const retry = rpcReq<{ key: string }>(next, "sessions.create", params, signal);
      const conflict = await rpcReq(
        next,
        "sessions.create",
        { ...params, worktreeName: "different" },
        signal,
      );
      expect(conflict.error?.code).toBe("INVALID_REQUEST");
      await fs.writeFile(release, "");

      const reply = await retry;
      const { sessions } = await accepted(
        rpcReq<{ sessions: { key: string }[] }>(next, "sessions.list", {}),
      );
      const created = sessions.filter(({ key }) => key.includes(":dashboard:"));
      expect(await fs.readFile(runs, "utf8")).toBe("run\n");
      if (exitCode === 0) {
        expect(reply).toMatchObject({ ok: true, payload: { key: expect.any(String) } });
        expect(created.map(({ key }) => key)).toEqual([reply.payload?.key]);
      } else {
        expect(reply.ok).toBe(false);
        expect(reply.error?.message).toContain("worktree setup failed");
        expect(created).toEqual([]);
      }
    } finally {
      await fs.writeFile(release, "");
      await first;
      ws.close();
      next?.close();
    }
  },
);
