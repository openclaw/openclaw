import assert from "node:assert/strict";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { assertTranscriptContinuationWriteAllowed } from "../../config/sessions/session-accessor.sqlite-transcript-write-guard.js";
import * as writeContext from "../../config/sessions/transcript-write-context-store.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  acquireAgentDeliveryLease,
  commitDeliveryAdoptionInAgentDatabase,
} from "../../state/continuation-lineage-adoption.js";
import { runWithContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { sessionScope } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { appendSessionTranscriptNote } from "./session-manager-write-admission.js";
import { SessionManager } from "./session-manager.js";

const BLOCKED = "Continuation effect blocked: missing_continuation_context";

afterEach(() => vi.restoreAllMocks());

type Route = "metadata" | "actor" | "unbound";

async function withRoute(
  route: Route,
  run: (fixture: {
    append: (text: string) => Promise<unknown>;
    adopt: (turnRunId: string) => void;
    fence: (turnRunId: string) => void;
    asTurn: <T>(turnRunId: string, write: () => T) => T;
    texts: () => Promise<string[]>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label: `custody-${route}` }, async (state) => {
    const sessionId = `custody-${route}`;
    const databasePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const target = { ...sessionScope(databasePath, sessionId), env: state.env };
    await replaceSessionEntry(target, { sessionId, updatedAt: 1, lifecycleRevision: "r1" });
    const database = () => {
      const { db } = openOpenClawAgentDatabase({
        agentId: "main",
        env: state.env,
        path: databasePath,
      });
      assert(!isPostgresSqlConnection(db), "Expected a SQLite agent store");
      return db;
    };
    const fixture = {
      adopt(turnRunId: string) {
        const db = database();
        const now = Date.now();
        const entryId = `entry-${turnRunId}`;
        const lease = acquireAgentDeliveryLease(db, {
          entryId,
          turnRunId,
          leaseTtlMs: 30_000,
          now,
        });
        expect(
          commitDeliveryAdoptionInAgentDatabase(db, {
            entryId,
            rootEntryId: entryId,
            sourceRecordId: null,
            originSummaryJson: "{}",
            turnRunId,
            fencingGeneration: lease.fencingGeneration,
            bootEpoch: 1,
            agentId: "main",
            sessionKey: target.sessionKey,
            ownerLineageId: "lineage",
            recoveryPrincipalId: null,
            authorityEpoch: 1,
            adoptedSessionId: sessionId,
            adoptedLifecycleRevision: "r1",
            expectedRecipientEpoch: null,
            payloadJson: "{}",
            now,
          }),
        ).toEqual({ adopted: true });
      },
      fence(turnRunId: string) {
        database()
          .prepare(
            `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
             VALUES (?, 'main', ?, 'test', ?)`,
          )
          .run(turnRunId, target.sessionKey, Date.now());
      },
      asTurn: <T>(turnRunId: string, write: () => T) =>
        runWithContinuationTurnContext(
          { db: database(), turnRunId, entryIds: [], rootEntryIds: [] },
          write,
        ),
      texts: async () =>
        (await loadTranscriptEvents(target)).flatMap((event) => {
          const text = JSON.stringify(event).match(/note-[a-z]+/u)?.[0];
          return text ? [text] : [];
        }),
    };
    if (route === "unbound") {
      await run({
        ...fixture,
        append: (text) => appendSessionTranscriptNote(target, makeUserMessage(text, 1)),
      });
      return;
    }
    const manage = async () => {
      const manager = await SessionManager.openAsync(target, state.workspaceDir);
      await run({
        ...fixture,
        append: (text) => manager.appendMessageAsync(makeUserMessage(text, 1)),
      });
    };
    await (route === "actor" ? withSelectedTranscriptReader(target, manage, true) : manage());
  });
}

function whenSent(run: () => void) {
  const send = writeContext.withContinuationTurnState;
  let sent = false;
  vi.spyOn(writeContext, "withContinuationTurnState").mockImplementation((input) => {
    const command = send(input);
    if (!sent) {
      sent = true;
      run();
    }
    return command;
  });
  return () => expect(sent).toBe(true);
}

it.each(["metadata", "actor", "unbound"] as const)(
  "refuses a %s append when a delivery is adopted after the host sends it",
  (route) =>
    withRoute(route, async ({ append, adopt, texts }) => {
      await append("note-before");
      const expectSent = whenSent(() => adopt("other-turn"));
      await expect(append("note-refused")).rejects.toThrow(BLOCKED);
      expectSent();
      expect(await texts()).toEqual(["note-before"]);
    }),
);

it.each(["metadata", "actor", "unbound"] as const)(
  "keeps a committed %s append and refuses the next one once a delivery is adopted",
  (route) =>
    withRoute(route, async ({ append, adopt, texts }) => {
      await append("note-committed");
      adopt("other-turn");
      await expect(append("note-refused")).rejects.toThrow(BLOCKED);
      expect(await texts()).toEqual(["note-committed"]);
    }),
);

it.each(["metadata", "actor", "unbound"] as const)(
  "lets a turn write %s appends beside its own adoption until it is fenced",
  (route) =>
    withRoute(route, async ({ append, adopt, fence, asTurn, texts }) => {
      adopt("own-turn");
      await asTurn("own-turn", () => append("note-own"));
      const expectSent = whenSent(() => fence("own-turn"));
      await expect(asTurn("own-turn", () => append("note-fenced"))).rejects.toThrow(
        "Continuation effect blocked: turn_fenced",
      );
      expectSent();
      expect(await texts()).toEqual(["note-own"]);
    }),
);

it.each(["metadata", "actor", "unbound"] as const)(
  "refuses a %s append that does not say which turn it belongs to",
  (route) =>
    withRoute(route, async ({ append, texts }) => {
      vi.spyOn(writeContext, "withContinuationTurnState").mockImplementation((input) => input);
      await expect(append("note-unbound")).rejects.toThrow(BLOCKED);
      expect(await texts()).toEqual([]);
    }),
);

it("checks a write only inside its own transaction", () =>
  withOpenClawTestState({ label: "custody-transaction" }, async (state) => {
    const options = { agentId: "main", env: state.env };
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:main",
      continuationTurnState: { kind: "no-active-turn" } as const,
    };
    expect(() =>
      assertTranscriptContinuationWriteAllowed(openOpenClawAgentDatabase(options), scope, scope),
    ).toThrow("requires the owning write transaction");
    const checked = runOpenClawAgentWriteTransaction((database) => {
      assertTranscriptContinuationWriteAllowed(database, scope, scope);
      return "checked";
    }, options);
    expect(expectDefined(checked, "transaction result")).toBe("checked");
  }));
