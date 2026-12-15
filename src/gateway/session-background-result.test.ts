import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { sanitizeAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import {
  persistAssistantTranscriptRepairRecord,
  repairPendingAssistantTranscriptTurns,
} from "../agents/command/assistant-transcript-repair.js";
import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../config/sessions/session-accessor.sqlite-read.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { derivePersistedSessionLifecyclePatch } from "../config/sessions/session-run-lifecycle-projection.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { buildBackgroundResultMessage } from "../sessions/background-session-result.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { onInternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../skills/runtime/run-usage.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { projectPublicSessionItems } from "./control-ui-public-session-project.js";
import {
  bindWorkflowResult,
  hasBackgroundTurnOwner,
  saveWorkflowResult,
} from "./session-background-turn.js";
import { buildSessionPreviewItems } from "./session-display-projection.js";
import { createSessionLifecyclePersistenceOwner } from "./session-lifecycle-persistence-owner.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { prepareProjectedSessionPresentation } from "./session-row-presentation.js";
import { createTestProjection } from "./session-row-projection.read-fixture.test-support.js";

it("releases the destination when restart recovery settles the interrupted workflow", () => {
  const entry = {
    sessionId: "source",
    updatedAt: 10,
    lifecycleRunId: "work",
    $backgroundTurn: { runId: "work", sourceId: "source", key: "copy", sessionId: "next" },
  };
  const patch = derivePersistedSessionLifecyclePatch({
    entry,
    currentLifecycleGeneration: "recovery",
    event: { runId: "work", ts: 40, data: { phase: "end", aborted: true, stopReason: "restart" } },
  });
  expect(hasBackgroundTurnOwner({ ...entry, ...patch })).toBe(false);
});

it("keeps the incoming and outgoing workflows distinct in a nested copy", async () => {
  await withOpenClawTestState({}, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const cfg = { session: { store: storePath } };
    const first = "agent:main:dashboard:first";
    const middle = "agent:main:dashboard:middle";
    const next = "agent:main:dashboard:next";
    const scope = { agentId: "main", storePath };
    await upsertSessionEntryCore(
      { ...scope, sessionKey: first },
      {
        sessionId: "a",
        updatedAt: 1,
        $backgroundTurn: { runId: "incoming", sourceId: "a", key: middle, sessionId: "b" },
      },
    );
    await upsertSessionEntryCore(
      { ...scope, sessionKey: middle },
      {
        sessionId: "b",
        updatedAt: 2,
        parentSessionKey: first,
        sidebarRoot: true,
        forkSource: { sessionKey: first, sessionId: "a" },
        $backgroundTurn: { runId: "outgoing", sourceId: "b", key: next, sessionId: "c" },
      },
    );
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const view = prepareProjectedSessionPresentation(projection);
    expect(view.snapshot({ key: middle, agentId: "main" }).row).toMatchObject({
      parentSessionKey: first,
      sidebarRoot: true,
      movedRunId: "incoming",
      backgroundRunId: "outgoing",
    });
  });
});

it.each([
  "done",
  "stopped",
  "transcript-only",
  "long",
  "repaired",
  "ellipsis",
  "retry",
  "next move",
  "missing",
  "empty",
  "stop overlap",
  "error overlap",
  "read failure",
] as const)("delivers a %s workflow once without making the original a child", async (status) => {
  await withOpenClawTestState({}, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const cfg = { session: { store: storePath } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:dashboard:source";
    const key = "agent:main:dashboard:destination";
    const runId = "active-workflow";
    const source = { sessionId: "original", updatedAt: 1, lifecycleRunId: runId };
    const entry = {
      sessionId: "copy",
      parentSessionKey: sessionKey,
      updatedAt: 2,
      forkSource: { sessionKey, sessionId: source.sessionId },
    };
    const scope = { agentId, storePath, sessionKey };
    const target = { ...scope, sessionKey: key };
    await upsertSessionEntryCore(scope, source);
    await upsertSessionEntryCore(target, entry);
    const activate = (activeId: string) => {
      registerAgentRunContext(activeId, {
        sessionKey,
        sessionId: source.sessionId,
        projectSessionActive: true,
      });
      recordRunSkillUsage({
        runId: activeId,
        name: "workflow",
        source: "workspace",
        activation: "read",
        workflow: true,
      });
      onTestFinished(() => {
        clearAgentRunContext(activeId);
        consumeRunSkillUsage(activeId);
      });
    };
    activate(runId);
    const bind = (id = runId, copyKey = key, copyEntry = entry) =>
      bindWorkflowResult({
        cfg,
        turn: { runId: id, sessionKey, skillName: "workflow" },
        copy: { agentId, storePath, key: copyKey, entry: copyEntry, isNew: true },
        assertCurrent: () => {},
      });
    await bind();
    await expect(bind()).rejects.toThrow("changed");
    const read = () => loadSessionEntry({ ...scope, readConsistency: "latest" });
    const original = read();
    expect(original?.spawnedBy).toBeUndefined();
    expect(original?.lifecycleRunId).toBe(runId);
    expect(getSubagentRunByRunId(runId)).toBeUndefined();
    const route = original?.$backgroundTurn;
    if (!route) {
      throw new Error("Missing workflow destination");
    }
    expect(route.key).toBe(key);
    const answer =
      status === "long" || status === "repaired" || status === "read failure"
        ? "Verified stock. ".repeat(350) + "End of report."
        : status === "ellipsis"
          ? "One more thing…"
          : "complete";
    const settle = (id: string, text: string, endedAt = 200) =>
      persistGatewaySessionLifecycleEvent({
        recordFailureNotice: false,
        sessionKey,
        agentId,
        event: {
          ts: endedAt,
          sessionId: source.sessionId,
          runId: id,
          data: {
            phase: "end",
            endedAt,
            ...(status === "stopped" || status === "stop overlap"
              ? { aborted: true, stopReason: "aborted" }
              : status === "error overlap"
                ? { stopReason: "error", error: "unavailable" }
                : status === "transcript-only" || status === "missing"
                  ? {}
                  : status === "empty"
                    ? { terminalReply: { disposition: "empty" } }
                    : { terminalReply: sanitizeAgentRunTerminalReply(text) }),
          },
        },
      });
    const messages = async () =>
      (await loadTranscriptEvents({ ...target, sessionId: entry.sessionId })).filter(
        (event) => isIndexedSessionEntry(event) && event.type === "message",
      );
    await settle("another-run", "other");
    expect(await messages()).toEqual([]);
    const late = status === "transcript-only" || status === "long" || status === "repaired";
    if (status === "retry" || status === "read failure" || status === "next move") {
      const fault =
        status === "read failure"
          ? vi
              .spyOn(
                await import("../config/sessions/session-transcript-match.js"),
                "findTranscriptEvent",
              )
              .mockRejectedValueOnce(new Error("Read failed"))
          : vi
              .spyOn(
                await import("../config/sessions/transcript.runtime.js"),
                "appendExactAssistantMessageToSessionTranscript",
              )
              .mockRejectedValueOnce(new Error("Write failed"));
      try {
        await settle(runId, answer);
        expect(await messages()).toEqual([]);
        expect(hasBackgroundTurnOwner(read()!)).toBe(false);
        using projection = await createTestProjection({ cfg, modelCatalog: [] });
        await projection.ensureMaterialized();
        expect(
          prepareProjectedSessionPresentation(projection).snapshot({ key, agentId }).row
            ?.workflowResultUnavailable,
        ).toBe(true);
      } finally {
        fault.mockRestore();
      }
    }
    if (status === "missing" || status === "empty") {
      await settle(runId, answer);
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      expect(
        prepareProjectedSessionPresentation(projection).snapshot({ key, agentId }).row
          ?.workflowResultUnavailable,
        "no final must leave a notice",
      ).toBe(true);
    }
    if (status === "stop overlap" || status === "error overlap") {
      const runtime = await import("../config/sessions/transcript.runtime.js");
      let reserved: boolean | undefined;
      const fault = vi
        .spyOn(runtime, "appendExactAssistantMessageToSessionTranscript")
        .mockImplementationOnce(async () => {
          reserved = hasBackgroundTurnOwner(read()!);
          throw new Error("Write failed");
        });
      try {
        await settle(runId, answer);
        expect(reserved, "reserve while writing the outcome").toBe(true);
      } finally {
        fault.mockRestore();
      }
    }
    const moveAgain = async () => {
      const next = "agent:main:dashboard:next";
      const nextEntry = { ...entry, sessionId: "second-copy" };
      await upsertSessionEntryCore({ ...scope, sessionKey: next }, nextEntry);
      activate("second");
      await persistGatewaySessionLifecycleEvent({
        sessionKey,
        agentId,
        event: {
          runId: "second",
          sessionId: source.sessionId,
          ts: 250,
          data: { phase: "start", startedAt: 250 },
        },
      });
      await bind("second", next, nextEntry);
      using reloaded = await createTestProjection({ cfg, modelCatalog: [] });
      await reloaded.ensureMaterialized();
      const view = prepareProjectedSessionPresentation(reloaded);
      expect(view.snapshot({ key: next, agentId }).row?.movedRunId).toBe("second");
      expect(
        view.snapshot({ key, agentId }).row?.workflowResultUnavailable,
        "first copy retains its notice",
      ).toBe(true);
    };
    if (["next move", "missing", "empty", "stop overlap", "error overlap"].includes(status)) {
      await moveAgain();
      return;
    }
    if (late) {
      await settle(runId, answer, 150);
      const pending = read();
      if (!pending?.$backgroundTurn) {
        throw new Error("Missing pending destination");
      }
      expect(pending.$backgroundTurn.delivery).toBe("waiting");
      expect(hasBackgroundTurnOwner(pending)).toBe(false);
      expect(
        hasBackgroundTurnOwner({
          ...pending,
          $backgroundTurn: {
            ...pending.$backgroundTurn,
            delivery: { pendingGeneration: "previous-gateway" },
          },
        }),
      ).toBe(false);
      expect(await messages()).toEqual([]);
      if (status === "long") {
        await moveAgain();
      }
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      const owner = createSessionLifecyclePersistenceOwner();
      const beforeMove = projection.capture({ key: sessionKey, agentId, storePath });
      if (status === "transcript-only") {
        await moveAgain();
        await projection.ensureMaterialized();
      }
      const runtime = await import("../config/sessions/transcript.runtime.js");
      const originalAppend = runtime.appendExactAssistantMessageToSessionTranscript;
      let reserved = false;
      const append = vi
        .spyOn(runtime, "appendExactAssistantMessageToSessionTranscript")
        .mockImplementation(async (params) => {
          if (params.sessionKey === key) {
            reserved = hasBackgroundTurnOwner(read()!);
          }
          return originalAppend(params);
        });
      const deliveries: Promise<void>[] = [];
      expect(
        owner.observeTranscript(
          {
            target: { ...scope, sessionId: source.sessionId },
            message: {
              role: "assistant",
              stopReason: "toolUse",
              content: "Still working",
              __openclaw: { runId },
            },
          },
          projection,
        ),
      ).toBeUndefined();
      const off = onInternalSessionTranscriptUpdate((event) => {
        const stale =
          status === "transcript-only" && event.target?.sessionKey === sessionKey
            ? vi.spyOn(projection, "capture").mockReturnValueOnce(beforeMove)
            : undefined;
        const delivery = owner.observeTranscript(event, projection);
        stale?.mockRestore();
        if (delivery) {
          deliveries.push(delivery);
        }
      });
      try {
        if (status === "repaired") {
          const current = read();
          if (!current) {
            throw new Error("Missing source chat");
          }
          const context = {
            sessionKey,
            sessionAgentId: agentId,
            storePath,
            config: cfg,
            sessionEntry: current,
            sessionStore: { [sessionKey]: current },
          };
          await persistAssistantTranscriptRepairRecord({
            context,
            runId,
            runOwnedSessionId: source.sessionId,
            replyText: answer,
          });
          expect(read()?.pendingTranscriptRepair?.[0]?.runId).toBe(runId);
          await repairPendingAssistantTranscriptTurns({ context });
          expect(read()?.pendingTranscriptRepair).toBeUndefined();
        } else {
          await persistSessionTranscriptTurn(
            { ...scope, sessionId: source.sessionId },
            {
              messages: [runId, "another-run"].map((id) => ({
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: id === runId ? answer : "other",
                  __openclaw: { runId: id },
                },
              })),
              touchSessionEntry: false,
              updateMode: "inline",
            },
          );
        }
        await Promise.all(deliveries);
        expect(reserved, "reserve during a late write").toBe(true);
      } finally {
        append.mockRestore();
        off();
        await owner.drain();
      }
    } else {
      if (status === "read failure") {
        await persistSessionTranscriptTurn(
          { ...scope, sessionId: source.sessionId },
          {
            runId,
            messages: [{ message: { role: "assistant", stopReason: "stop", content: answer } }],
            updateMode: "none",
            touchSessionEntry: false,
          },
        );
      }
      await settle(runId, answer);
    }
    if (status === "long" || status === "transcript-only") {
      expect(read()?.$backgroundTurn?.runId).toBe("second");
      expect(
        loadSessionEntry({ ...target, readConsistency: "latest" })?.$workflowResultUnavailable,
      ).toBeUndefined();
    } else {
      expect(read()?.$backgroundTurn?.endedAt).toBe(late ? 150 : 200);
    }
    const expected = status === "stopped" ? "workflow" : answer;
    const result = await messages();
    expect(read()?.$backgroundTurn?.delivery).toBeUndefined();
    expect(hasBackgroundTurnOwner(read()!)).toBe(status === "long" || status === "transcript-only");
    const replay = (outcome: string | { interrupted: string }) =>
      saveWorkflowResult(route, agentId, storePath, outcome, sessionKey);
    const repeat = () => replay(status === "stopped" ? { interrupted: expected } : expected);
    expect(
      status === "long"
        ? await withSessionTurn({ ...target, sessionId: entry.sessionId }, repeat)
        : await repeat(),
    ).toMatchObject({ ok: true });
    expect(result).toMatchObject([
      {
        message: {
          role: "assistant",
          model: "automation-result",
          openclawAutomation: { kind: "session", sessionKey },
          provenance: { kind: "inter_session", sourceSessionKey: sessionKey },
          stopReason: status === "stopped" ? "aborted" : "stop",
          content: [{ type: "text", text: expected }],
        },
      },
    ]);
    const delivered = result.map(readTranscriptEventMessage);
    if (status === "done") {
      expect(
        buildSessionPreviewItems(
          [{ role: "user", content: "Local question" }, ...delivered],
          5,
          240,
        ),
        "shared preview excludes linked content",
      ).toEqual([{ role: "user", text: "Local question" }]);
    }
    const visible = projectPublicSessionItems([
      { role: "assistant", content: "Ordinary copy reply" },
      ...delivered,
      { ...delivered[0], openclawAutomation: undefined, idempotencyKey: undefined },
      {
        role: "assistant",
        content: "Previous workflow result",
        idempotencyKey: "workflow-result:previous",
        openclawAutomation: { kind: "session", sessionKey },
      },
    ]);
    expect(
      visible.map((item) => item.sourceIndex),
      "only locally authored replies are public",
    ).toEqual([0]);
    if (status === "done") {
      const sent = buildBackgroundResultMessage({
        ...target,
        sessionId: entry.sessionId,
        text: "Intended outbound reply",
        idempotencyKey: "outbound:receipt",
        provenance: { kind: "session", sessionKey },
      });
      expect(projectPublicSessionItems([sent])).toMatchObject([
        { kind: "message", text: "Intended outbound reply" },
      ]);
    }
    expect(await messages()).toEqual(result);
    await settle(runId, answer);
    if (status === "stopped") {
      await expect(replay("complete")).rejects.toThrow("conflicts with the admitted message");
    }
    expect(await messages()).toEqual(result);
    await upsertSessionEntryCore(target, { sessionId: "replacement", updatedAt: 300 });
    expect(await replay("complete")).toMatchObject({ ok: false, code: "session-rebound" });
  });
});
