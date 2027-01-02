import { afterEach, expect, it, vi } from "vitest";
import type { SessionsProcessesListResult } from "../../../packages/gateway-protocol/src/schema/session-processes.js";
import { addSession, processSessionInstanceId } from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../agents/bash-process-registry.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { dispatchAuthorizationRequest } from "../server-methods.authorization.test-support.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import * as placementRuntime from "../worker-environments/placement-session-runtime.js";
import { activePlacement } from "../worker-environments/placement-suite.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { sessionProcessHandlers } from "./session-processes.js";

afterEach(() => {
  resetProcessRegistryForTests();
  vi.restoreAllMocks();
});
const stateOptions = { scenario: "minimal", prepareProfileCatalog: true } as const;

it.each([
  ["view", "operator.write", false, false],
  ["write", undefined, false, false],
  ["write", "operator.write", false, true],
  ["write", "operator.sessions.write", false, false],
  ["write", "operator.sessions.write", true, true],
] as const)(
  "projects and enforces process controls for %s with %s (own=%s, allowed=%s)",
  async (role, writeScope, own, allowed) => {
    await withOpenClawTestState(stateOptions, async (state) => {
      const cfg = rolePolicyConfig();
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const owner = roleClient("write", "process-owner");
      const viewer = roleClient(role, "process-viewer");
      viewer.connect.scopes = ["operator.read", ...(writeScope ? [writeScope] : [])];
      const key = "agent:main:process-test";
      const ownerId = (own ? viewer : owner).authenticatedUserProfile!.profileId;
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key },
        {
          sessionId: "session-process-test",
          updatedAt: 1,
          visibility: "shared",
          createdActor: { type: "human", source: "profile", id: ownerId },
        },
      );
      const record = createProcessSessionFixture({ id: "visible-build", backgrounded: true });
      record.scopeKey = key;
      record.agentId = "main";
      record.processActivity = { resultSettled: false, lastOutputAtMs: record.startedAt };
      addSession(record);
      const context = await createHistoryReadContext({ getRuntimeConfig: () => cfg });
      const dispatch = (method: string, params: Record<string, unknown>) => {
        return dispatchAuthorizationRequest(method, params, {
          context,
          client: viewer,
          extraHandlers: sessionProcessHandlers,
        });
      };
      const listed = await dispatch("sessions.processes.list", { key });
      const stopped = await dispatch("sessions.processes.stop", {
        key,
        sessionId: "session-process-test",
        processId: record.id,
        instanceId: "stale",
      });
      expect(stopped.mock.calls[0]?.[0]).toBe(allowed);
      if (allowed) {
        expect(stopped).toHaveBeenCalledWith(true, { requested: false });
      }
      expect(record.cancellationRequested).toBeUndefined();
      const process = expect.objectContaining({ processId: record.id, canStop: allowed });
      expect(listed).toHaveBeenCalledWith(true, expect.objectContaining({ processes: [process] }));
    });
  },
);

it("shows an automation's commands except from runs the viewer can't open", async () => {
  await withOpenClawTestState(stateOptions, async (state) => {
    const cfg = rolePolicyConfig();
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const other = roleClient("write", "run-owner");
    const viewer = roleClient("write", "automation-owner");
    viewer.connect.scopes = ["operator.read", "operator.sessions.write"];
    const key = "agent:main:cron:nightly";
    const seed = async (
      sessionKey: string,
      owner?: typeof viewer,
      visibility: "shared" | "draft" = "shared",
    ) => {
      const id = sessionKey.split(":").at(-1)!;
      if (owner) {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: id,
            updatedAt: 1,
            visibility,
            createdActor: {
              type: "human",
              source: "profile",
              id: owner.authenticatedUserProfile!.profileId,
            },
          },
        );
      }
      const record = createProcessSessionFixture({ id: `${id}-command`, backgrounded: true });
      record.scopeKey = sessionKey;
      record.agentId = "main";
      record.processActivity = { resultSettled: false, lastOutputAtMs: record.startedAt };
      addSession(record);
      return record;
    };
    await seed(key, viewer);
    const unrecorded = await seed(`${key}:run:unrecorded`);
    const shared = await seed(`${key}:run:shared`, other);
    const draft = await seed(`${key}:run:draft`, other, "draft");
    await seed("agent:main:cron:weekly:run:elsewhere");
    const context = await createHistoryReadContext({ getRuntimeConfig: () => cfg });
    const request = (client: typeof viewer, method: string, params: Record<string, unknown>) =>
      dispatchAuthorizationRequest(method, params, {
        context,
        client,
        extraHandlers: sessionProcessHandlers,
      });
    const list = async (client: typeof viewer) => {
      const respond = await request(client, "sessions.processes.list", { key });
      const result = respond.mock.calls[0]?.[1] as SessionsProcessesListResult;
      return Object.fromEntries(result.processes.map((row) => [row.processId, row.canStop]));
    };
    expect(await list(viewer)).toEqual({
      "nightly-command": true,
      "unrecorded-command": true,
      "shared-command": false,
    });
    expect(await list(other)).toMatchObject({ "shared-command": true, "draft-command": true });
    for (const record of [unrecorded, shared, draft]) {
      const respond = await request(viewer, "sessions.processes.stop", {
        key,
        sessionId: "nightly",
        processId: record.id,
        instanceId: processSessionInstanceId(record),
      });
      expect(respond).toHaveBeenCalledWith(true, { requested: record === unrecorded });
      expect(record.cancellationRequested).toBe(record === unrecorded || undefined);
    }
  });
});

it("lists Gateway-side processes for an OpenClaw session placed on a remote host", async () => {
  await withOpenClawTestState(stateOptions, async () => {
    const cfg = { agents: { defaults: { model: { primary: "anthropic/claude-test" } } } };
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:remote-process-test";
    const sessionId = "remote-process-test";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: key },
      { sessionId, updatedAt: 1, providerOverride: "anthropic", modelOverride: "claude-test" },
    );
    const record = createProcessSessionFixture({ id: "remote-build", backgrounded: true });
    record.scopeKey = key;
    record.agentId = "main";
    record.processActivity = { resultSettled: false, lastOutputAtMs: record.startedAt };
    addSession(record);
    const placement = activePlacement(sessionId, {
      sessionKey: key,
      executionMode: "remote-exec",
    });
    const context = await createHistoryReadContext({
      getRuntimeConfig: () => cfg,
      workerSessionPlacementService: {
        getMany: (ids: readonly string[]) =>
          new Map(ids.filter((id) => id === sessionId).map((id) => [id, placement])),
        prepareRuntimeRefresh: async () => ({
          placement,
          assertCurrent: () => {},
          release: () => {},
        }),
      } as never,
    });
    const respond = await dispatchAuthorizationRequest(
      "sessions.processes.list",
      { key },
      {
        context,
        client: roleClient("write", "remote-process-owner"),
        extraHandlers: sessionProcessHandlers,
      },
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        processes: [expect.objectContaining({ processId: record.id })],
      }),
    );
  });
});

it.each([true, false])(
  "keeps Gateway-owned processes controllable after a runtime switch (process present: %s)",
  async (present) => {
    await withOpenClawTestState(stateOptions, async () => {
      const cfg = { agents: { defaults: { model: { primary: "anthropic/claude-test" } } } };
      setRuntimeConfigSnapshot(cfg);
      vi.spyOn(placementRuntime, "resolveWorkerPlacementSessionRuntimeAsync").mockResolvedValue(
        "codex",
      );
      const key = "agent:main:switched-process-test";
      const sessionId = "switched-process-test";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key },
        { sessionId, updatedAt: 1, providerOverride: "anthropic", modelOverride: "claude-test" },
      );
      const record = createProcessSessionFixture({ id: "switched-build", backgrounded: true });
      record.scopeKey = key;
      record.agentId = "main";
      record.processActivity = { resultSettled: false, lastOutputAtMs: record.startedAt };
      if (present) {
        addSession(record);
      }
      const placement = activePlacement(sessionId, {
        sessionKey: key,
        executionMode: "remote-exec",
      });
      const context = await createHistoryReadContext({
        getRuntimeConfig: () => cfg,
        workerSessionPlacementService: {
          getMany: (ids: readonly string[]) =>
            new Map(ids.filter((id) => id === sessionId).map((id) => [id, placement])),
          prepareRuntimeRefresh: async () => ({
            placement,
            assertCurrent: () => {},
            release: () => {},
          }),
        } as never,
      });
      const request = (method: string, params: Record<string, unknown>) =>
        dispatchAuthorizationRequest(method, params, {
          context,
          client: roleClient("write", "switched-process-owner"),
          extraHandlers: sessionProcessHandlers,
        });
      const listed = await request("sessions.processes.list", { key });
      if (!present) {
        expect(listed.mock.calls[0]?.[0]).toBe(false);
        expect(JSON.stringify(listed.mock.calls[0]?.[2])).toContain(
          "remote process owner is unavailable",
        );
        return;
      }
      expect(listed).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ processes: [expect.objectContaining({ processId: record.id })] }),
      );
      const stopped = await request("sessions.processes.stop", {
        key,
        sessionId,
        processId: record.id,
        instanceId: "stale",
      });
      expect(stopped).toHaveBeenCalledWith(true, { requested: false });
    });
  },
);
