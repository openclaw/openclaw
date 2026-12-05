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
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { createOpenClawToolsAsync } from "../openclaw-tools.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";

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
          // Draft: only the creator reads the requester's transcript, so creator reads may land there.
          visibility: key === requester ? "draft" : "shared",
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
    const invoke = (name: string, args: Record<string, unknown>, anonymous = false) =>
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
              () =>
                expectDefined(
                  tools.find((tool) => tool.name === name),
                  name,
                ).execute(name, args),
            ),
        ),
      );
    try {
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
        ]),
      });
      expect.soft(recall.details).toHaveProperty("results.length", 2);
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
