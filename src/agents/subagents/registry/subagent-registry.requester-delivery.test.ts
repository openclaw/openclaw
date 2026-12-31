import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import * as config from "../../../config/config.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { callGateway } from "../../../gateway/call.js";
import { bindGatewayLifecycleRequest } from "../../../gateway/server-lifecycle-runtime-context.js";
import { createContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { onAgentEvent } from "../../../infra/agent-events.js";
import { publishSystemEventStoreResolver } from "../../../infra/system-event-ownership.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { readPendingOwed } from "../../../sessions/owed.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { resumeSubagentRun } from "./subagent-registry.js";
import {
  channelOwnerAuthority,
  finishChild,
  registerFromTurn,
  watchParentTurns,
} from "./subagent-registry.requester-automation-custody.test-support.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.test-helpers.js";

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../gateway/call.js", { spy: true });
vi.mock("../../../gateway/server-lifecycle-runtime-context.js", { spy: true });
vi.mock("../../../infra/agent-events.js", { spy: true });

afterEach(async () => {
  await resetSubagentRegistryForTests({ persist: false });
  publishSystemEventStoreResolver(undefined);
  vi.restoreAllMocks();
});

it("delivers a finished child to the live requester when the recorded store path differs", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const requesterSessionKey = "agent:main:main";
    let cfg = {
      session: { store: state.path("sessions.json") },
      commands: { ownerAllowFrom: ["discord:111"] },
    };
    const useStore = async (store: string) => {
      cfg = { ...cfg, session: { store } };
      config.setRuntimeConfigSnapshot(cfg);
      vi.mocked(config.getRuntimeConfig).mockReturnValue(cfg);
      await upsertSessionEntryCore(
        { storePath: store, sessionKey: requesterSessionKey, agentId: "main" },
        { sessionId: "live-requester", updatedAt: 1 },
      );
    };
    await useStore(cfg.session.store);
    publishSystemEventStoreResolver(() => cfg.session.store);
    vi.mocked(callGateway).mockResolvedValue({ status: "pending" });
    vi.mocked(bindGatewayLifecycleRequest).mockReturnValue(callGateway);
    vi.mocked(onAgentEvent).mockReturnValue(() => {});
    const runId = "finished-child";
    const text = `Finished result from ${runId}`;
    const readableInLiveChat: boolean[] = [];
    const turns = watchParentTurns(async ({ target }) => {
      const saved = await readPendingOwed({
        id: `subagent:${runId}`,
        to: chatRef({
          agentId: expectDefined(target.agentId, "parent agent"),
          sessionKey: expectDefined(target.sessionKey, "parent chat"),
          storePath: expectDefined(target.storePath, "parent store"),
        }),
        kind: "exec",
        text,
      });
      readableInLiveChat.push(saved !== undefined);
    });
    await registerFromTurn({
      context: createContext([], () => cfg),
      authority: channelOwnerAuthority(cfg, {
        channelId: "discord",
        accountId: "default",
        senderId: "111",
      }),
      registration: {
        runId,
        childSessionKey: `agent:main:subagent:${runId}`,
        childAgentId: "main",
        sessionEntry: { sessionId: `session-${runId}` },
        requesterAgentId: "main",
        requesterSessionKey,
        requesterDisplayKey: "main",
        task: "produce child result",
        cleanup: "keep",
        expectsCompletionMessage: true,
      },
    });
    const recordedStorePath = subagentRuns.get(runId)?.requesterStorePath;
    expect(recordedStorePath).toBeDefined();
    await useStore(state.path("moved", "sessions.json"));
    await mutateSubagentRuns([runId], (rows) => {
      const draft = structuredClone(expectDefined(rows.get(runId), "registered child"));
      finishChild(draft, text);
      return { value: undefined, postimages: new Map([[runId, draft]]) };
    });

    resumeSubagentRun(runId);
    await vi.waitFor(
      () =>
        expect(loadSubagentRegistryFromSqlite().get(runId)?.delivery?.status).toBe("delivered"),
      { timeout: 10_000 },
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]!.text).toContain(text);
    expect(turns[0]!.target.storePath).not.toBe(recordedStorePath);
    expect(readableInLiveChat).toEqual([true]);
  });
});
