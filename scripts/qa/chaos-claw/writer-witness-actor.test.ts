import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createSubscribedSessionHarness } from "../../../src/agents/embedded-agent-subscribe.e2e-harness.js";
import { guardSessionManager } from "../../../src/agents/session-tool-result-guard-wrapper.js";
import { persistAgentSessionMessage } from "../../../src/agents/sessions/agent-session-transcript.js";
import {
  sessionScope,
  assistantText,
} from "../../../src/agents/sessions/session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "../../../src/agents/sessions/session-manager-reader.test-support.js";
import { SessionManager } from "../../../src/agents/sessions/session-manager.js";
import { upsertSessionEntryCore } from "../../../src/config/sessions/session-accessor.js";
import {
  readTranscriptEventAtSeqInTransaction,
  readTranscriptIdentityByEventId,
} from "../../../src/config/sessions/session-accessor.sqlite-read.js";
import { getSessionKysely } from "../../../src/config/sessions/session-accessor.sqlite-scope.js";
import { executeSqliteQueryTakeFirstSync } from "../../../src/infra/kysely-sync.js";
import {
  SR01_HEADER,
  SR01_SLOTS,
  SR01_STRIDE,
  SR01_KEY,
  sr01Read,
  sr01SubscribeHost,
} from "../../../src/infra/sqlite-append-witness.js";
import { readOpenClawAgentDatabaseIdentity } from "../../../src/state/openclaw-agent-db-identity.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../../src/state/openclaw-agent-db-readonly-open.js";
import { withOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";

function fixtureDigest(value: unknown) {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v: unknown) =>
        isRecord(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest("hex");
}

it.each([
  "add",
  "already",
  "no-metadata",
  "publication",
  "content",
  "details",
  "metadata",
  "wrong-original-run",
  "wrong-guard-run",
  "wrong-stored-run",
  "missing-stored-run",
  "item-suffix",
  "equal-other-occurrence",
] as const)("tracks the real guarded message_end append: %s", async (mode) => {
  const publicationFailure = mode === "publication";
  const qualifies = ["add", "already", "no-metadata", "publication"].includes(mode);
  await withOpenClawTestState({ label: "sr01-writer" }, async (state) => {
    const file = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    mkdirSync(path.dirname(file), { recursive: true });
    closeSync(openSync(file, "wx", 0o600));
    const st = statSync(file, { bigint: true });
    const session = randomUUID(),
      scope = sessionScope(file, session),
      receiver = randomUUID();
    const plan = {
      attempt: randomUUID(),
      session,
      call: "call_mock_message_QA|fc_original",
      room: "QA-room",
      account: "default",
      nonce: "QA-nonce",
      mainFile: st.dev + ":" + st.ino,
    };
    const bus = { plan, data: new SharedArrayBuffer(4 * SR01_HEADER + SR01_SLOTS * SR01_STRIDE) };
    const stop = sr01SubscribeHost(bus);
    expect(getEnvironmentData(SR01_KEY)).toBeUndefined();
    try {
      await upsertSessionEntryCore(scope, { sessionId: session, updatedAt: 1 });
      await withSelectedTranscriptReader(
        scope,
        async (actor) => {
          if (!actor) throw new Error("No admitted actor");
          const raw = await SessionManager.openAsync(scope, state.workspaceDir);
          const run = randomUUID();
          const guardRun = mode === "wrong-guard-run" ? "other-run" : run;
          const write = raw.appendMessageWithTranscriptAnchorAsync.bind(raw);
          // The adverse cases change only the value handed to the genuine append after the real guard.
          const rawSpy = vi
            .spyOn(raw, "appendMessageWithTranscriptAnchorAsync")
            .mockImplementation((msg, opts) => {
              if (msg.role !== "toolResult") return write(msg, opts);
              const meta = Reflect.get(msg, "__openclaw");
              if (mode === "content")
                return write({ ...msg, content: [{ type: "text", text: "changed" }] }, opts);
              if (mode === "details")
                return write(
                  {
                    ...msg,
                    details: { ...(isRecord(msg.details) ? msg.details : {}), extra: true },
                  },
                  opts,
                );
              if (mode === "item-suffix")
                return write({ ...msg, toolCallId: "call_mock_message_QA|fc_other" }, opts);
              if (
                mode === "metadata" ||
                mode === "wrong-stored-run" ||
                mode === "missing-stored-run"
              ) {
                const changed = { ...(isRecord(meta) ? meta : {}) };
                if (mode === "metadata") changed.trace = "changed";
                else if (mode === "wrong-stored-run") changed.runId = "other-run";
                else delete changed.runId;
                return write(Object.assign({}, msg, { __openclaw: changed }), opts);
              }
              return write(msg, opts);
            });
          const manager = guardSessionManager(raw, {
            agentId: scope.agentId,
            sessionKey: scope.sessionKey,
            runId: guardRun,
          });
          await manager.appendMessageAsync(assistantText("control"));
          const rows = () =>
            Array.from({ length: SR01_SLOTS }, (_, i) => sr01Read(bus, i)).filter(
              (r) => r !== undefined,
            );
          expect(rows().some((r) => r.kind === "control-admitted")).toBe(true);
          const marker = new Error("synthetic publication failure");
          const real = actor.appendToolResult.bind(actor);
          const commands: Array<{
            command: string;
            event: string;
            wireSha256: string;
            appendDigest: string;
          }> = [];
          const spy = vi
            .spyOn(actor, "appendToolResult")
            .mockImplementation((cmd, auth, observer) => {
              if ("append" in cmd && cmd.append?.kind === "metadata") {
                const { message, event } = cmd.append.input;
                if (
                  typeof message?.messageJson === "string" &&
                  isRecord(event) &&
                  typeof event.id === "string"
                ) {
                  commands.push({
                    command: cmd.commandId,
                    event: event.id,
                    wireSha256: createHash("sha256")
                      .update(message.messageJson, "utf8")
                      .digest("hex"),
                    appendDigest: fixtureDigest(JSON.parse(message.messageJson)),
                  });
                }
              }
              return !publicationFailure
                ? real(cmd, auth, observer)
                : real(cmd, auth, {
                    ...observer,
                    committed(value) {
                      observer?.committed(value);
                      throw marker;
                    },
                  });
            });
          const meta = {
            trace: "keep",
            nested: { keep: true },
            ...(mode === "already"
              ? { runId: run }
              : mode === "wrong-original-run"
                ? { runId: "other-run" }
                : {}),
          };
          const message = {
            ...makeTextToolResult(plan.call, "message", "synthetic", false, 2),
            ...(mode === "no-metadata" ? {} : { __openclaw: meta }),
            details: {
              message: {
                id: receiver,
                direction: "outbound",
                accountId: "default",
                conversation: { kind: "channel", id: plan.room },
                text: plan.nonce,
              },
            },
          };
          const original = structuredClone(message);
          const expected = { ...original, __openclaw: { ...original.__openclaw, runId: run } };
          const originalDigest = fixtureDigest(original);
          const expectedDigest = fixtureDigest(expected);
          let actualId: string | undefined;
          const harness = createSubscribedSessionHarness({
            runId: run,
            sessionId: session,
            sessionExtras: { sessionId: session, sessionManager: manager },
          });
          try {
            harness.emit({ type: "message_end", message });
            const occurrence =
              mode === "equal-other-occurrence" ? structuredClone(message) : message;
            const result = persistAgentSessionMessage(manager, occurrence, {
              invalidateSerializedPrefixCache: false,
            });
            if (publicationFailure) await expect(result).rejects.toThrow();
            else {
              actualId = await result;
              expect(actualId).toEqual(expect.any(String));
            }
          } finally {
            spy?.mockRestore();
            rawSpy.mockRestore();
            harness.subscription.unsubscribe();
          }
          const events = rows(),
            host = events.find((r) => r.kind === "host-bind"),
            worker = events.find((r) => r.kind === "decoded");
          const ret = events.find((r) => r.kind === "tool-return");
          expect(ret).toMatchObject({
            call: plan.call,
            run,
            session,
            receiver,
            digest: originalDigest,
            storageForm:
              mode === "wrong-original-run"
                ? "unsupported"
                : mode === "already"
                  ? "already-bound"
                  : "add-run-id",
          });
          if (mode === "wrong-original-run") expect(ret).not.toHaveProperty("expectedAppendDigest");
          else expect(ret?.expectedAppendDigest).toBe(expectedDigest);
          const eventId = actualId ?? host?.event;
          if (typeof eventId !== "string") throw new Error("missing physical event ID");
          const read = withFreshOpenClawAgentDatabaseReadOnly(
            (db) => {
              expect(readOpenClawAgentDatabaseIdentity(db).identity).toBe(plan.mainFile);
              const keyed = readTranscriptIdentityByEventId(db, session, eventId);
              if (!keyed || keyed.eventId !== eventId) throw new Error("missing keyed identity");
              const event = readTranscriptEventAtSeqInTransaction(db, session, keyed.seq)?.event;
              if (!isRecord(event) || event.id !== eventId || !isRecord(event.message))
                throw new Error("missing keyed message");
              const leaf = executeSqliteQueryTakeFirstSync(
                db.db,
                getSessionKysely(db.db)
                  .selectFrom("session_transcript_index_state")
                  .select(["leaf_event_id", "indexed_seq", "needs_rebuild"])
                  .where("session_id", "=", session),
              );
              expect(leaf?.leaf_event_id).toBe(eventId);
              expect(Number(leaf?.indexed_seq)).toBe(keyed.seq);
              expect(Number(leaf?.needs_rebuild)).toBe(0);
              return { message: event.message, digest: fixtureDigest(event.message) };
            },
            { agentId: scope.agentId, path: file },
            { snapshot: true },
          );
          if (!read.found) throw new Error("no fresh reader");
          const stored = read.value;
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({ event: eventId, appendDigest: stored.digest });
          if (!qualifies) {
            expect(host).toBeUndefined();
            expect(worker).toBeUndefined();
            const adverse = structuredClone(expected);
            switch (mode) {
              case "content":
                adverse.content = [{ type: "text", text: "changed" }];
                break;
              case "details":
                Object.assign(adverse.details, { extra: true });
                break;
              case "metadata":
                Object.assign(adverse.__openclaw, { trace: "changed" });
                break;
              case "wrong-guard-run":
              case "wrong-stored-run":
                adverse.__openclaw.runId = "other-run";
                break;
              case "missing-stored-run":
                Reflect.deleteProperty(adverse.__openclaw, "runId");
                break;
              case "item-suffix":
                adverse.toolCallId = "call_mock_message_QA|fc_other";
                break;
            }
            expect(stored.message).toEqual(adverse);
            if (mode === "equal-other-occurrence" || mode === "wrong-original-run")
              expect(stored.digest).toBe(expectedDigest);
            else expect(stored.digest).not.toBe(expectedDigest);
            return;
          }
          expect(stored.message).toEqual(expected);
          expect(stored.digest).toBe(expectedDigest);
          if (mode === "already") expect(stored.digest).toBe(originalDigest);
          else expect(stored.digest).not.toBe(originalDigest);
          const toolReturnRef =
            "sha256:" +
            createHash("sha256").update(JSON.stringify(ret)).digest("hex") +
            ":" +
            ret?.seq;
          expect(host).toMatchObject({
            ...commands[0],
            call: plan.call,
            session,
            receiver,
            run,
            toolReturnRef,
            event: eventId,
            returnDigest: originalDigest,
            appendDigest: stored.digest,
          });
          expect(worker).toMatchObject({
            ...commands[0],
            event: eventId,
            command: host?.command,
            session,
            receiver,
            run,
            returnDigest: originalDigest,
            appendDigest: stored.digest,
            toolReturnRef,
          });
          const admitted = events.find(
            (r) =>
              r.kind === "admitted" &&
              r.source === worker?.source &&
              r.actor === worker?.actor &&
              r.request === worker?.request &&
              r.command === host?.command &&
              r.event === host?.event,
          );
          expect(admitted).toMatchObject({ mainFile: plan.mainFile, openedRole: "main" });
          expect(Number(admitted?.seq)).toBeGreaterThan(Number(worker?.seq));
          const warm = events.find(
            (r) =>
              r.kind === "control-admitted" &&
              r.source === worker?.source &&
              r.actor === worker?.actor &&
              r.generation === admitted?.generation,
          );
          expect(Number(warm?.seq)).toBeLessThan(Number(host?.seq));
          expect(
            events.find((r) => r.kind === "ready" && r.source === worker?.source),
          ).toMatchObject({
            tid: expect.any(Number),
            taskBirth: expect.any(String),
            processBirth: expect.any(String),
            boot: expect.any(String),
          });
          const tx = admitted?.transaction;
          expect(tx).toEqual(expect.any(String));
          expect(
            events.filter(
              (r) => r.kind === "native-leave" && r.transaction === tx && r.op === "commit",
            ),
          ).toMatchObject([{ command: host?.command, result: "ok" }]);
          expect(events.filter((r) => r.kind === "host-reconcile")).toMatchObject([
            {
              command: host?.command,
              outcome: publicationFailure ? "committed-with-publication-failure" : "committed",
            },
          ]);
          expect(Atomics.load(new Int32Array(bus.data), 1)).toBe(0);
        },
        true,
      );
    } finally {
      stop();
    }
  });
});
