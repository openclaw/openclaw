import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  createOperationalRunInstanceRef,
  prepareSystemAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { createAskUserTool } from "../../agents/tools/ask-user-tool.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { callGatewayTool } from "../../agents/tools/gateway.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import { createGatewayMethodRegistry } from "../methods/registry.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import type { OperatorScope } from "../operator-scopes.js";
import { QuestionManager } from "../question-manager.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { dispatchGatewayMethodInProcessRaw } from "../server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { createQuestionHandlers } from "./question.js";
import { createSecretStoreWriteService } from "./secrets.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

const sessionKey = "agent:main:hosted-question";
const toolArgs = {
  questions: [
    {
      id: "destination",
      header: "Destination",
      question: "Where next?",
      options: [{ label: "Home" }, { label: "Elsewhere" }],
    },
  ],
};

async function withHostedQuestion(
  run: (fixture: {
    ask: (
      systemLaunch?: boolean,
    ) => Promise<Awaited<ReturnType<ReturnType<typeof createAskUserTool>["execute"]>>>;
    waiting: Promise<void>;
    manager: QuestionManager;
    answer: (id: string) => Promise<Parameters<RespondFn>>;
    read: (id: string) => Promise<Parameters<RespondFn>>;
    hosted: (
      method: string,
      params: Record<string, unknown>,
    ) => ReturnType<typeof dispatchGatewayMethodInProcessRaw>;
    request: ReturnType<typeof vi.fn<(options: GatewayRequestHandlerOptions) => Promise<void>>>;
    revoke: () => void;
    closeParent: () => void;
  }) => Promise<void>,
  foreign = false,
  broadRole?: "write" | "view" | "none",
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = rolePolicyConfig();
    const role = broadRole ?? "view";
    const scopes: OperatorScope[] = [broadRole ? "operator.questions" : "operator.sessions.write"];
    cfg.gateway!.roles!.definitions[role]!.scopes = scopes;
    cfg.session = { store: state.path("sessions.json") };
    cfg.agents = { defaults: { workspace: state.workspaceDir }, entries: { main: {} } };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const browser = roleClient(role, "hosted-question-owner");
    browser.connect.scopes = scopes;
    const profileId = expectDefined(browser.authenticatedUserProfile, "original person").profileId;
    const scope = { agentId: "main", sessionKey, storePath: cfg.session.store };
    await upsertSessionEntryCore(scope, {
      sessionId: "hosted-question-session",
      lifecycleRevision: "hosted-question-generation",
      updatedAt: 1,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: foreign ? "other-person" : profileId },
    });
    expect(loadSessionEntry(scope)?.createdActor?.id).toBe(foreign ? "other-person" : profileId);
    const scheduler = createTestGatewayScheduler();
    const manager = new QuestionManager(scheduler);
    const waiting = createDeferredCore();
    const context = createDirectChatContext({
      getRuntimeConfig: () => cfg,
      questionManager: manager,
      validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    });
    context.resolveGatewayContext = () => context;
    const source = new AbortController();
    const captured = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client: browser,
        context,
        sourceAuthority: {
          signal: source.signal,
          assertCurrent: () => source.signal.throwIfAborted(),
        },
      }),
      "original operator source",
    );
    const parent = prepareSystemAgentRunAdmission(
      cfg,
      "hosted-question-run",
      "main",
      "question-test",
      undefined,
      captured.authority,
    );
    const admitted = await parent.admit("embedded");
    bindGatewayContextResolver(admitted, () => context);
    const caller = expectDefined(
      createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId: "main",
        sessionKey,
      }),
      "hosted caller",
    );
    const handlers = createQuestionHandlers(
      manager,
      createSecretStoreWriteService({ reloadSecrets: async () => ({ warningCount: 0 }) }),
      scheduler,
    );
    const request = vi.fn(async (options: GatewayRequestHandlerOptions) => {
      expect(options.client?.internal?.syntheticClient).toBe(true);
      expect(options.client?.connect.scopes).toEqual(scopes);
      expect(readGatewayRequestMutationAuthority(options).sessionScope).toBe(
        broadRole ? undefined : "operator.sessions.write",
      );
      expect(options.client?.internal?.operatorRoleActor).toEqual({ kind: "operator", profileId });
      expect(options.client?.internal?.operatorRunAuthority?.source).toBe(
        captured.authority.source,
      );
      const identity = options.client?.internal?.agentRuntimeIdentity;
      if (broadRole) {
        expect(identity).toBeUndefined();
      } else {
        const trustedIdentity = expectDefined(identity, "trusted runtime producer");
        expect(trustedIdentity).toMatchObject({
          agentId: "main",
          sessionKey,
          operationalRunInstance: admitted.operationalRunInstance,
        });
        expect(context.validateAgentRuntimeApprovalAuthority?.(trustedIdentity)).toBe(true);
      }
      await expectDefined(handlers["question.request"], "question producer")(options);
    });
    const registry = createGatewayMethodRegistry(
      Object.entries(handlers).map(([name, handler]) => ({
        name,
        scope: "operator.questions" as const,
        owner: { kind: "core" as const, area: "questions" },
        handler:
          name === "question.request"
            ? request
            : async (options: GatewayRequestHandlerOptions) => {
                if (broadRole && options.client?.internal?.syntheticClient) {
                  expect(options.client.authenticatedUserProfile).toBeUndefined();
                  expect(options.client.internal.operatorRoleActor).toEqual({
                    kind: "operator",
                    profileId,
                  });
                  expect(options.client.connect.scopes).toEqual(["operator.questions"]);
                }
                if (name === "question.waitAnswer") {
                  expect(options.client?.connect.scopes).toEqual(["operator.sessions.write"]);
                  expect(readGatewayRequestMutationAuthority(options).sessionScope).toBe(
                    "operator.sessions.write",
                  );
                  waiting.resolve();
                }
                await handler(options);
              },
      })),
    );
    context.getGatewayMethodRegistry = () => registry;
    const browserRequest = async (method: string, params: Record<string, unknown>) => {
      const respond = vi.fn<RespondFn>();
      await handleGatewayRequest({
        req: { type: "req", id: "browser-question", method, params },
        client: browser,
        context,
        respond,
        isWebchatConnect: () => false,
        methodRegistry: registry,
      });
      return expectDefined(respond.mock.calls[0], "browser question response");
    };
    try {
      await run({
        ask: (systemLaunch) => {
          const execute = () =>
            withGatewayToolCallerIdentity(caller, async () => {
              const tool = createAskUserTool({
                agentId: "main",
                sessionKey,
                runId: admitted.operationalRunInstance.runId,
              });
              return await tool.execute("hosted-question-call", toolArgs);
            });
          return systemLaunch
            ? withPluginRuntimeGatewayRequestScope(
                {
                  client: createSyntheticPluginRuntimeClient({
                    operatorRoleActor: { kind: "system" },
                  }),
                  context,
                  isWebchatConnect: () => false,
                },
                execute,
              )
            : execute();
        },
        waiting: waiting.promise,
        manager,
        request,
        answer: (id) =>
          browserRequest("question.resolve", {
            id,
            answers: { answers: { destination: ["Home"] } },
          }),
        read: (id) => browserRequest("question.get", { id }),
        hosted: (method, params) =>
          withGatewayToolCallerIdentity(caller, () =>
            dispatchGatewayMethodInProcessRaw(method, params, {
              syntheticScopes: ["operator.questions"],
              resolveGatewayContext: caller.gatewayContextResolver,
            }),
          ),
        revoke: () => source.abort(new Error("original question source revoked")),
        closeParent: () => {
          parent.close();
          captured.release();
        },
      });
    } finally {
      manager.close();
      await manager.drain();
      await scheduler.stop();
      parent.close();
      captured.release();
    }
  });
}

it.each([false, true])("keeps narrow ask_user access (System launch %s)", async (systemLaunch) => {
  await withHostedQuestion(async (fixture) => {
    const result = fixture.ask(systemLaunch);
    const settled = Promise.allSettled([result]);
    try {
      await Promise.race([
        fixture.waiting,
        result.then(() => {
          throw new Error("ask_user settled before its waiter");
        }),
      ]);
      expect(fixture.request).toHaveBeenCalledOnce();
      const record = expectDefined(fixture.manager.list()[0], "accepted question");
      expect(record).toMatchObject({
        agentId: "main",
        sessionKey,
        runId: "hosted-question-run",
        status: "pending",
      });
      expect(await fixture.answer(record.id)).toMatchObject([
        true,
        { status: "answered", answers: { answers: { destination: ["Home"] } } },
        undefined,
      ]);
      expect((await result).details).toMatchObject({
        status: "answered",
        answers: { answers: { destination: ["Home"] } },
      });
      fixture.closeParent();
      expect(await fixture.read(record.id)).toMatchObject([
        true,
        { question: { status: "answered" } },
        undefined,
      ]);
      fixture.revoke();
      expect(await fixture.read(record.id)).toMatchObject([
        true,
        { question: { status: "answered" } },
        undefined,
      ]);
      expect(fixture.manager.get(record.id)?.status).toBe("answered");
    } finally {
      fixture.manager.close();
      await settled;
    }
  });
});

it("rejects hosted creation for another person's shared session", async () => {
  await withHostedQuestion(async (fixture) => {
    await expect(fixture.ask()).rejects.toThrow("session is shared for this connection");
    expect(fixture.request).toHaveBeenCalledOnce();
    expect(fixture.manager.list()).toEqual([]);
  }, true);
});

it.each(["write", "view", "none"] as const)(
  "uses the original role-only hosted actor's %s cap for broad shared questions",
  async (role) => {
    await withHostedQuestion(
      async (fixture) => {
        const request = {
          id: "broad-shared",
          agentId: "main",
          sessionKey,
          timeoutMs: 60_000,
          questions: [
            {
              questionId: "destination",
              header: "Destination",
              question: "Where next?",
              options: [],
              isOther: true,
            },
          ],
        };
        fixture.manager.request(request);
        const sql = observeHostDataSql();
        try {
          const read = await fixture.hosted("question.get", { id: request.id });
          expect(read.ok).toBe(role !== "none");
          if (role === "none") {
            expect(read.error?.details).toMatchObject({ reason: "QUESTION_NOT_FOUND" });
          } else {
            expect(read.payload).toMatchObject({ question: { id: request.id, status: "pending" } });
          }
          const answer = await fixture.hosted("question.resolve", {
            id: request.id,
            answers: { answers: { destination: ["Home"] } },
          });
          expect(answer.ok).toBe(role === "write");
          if (role !== "write") {
            expect(answer.error?.details).toMatchObject(
              role === "none"
                ? { reason: "QUESTION_NOT_FOUND" }
                : { code: "SESSION_PARTICIPATION_REQUIRED" },
            );
          }
          expect(fixture.manager.get(request.id)?.status).toBe(
            role === "write" ? "answered" : "pending",
          );
          const created = await fixture.hosted("question.request", {
            ...request,
            id: "broad-created",
          });
          expect(created.ok).toBe(role === "write");
          expect(fixture.request).toHaveBeenCalledOnce();
          expect(fixture.manager.get("broad-created")?.status).toBe(
            role === "write" ? "pending" : undefined,
          );
          expect(sql.queries.filter((query) => /session_|transcript_/i.test(query))).toEqual([]);
        } finally {
          sql.restore();
        }
      },
      true,
      role,
    );
  },
);

it("limits a System parent to ordinary questions from its own live run", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { session: { store: state.path("sessions.json") } };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:telegram:group:-100123";
    const scheduler = createTestGatewayScheduler();
    const manager = new QuestionManager(scheduler);
    const context = createDirectChatContext({
      getRuntimeConfig: () => cfg,
      questionManager: manager,
      validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    });
    context.resolveGatewayContext = () => context;
    const handlers = createQuestionHandlers(
      manager,
      createSecretStoreWriteService({ reloadSecrets: async () => ({ warningCount: 0 }) }),
      scheduler,
    );
    let beforeSelection: (() => void) | undefined;
    const registry = createGatewayMethodRegistry(
      Object.entries(handlers).map(([name, handler]) => ({
        name,
        handler: (options: GatewayRequestHandlerOptions) => {
          beforeSelection?.();
          return handler(options);
        },
        scope: "operator.questions" as const,
        owner: { kind: "core" as const, area: "questions" },
      })),
    );
    context.getGatewayMethodRegistry = () => registry;
    const parent = prepareSystemAgentRunAdmission(cfg, "resumed", "main", "question-test");
    const admitted = await parent.admit("embedded");
    bindGatewayContextResolver(admitted, () => context);
    const caller = expectDefined(
      createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId: "main",
        sessionKey: key,
      }),
      "resumed parent",
    );
    const client = createSyntheticPluginRuntimeClient({ operatorRoleActor: { kind: "system" } });
    const { id: questionId, ...fields } = expectDefined(toolArgs.questions[0], "ordinary question");
    const question = { questionId, ...fields };
    const request = { questions: [question] };
    const call = (method: string, params: Record<string, unknown>) =>
      withPluginRuntimeGatewayRequestScope({ client, context, isWebchatConnect: () => false }, () =>
        withGatewayToolCallerIdentity(caller, () => callGatewayTool(method, {}, params)),
      );
    try {
      for (const target of [undefined, " ", "main", key, "agent:main:other"]) {
        const { id } = await call("question.request", { ...request, sessionKey: target });
        expect(manager.get(String(id))).toMatchObject({
          sessionKey: key,
          runId: "resumed",
          status: "pending",
        });
        const waiter = vi.spyOn(manager, "waitAnswer");
        const waiting = call("question.waitAnswer", { id });
        if (target === key) {
          await vi.waitFor(() => expect(waiter).toHaveBeenCalledOnce());
        }
        waiter.mockRestore();
        manager.resolve(String(id), { answers: { destination: ["Home"] } });
        await expect(waiting).resolves.toMatchObject({
          status: "answered",
          answers: { answers: { destination: ["Home"] } },
        });
      }
      await expect(call("question.request", { ...request, sessionKey: "" })).rejects.toThrow(
        /invalid/i,
      );
      const denied = "Session-scoped access requires a verified user profile.";
      for (const sensitive of [
        { isSecret: true },
        { desktop: {} },
        { secretStore: { name: "EXAMPLE", kind: "secret" } },
      ]) {
        await expect(
          call("question.request", { questions: [{ ...question, ...sensitive }] }),
        ).rejects.toThrow(denied);
      }
      const own = await call("question.request", request);
      await expect(
        call("question.resolve", { id: own.id, answers: { answers: { destination: ["Home"] } } }),
      ).rejects.toThrow(denied);
      await expect(call("question.resolve", { id: own.id, cancel: true })).resolves.toMatchObject({
        status: "cancelled",
      });
      const other = manager.request({
        ...request,
        sessionKey: key,
        runId: "resumed",
        requesterRun: createOperationalRunInstanceRef("resumed"),
        timeoutMs: 10_000,
      });
      const unowned = manager.request({ ...request, timeoutMs: 10_000 });
      for (const id of [undefined, "", " ", 1, "unknown", other.id, unowned.id]) {
        await expect(call("question.waitAnswer", { id })).rejects.toThrow(denied);
        await expect(call("question.resolve", { id, cancel: true })).rejects.toThrow(denied);
      }
      await expect(call("question.list", {})).rejects.toThrow(denied);
      await expect(call("question.get", { id: own.id })).rejects.toThrow(denied);
      expect(manager.isPending(other)).toBe(true);
      await expect(
        withPluginRuntimeGatewayRequestScope(
          { client, context, isWebchatConnect: () => false },
          () =>
            withGatewayToolCallerIdentity(caller, () =>
              callGatewayTool("question.request", {}, request, { scopes: ["operator.questions"] }),
            ),
        ),
      ).rejects.toThrow(/missing scope/);
      for (const method of ["question.waitAnswer", "question.resolve"]) {
        const id = String((await call("question.request", request)).id);
        manager.cancel(id);
        beforeSelection = () => {
          beforeSelection = undefined;
          manager.reset();
          manager.request({ ...request, id, timeoutMs: 10_000 });
        };
        const params = method === "question.resolve" ? { id, cancel: true } : { id, timeoutMs: 1 };
        await expect(call(method, params)).rejects.toThrow(/not found/);
        expect(manager.get(id)?.status).toBe("pending");
      }
      client.connect.scopes = ["operator.read"];
      await expect(call("question.request", request)).rejects.toThrow(/missing scope/);
      client.connect.scopes = ["operator.write"];
      parent.close();
      await expect(call("question.request", request)).rejects.toThrow();
    } finally {
      parent.close();
      manager.close();
      await manager.drain();
      await scheduler.stop();
    }
  });
});
