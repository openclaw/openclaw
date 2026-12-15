import { expectDefined } from "@openclaw/normalization-core";
import { beforeAll, expect, test } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  persistSessionTranscriptTurn,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { coreGatewayHandlers } from "../../gateway/server-methods/core-handlers.js";
import { prepareGatewayRequestHandler } from "../../gateway/server-methods/lazy-core-handlers.js";
import {
  disposeSessionReadContexts,
  identifiedClient,
  initializeSessionReadContext,
  requestContext,
} from "../../gateway/server-methods/sessions-read-cache.test-support.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createSessionHistoryVisibilityGuard,
  createSessionVisibilityChecker,
} from "../../plugin-sdk/session-visibility.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { createOpenClawToolsAsync } from "../openclaw-tools.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";

beforeAll(async () => {
  for (const method of [
    "chat.history",
    "sessions.list",
    "sessions.describe",
    "sessions.resolve",
    "sessions.search",
  ]) {
    await prepareGatewayRequestHandler(expectDefined(coreGatewayHandlers[method], method));
  }
});

test("registered sandbox read tools recall the requesting human's independent sessions, not assigned or foreign sessions", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const human = ensureProfileForEmail("creator-reader@example.test");
    const foreign = ensureProfileForEmail("other-creator@example.test");
    let config: OpenClawConfig = {
      agents: {
        entries: { main: {}, work: {} },
        defaults: { sandbox: { sessionToolsVisibility: "spawned" } },
      },
      gateway: {
        roles: {
          default: "reader",
          definitions: {
            reader: { agents: "*", sessions: { others: "view" }, scopes: ["operator.read"] },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    const requester = "agent:main:dashboard:requester";
    const sharedRequester = "agent:main:dashboard:shared-requester";
    const own = "agent:main:dashboard:independent";
    const other = "agent:main:dashboard:assigned";
    const crossAgent = "agent:work:dashboard:remote";
    const oldChild = "agent:main:old-child:lineage";
    for (const [key, creator, owner] of [
      [requester, human.id, human.id],
      [sharedRequester, human.id, human.id],
      [own, human.id, foreign.id],
      [other, foreign.id, human.id],
      [crossAgent, human.id, human.id],
    ] as const) {
      const sessionId = expectDefined(key.split(":").at(-1), "fixture session id");
      const agentId = key === crossAgent ? "work" : "main";
      replaceSessionEntrySync(
        { agentId, sessionKey: key },
        {
          sessionId,
          updatedAt: Date.now(),
          // Draft: only the creator reads it. Creator reads admit a Draft source and land only in a Draft transcript.
          visibility: key === sharedRequester ? "shared" : "draft",
          createdActor: { type: "human", source: "profile", id: creator },
          owner: { actor: { type: "human", id: owner } },
        },
      );
      if (key !== requester && key !== sharedRequester) {
        await persistSessionTranscriptTurn(
          { agentId, sessionKey: key, sessionId },
          {
            cwd: "/fixture",
            updateMode: "none",
            messages: [
              {
                eventId: sessionId + "-message",
                message: { role: "user", content: "quartz " + sessionId },
                now: Date.now(),
              },
            ],
          },
        );
      }
    }
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: oldChild },
      {
        sessionId: "lineage",
        updatedAt: 1,
        endedAt: 1,
        visibility: "shared",
        parentSessionKey: requester,
        createdActor: { type: "human", source: "profile", id: foreign.id },
      },
    );
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionKey: oldChild, sessionId: "lineage" },
      {
        cwd: "/fixture",
        updateMode: "none",
        messages: [
          {
            eventId: "lineage-message",
            message: { role: "user", content: "retained child transcript" },
            now: 1,
          },
        ],
      },
    );
    // Shared rows the requester created: a dashboard session is theirs to read. Rows many people
    // write to are not: direct senders collapse into the agent main row, and group and channel
    // chats collect every member. Ambient recall also leaves out individual cron runs.
    const ownShared = "agent:main:dashboard:own-shared";
    const otherShared = "agent:main:dashboard:other-shared";
    const hubs = [
      "agent:main:main",
      "agent:main:discord:group:hub-group",
      "agent:main:slack:channel:hub-channel",
      // A group row whose stored chat type was never stamped is still a group by its key.
      "agent:main:telegram:group:hub-unstamped",
    ] as const;
    const cronRun = "agent:main:cron:nightly:run:hub-run";
    for (const [key, creator, chatType] of [
      [ownShared, human.id, "direct"],
      [otherShared, foreign.id, "direct"],
      [hubs[0], human.id, "direct"],
      [hubs[1], human.id, "group"],
      [hubs[2], human.id, "channel"],
      [hubs[3], human.id, undefined],
      [cronRun, human.id, "direct"],
    ] as const) {
      const sessionId = expectDefined(key.split(":").at(-1), "fixture session id");
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: key },
        {
          sessionId,
          updatedAt: Date.now(),
          visibility: "shared",
          ...(chatType ? { chatType } : {}),
          createdActor: { type: "human", source: "profile", id: creator },
        },
      );
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionKey: key, sessionId },
        {
          cwd: "/fixture",
          updateMode: "none",
          messages: ["first", "second"].map((sender) => ({
            eventId: `${sessionId}-${sender}`,
            message: { role: "user" as const, content: `quartz ${sessionId} from ${sender}` },
            now: Date.now(),
          })),
        },
      );
    }
    const client = identifiedClient(human.id);
    const context = requestContext(config);
    context.getRuntimeConfig = () => config;
    context.trackExecution = async (operation) => await operation();
    await initializeSessionReadContext(context);
    const authority = createTestOperatorAuthority({
      profileId: human.id,
      scopes: ["operator.read"],
      readCurrentRoleFacts: () => ({ assignedRole: "reader" }),
    });
    let currentKey: string = requester;
    const createTools = () =>
      createOpenClawToolsAsync({
        agentSessionKey: currentKey,
        config,
        sandboxed: true,
        disablePluginTools: true,
        disableMessageTool: true,
        wrapBeforeToolCallHook: false,
        pluginExecutionAuthority: authority,
      });
    let tools = await createTools();
    const withIdentity = <T>(run: () => Promise<T>, anonymous = false) =>
      withPluginRuntimeGatewayRequestScope({ context, isWebchatConnect: () => false }, () =>
        withOperatorToolGatewayAuthority(
          {
            authenticatedUserProfile: expectDefined(client.authenticatedUserProfile, "human"),
            scopes: ["operator.read"],
          },
          () =>
            withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey: currentKey,
                operatorAuthority: anonymous ? undefined : authority,
                gatewayContextResolver: () => context,
              },
              run,
            ),
        ),
      );
    const invoke = (name: string, args: Record<string, unknown>, anonymous = false) =>
      withIdentity(
        () =>
          expectDefined(
            tools.find((tool) => tool.name === name),
            name,
          ).execute(name, args),
        anonymous,
      );
    const boardAccess = (
      key: string,
      options?: { anonymous?: boolean; sessionId?: string; archived?: boolean },
    ) =>
      withIdentity(async () => {
        const guard = await createSessionHistoryVisibilityGuard({
          config,
          requesterAgentId: "main",
          requesterSessionKey: currentKey,
          sandboxed: true,
        });
        return guard.checkRow({
          key,
          agentId: key === crossAgent ? "work" : "main",
          sessionId: options?.sessionId ?? expectDefined(key.split(":").at(-1), "session id"),
          archived: options?.archived ?? false,
        });
      }, options?.anonymous);
    try {
      await expect(
        withIdentity(
          () =>
            callAgentToolGatewayRequest({
              method: "sessions.describe",
              params: { key: oldChild, agentId: "main" },
            }),
          true,
        ),
      ).resolves.toMatchObject({
        session: { parentSessionKey: requester, childOwnerSessionKeys: [] },
      });
      expect(
        (await invoke("sessions_history", { sessionKey: oldChild }, true)).details,
      ).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ role: "user" })]),
      });
      await expect(boardAccess(oldChild, { anonymous: true })).resolves.toEqual({ allowed: true });
      await expect(boardAccess(ownShared)).resolves.toEqual({ allowed: true });
      await expect(boardAccess(crossAgent)).resolves.toEqual({ allowed: true });
      const unregisterStaleShare = createSessionVisibilityChecker.registerScopedAccessProvider(
        ({ action, requesterSessionKey, targetSessionKey }) =>
          action === "history" &&
          requesterSessionKey === requester &&
          targetSessionKey === ownShared
            ? { expectedSessionId: "retired-transcript" }
            : undefined,
      );
      try {
        await expect(boardAccess(ownShared)).resolves.toMatchObject({ allowed: false });
        await expect(invoke("sessions_history", { sessionKey: ownShared })).rejects.toThrow(
          "changed after access was granted",
        );
      } finally {
        unregisterStaleShare();
      }
      await expect(boardAccess(ownShared)).resolves.toEqual({ allowed: true });
      for (const key of [otherShared, ...hubs, "current"]) {
        await expect.soft(boardAccess(key), key).resolves.toMatchObject({ allowed: false });
      }
      for (const options of [
        { anonymous: true },
        { sessionId: "replacement" },
        { archived: true },
      ]) {
        await expect(boardAccess(ownShared, options)).resolves.toMatchObject({ allowed: false });
      }
      expect
        .soft((await invoke("sessions_list", { relationship: "created" })).details)
        .toMatchObject({
          sessions: expect.arrayContaining([expect.objectContaining({ key: own })]),
        });
      expect.soft((await invoke("sessions_history", { sessionKey: own })).details).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ role: "user" })]),
      });
      const recall = await invoke("sessions_search", { query: "quartz" });
      expect.soft(recall.details).toMatchObject({
        results: expect.arrayContaining([
          expect.objectContaining({ sessionKey: own, snippet: "quartz independent" }),
          expect.objectContaining({ sessionKey: crossAgent, snippet: "quartz remote" }),
          expect.objectContaining({ sessionKey: ownShared }),
        ]),
      });
      // Not another person's row, not a hub, and not an individual cron run, even one the
      // requester created: recall still drops cron runs.
      for (const key of [other, otherShared, ...hubs, cronRun]) {
        expect.soft(recall.details, key).toMatchObject({
          results: expect.not.arrayContaining([expect.objectContaining({ sessionKey: key })]),
        });
      }
      expect(
        (await invoke("sessions_search", { query: "quartz", sessionKey: own })).details,
      ).toMatchObject({
        results: [expect.objectContaining({ sessionKey: own })],
      });
      expect((await invoke("sessions_history", { sessionKey: crossAgent })).details).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ role: "user" })]),
      });
      await expect.soft(invoke("session_status", { sessionKey: own })).resolves.toMatchObject({
        details: { ok: true, sessionKey: own, changedModel: false },
      });
      expect((await invoke("sessions_list", {})).details).toMatchObject({
        sessions: expect.not.arrayContaining([expect.objectContaining({ key: other })]),
      });
      for (const name of ["sessions_history", "sessions_search"]) {
        expect((await invoke(name, { sessionKey: other, query: "quartz" })).details).toMatchObject({
          status: "forbidden",
        });
      }
      expect((await invoke("sessions_list", {})).details).toMatchObject({
        sessions: expect.arrayContaining([expect.objectContaining({ key: ownShared })]),
      });
      expect((await invoke("sessions_history", { sessionKey: ownShared })).details).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ role: "user" })]),
      });
      expect(
        (await invoke("sessions_search", { query: "quartz", sessionKey: ownShared })).details,
      ).toMatchObject({
        results: expect.arrayContaining([expect.objectContaining({ sessionKey: ownShared })]),
      });
      await expect(invoke("session_status", { sessionKey: ownShared })).resolves.toMatchObject({
        details: { ok: true, sessionKey: ownShared },
      });
      for (const key of [otherShared, ...hubs]) {
        expect.soft((await invoke("sessions_list", {})).details, key).toMatchObject({
          sessions: expect.not.arrayContaining([expect.objectContaining({ key })]),
        });
        for (const name of ["sessions_history", "sessions_search"]) {
          expect
            .soft((await invoke(name, { sessionKey: key, query: "quartz" })).details, key)
            .toMatchObject({ status: "forbidden" });
        }
        await expect
          .soft(invoke("session_status", { sessionKey: key }), key)
          .rejects.toThrow(/restricted|visible/);
      }
      await expect(invoke("session_status", { sessionKey: other })).rejects.toThrow(
        /restricted|visible/,
      );
      await expect(invoke("session_status", { sessionKey: own, model: "default" })).rejects.toThrow(
        /restricted|visible/,
      );
      expect((await invoke("sessions_history", { sessionKey: own }, true)).details).toMatchObject({
        status: "forbidden",
      });
      await expect(invoke("sessions_list", { user: foreign.id })).rejects.toThrow();
      const incognito = "agent:main:dashboard:incognito-private";
      for (const name of ["sessions_history", "sessions_search"]) {
        expect(
          (await invoke(name, { sessionKey: incognito, query: "quartz" })).details,
        ).toMatchObject({ status: "forbidden" });
      }
      await expect(invoke("session_status", { sessionKey: incognito })).rejects.toThrow(
        /not visible/,
      );
      // A shared transcript has other readers: creator reads are refused with the next step.
      currentKey = sharedRequester;
      tools = await createTools();
      await expect(boardAccess(ownShared)).resolves.toMatchObject({ allowed: false });
      const nextStep = /in a Draft session, which only you can read/;
      expect((await invoke("sessions_history", { sessionKey: own })).details).toMatchObject({
        status: "forbidden",
        error: expect.stringMatching(nextStep),
      });
      await expect(invoke("session_status", { sessionKey: own })).rejects.toThrow(nextStep);
      const sharedList = (await invoke("sessions_list", {})).details;
      expect(sharedList).toMatchObject({
        sessions: expect.not.arrayContaining([expect.objectContaining({ key: own })]),
      });
      expect(JSON.stringify(sharedList)).toMatch(nextStep);
      const sharedRecall = (await invoke("sessions_search", { query: "quartz" })).details;
      expect(sharedRecall).toMatchObject({
        results: expect.not.arrayContaining([expect.objectContaining({ sessionKey: own })]),
        warning: expect.stringMatching(nextStep),
      });
      currentKey = requester;
      tools = await createTools();
      // Each configuration starts new calls, not a policy change during admitted work.
      const baseConfig = config;
      for (const [policy, target] of [
        [{ sessions: { visibility: "self" } }, own],
        [{ sessions: { visibility: "agent" } }, crossAgent],
        [{ agentToAgent: { enabled: false } }, crossAgent],
      ] as const) {
        config = { ...baseConfig, tools: policy };
        setRuntimeConfigSnapshot(config);
        tools = await createTools();
        await expect(boardAccess(target)).resolves.toMatchObject({ allowed: false });
        expect((await invoke("sessions_list", {})).details).toMatchObject({
          sessions: expect.not.arrayContaining([expect.objectContaining({ key: target })]),
        });
        expect((await invoke("sessions_history", { sessionKey: target })).details).toMatchObject({
          status: "forbidden",
        });
        const restrictedRecall = await invoke("sessions_search", { query: "quartz" });
        expect(restrictedRecall.details).toMatchObject({
          results: expect.not.arrayContaining([expect.objectContaining({ sessionKey: target })]),
        });
        await expect(invoke("session_status", { sessionKey: target })).rejects.toThrow(
          /restricted|disabled|visible/,
        );
      }
    } finally {
      await disposeSessionReadContexts();
    }
  });
});

test("the creator fact follows the run's requester even when the Gateway connection carries no identity", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const human = ensureProfileForEmail("run-requester@example.test");
    const foreign = ensureProfileForEmail("someone-else@example.test");
    // No named roles: a Gateway client without a sharing identity is owner-equivalent on every row.
    // session.scope=global: the bare `global` session is agent-wide and every sender writes to it.
    const config: OpenClawConfig = {
      agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
      session: { scope: "global" },
    };
    setRuntimeConfigSnapshot(config);
    const requester = "agent:main:dashboard:draft-requester";
    const own = "agent:main:dashboard:own-earlier";
    const other = "agent:main:dashboard:other-person";
    for (const [key, creator] of [
      [requester, human.id],
      [own, human.id],
      [other, foreign.id],
      ["global", human.id],
    ] as const) {
      const sessionId = expectDefined(key.split(":").at(-1), "fixture session id");
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: key },
        {
          sessionId,
          updatedAt: Date.now(),
          // The agent-wide `global` session stays shared: every sender writes to it.
          visibility: key === other || key === "global" ? "shared" : "draft",
          createdActor: { type: "human", source: "profile", id: creator },
        },
      );
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionKey: key, sessionId },
        {
          cwd: "/fixture",
          updateMode: "none",
          messages: [
            {
              eventId: sessionId + "-message",
              message: { role: "user", content: "quartz " + sessionId },
              now: Date.now(),
            },
          ],
        },
      );
    }
    const context = requestContext(config);
    context.trackExecution = async (operation) => await operation();
    await initializeSessionReadContext(context);
    // A shared-secret connection: scopes, no signed-in profile.
    const connection: GatewayClient = { connect: identifiedClient(foreign.id).connect };
    const authority = createTestOperatorAuthority({
      profileId: human.id,
      scopes: ["operator.read"],
    });
    const tools = await createOpenClawToolsAsync({
      agentSessionKey: requester,
      config,
      sandboxed: true,
      disablePluginTools: true,
      disableMessageTool: true,
      wrapBeforeToolCallHook: false,
      pluginExecutionAuthority: authority,
    });
    const invoke = (name: string, args: Record<string, unknown>) =>
      withPluginRuntimeGatewayRequestScope(
        { context, client: connection, isWebchatConnect: () => false },
        () =>
          withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: requester,
              operatorAuthority: authority,
              gatewayContextResolver: () => context,
            },
            () =>
              expectDefined(
                tools.find((tool) => tool.name === name),
                name,
              ).execute(name, args),
          ),
      );
    try {
      const listed = (await invoke("sessions_list", {})).details;
      expect(listed).toMatchObject({
        sessions: expect.arrayContaining([expect.objectContaining({ key: own })]),
      });
      expect(listed).toMatchObject({
        sessions: expect.not.arrayContaining([expect.objectContaining({ key: other })]),
      });
      expect((await invoke("sessions_history", { sessionKey: other })).details).toMatchObject({
        status: "forbidden",
      });
      const recall = (await invoke("sessions_search", { query: "quartz" })).details;
      expect(recall).toMatchObject({
        results: expect.arrayContaining([expect.objectContaining({ sessionKey: own })]),
      });
      expect(recall).toMatchObject({
        results: expect.not.arrayContaining([expect.objectContaining({ sessionKey: other })]),
      });
      expect(
        (await invoke("sessions_search", { query: "quartz", sessionKey: other })).details,
      ).toMatchObject({ status: "forbidden" });
      await expect(invoke("session_status", { sessionKey: other })).rejects.toThrow(
        /restricted|visible/,
      );
      // Created by the requester but not private to them: no tool admits it as a creator read.
      for (const [name, args, leak] of [
        ["sessions_list", {}, /"key":"global"/],
        ["sessions_history", { sessionKey: "global" }, /quartz global/],
        ["sessions_search", { query: "quartz" }, /quartz global/],
        ["sessions_search", { query: "quartz", sessionKey: "global" }, /quartz global/],
        ["session_status", { sessionKey: "global" }, /"ok":true/],
      ] as const) {
        const outcome = await invoke(name, args).then(
          (result) => JSON.stringify(result.details),
          (error: unknown) => String(error),
        );
        expect.soft(outcome, name).not.toMatch(leak);
      }
    } finally {
      await disposeSessionReadContexts();
    }
  });
});
