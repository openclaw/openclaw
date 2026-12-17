import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import type { StorageOffer } from "./storage-driver.ts";
import type { captureStorage, LiveReaderPlan } from "./storage-fresh-reader.ts";

const file = "scripts/qa/chaos-claw/storage-exploration.test.ts";
const seed = "CC-BRANCH-01";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const pins = [
  [
    "c70016fa44798879dfa0b5d086f74a1afeb162cb",
    ".storage-reader-c70016fa.ts",
    "c752c0629645f690133c5e68aeaa7c705a97e9d5cf5b997014c2926d8afaf902",
  ],
  [
    "ed45b377bdc698c0f68d846b7c0b831cc45b7291",
    "storage-fresh-reader.ts",
    "763c91b61d432c45b8b903bd85e36d80bcc08c00f615c1b5862e333c5cc9466a",
  ],
] as const;
class Gap extends Error {}
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Gap(reason);
}
type N = { alias: string; key: string; event: string; parent: string | null };
const content = (alias: string) => "store exploration " + alias;
type Put = (kind: string, value: unknown) => string;
type Move = { actor: "store"; from: string; cursor: string; chosen: StorageOffer; makes?: string };
type Mark = {
  session: string;
  file: string;
  key: string;
  event: string;
  seq: number;
  digest: string;
  active: boolean;
  ref: string;
  path: string[];
};
type Difference = {
  kind: "availability" | "wrong-value";
  signature: string;
  prefix: Move[];
  proof: string[];
};
type Result = {
  status: "candidate" | "incomplete" | "counterexample";
  signature: string;
  prefix: Move[];
  proof: string[];
  session: string;
  first: Difference | null;
};
type BoundRow = {
  session: string;
  file: string;
  key: string;
  event: string;
  seq: number;
  digest: string;
  leaf: string;
  high: number;
  path: { event: string; parent: string | null; seq: number }[];
};
type Arm =
  | { kind: "unbound"; reason: string; request?: string }
  | { kind: "refusal"; reason: string; request: string }
  | (BoundRow & {
      kind: "value";
      request: string;
      connection: string;
      onBranch: boolean;
      labels: (string | null)[][];
      difference: "membership" | "lineage" | "high-water" | null;
    });
type Revision = (typeof pins)[number][0];
type Pair = Readonly<Record<Revision, Arm>>;
const oldPin = pins[0][0],
  newPin = pins[1][0];

function transition(previous: Mark | undefined, current: Mark) {
  if (!previous) return current.active ? "read-active" : "read-inactive";
  need(
    previous.session === current.session &&
      previous.file === current.file &&
      previous.key === current.key &&
      previous.event === current.event &&
      previous.seq === current.seq &&
      previous.digest === current.digest &&
      previous.ref !== current.ref,
    "different-focus-or-content",
  );
  return previous.active && !current.active
    ? "active-to-off"
    : !previous.active && current.active
      ? "reactivated"
      : current.active
        ? "read-active"
        : "read-inactive";
}
function candidateCut(edge: string, pair: Pair, supportedReason: string | null, ref: BoundRow) {
  const old = pair[oldPin],
    fixed = pair[newPin];
  return (
    edge === "active-to-off" &&
    supportedReason !== null &&
    old.kind === "refusal" &&
    old.reason === supportedReason &&
    fixed.kind === "value" &&
    fixed.difference === null &&
    fixed.onBranch === false &&
    fixed.session === ref.session &&
    fixed.file === ref.file &&
    fixed.key === ref.key &&
    fixed.event === ref.event &&
    fixed.seq === ref.seq &&
    fixed.digest === ref.digest &&
    fixed.high === ref.high &&
    fixed.leaf === ref.leaf &&
    ref.path.length > 0 &&
    ref.path.at(-1)?.event === ref.leaf &&
    !ref.path.some((n) => n.event === ref.event) &&
    same(fixed.path, ref.path)
  );
}
function replayOperand(row: Move, cursor: string, legal: StorageOffer[]) {
  if (row.actor !== "store" || row.cursor !== cursor) return undefined;
  return legal.find((x) => x.op === row.chosen.op && x.alias === row.chosen.alias);
}
function sameActions(a: Move[], b: readonly Move[]) {
  return (
    a.length === b.length &&
    a.every(
      (m, i) =>
        m.actor === b[i]?.actor &&
        m.cursor === b[i].cursor &&
        m.makes === b[i].makes &&
        m.chosen.op === b[i].chosen.op &&
        m.chosen.alias === b[i].chosen.alias,
    )
  );
}
function reproduced(original: Result, replay: Result, actions: readonly Move[]) {
  return (
    original.status !== "incomplete" &&
    replay.status === original.status &&
    original.session !== replay.session &&
    original.first !== null &&
    replay.first !== null &&
    original.first.kind === replay.first.kind &&
    original.first.signature === replay.first.signature &&
    original.signature === replay.signature &&
    original.proof.length >= 3 &&
    replay.proof.length >= 3 &&
    original.first.proof.length >= 3 &&
    replay.first.proof.length >= 3 &&
    replay.first.proof.every((ref) => !original.first!.proof.includes(ref)) &&
    replay.proof.every((ref) => !original.proof.includes(ref)) &&
    sameActions(replay.prefix, actions)
  );
}

async function owners() {
  const [fixture, manager, fresh, identity, keyed, event, active, scope, query, driver, kysely] =
    await Promise.all([
      import("../../../src/agents/sessions/session-manager-fixtures.test-support.js"),
      import("../../../src/agents/sessions/session-manager.js"),
      import("../../../src/state/openclaw-agent-db-readonly-open.js"),
      import("../../../src/state/openclaw-agent-db-identity.js"),
      import("../../../src/config/sessions/session-accessor.sqlite-read.js"),
      import("../../../src/config/sessions/session-accessor.sqlite-transcript-metadata-read.js"),
      import("../../../src/config/sessions/session-accessor.sqlite-transcript-parent.js"),
      import("../../../src/config/sessions/session-accessor.sqlite-scope.js"),
      import("../../../src/infra/kysely-sync.js"),
      import("./storage-driver.ts"),
      import("kysely"),
    ]);
  return {
    fixture,
    manager,
    fresh,
    identity,
    keyed,
    event,
    active,
    scope,
    query,
    driver,
    sql: kysely.sql,
  };
}
type Owners = Awaited<ReturnType<typeof owners>>;
function reference(api: Owners, p: LiveReaderPlan, nodes: N[]) {
  const S = p.physical;
  const view = api.fresh.withFreshOpenClawAgentDatabaseReadOnly(
    (db) => {
      const fid = api.identity.readOpenClawAgentDatabaseIdentity(db);
      need(
        api.identity.isOpenClawAgentDatabasePathCurrent(db) &&
          fid.identity === p.mainFile &&
          db.path === p.path &&
          db.agentId === p.agent &&
          fid.canonicalPath === p.path,
        "reference-file",
      );
      const wal = db.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown };
      need(wal?.journal_mode === "wal", "reference-not-WAL");
      const q = api.scope.getSessionKysely(db.db);
      const { executeSqliteQueryTakeFirstSync: first, executeSqliteQuerySync: all } = api.query;
      const physical = first(
        db.db,
        q.selectFrom("session_nodes").select("current_session_id").where("session_key", "=", p.key),
      );
      const cold = first(
        db.db,
        q
          .selectFrom("session_transcript_cold_archives")
          .select("session_id")
          .where("session_id", "=", S),
      );
      const projection = first(
        db.db,
        q
          .selectFrom("session_transcript_index_state")
          .select(["needs_rebuild", "indexed_seq", "leaf_event_id"])
          .where("session_id", "=", S),
      );
      const hot = all(
        db.db,
        q
          .selectFrom("transcript_events")
          .select([
            "seq",
            /* kysely-allow-raw: bound hot payload bytes before decoding the fixture rows. */
            api.sql<number>`CASE WHEN event_zstd IS NULL THEN length(CAST(event_json AS BLOB)) ELSE event_utf8_bytes END`.as(
              "bytes",
            ),
          ])
          .where("session_id", "=", S)
          .orderBy("seq", "asc")
          .limit(33),
      ).rows;
      need(
        !cold &&
          physical?.current_session_id === S &&
          hot.length > 1 &&
          hot.length <= 32 &&
          hot.every(
            (v, i) => Number(v.seq) === i && Number(v.bytes) > 0 && Number(v.bytes) <= 131072,
          ) &&
          hot.reduce((sum, v) => sum + Number(v.bytes), 0) <= 2097152,
        "reference-incomplete-history",
      );
      need(projection, "missing-projection");
      const dirty = Number(projection.needs_rebuild),
        indexed = Number(projection.indexed_seq);
      need(
        (dirty === 0 && indexed === hot.length - 1) ||
          (dirty === 1 && Number.isSafeInteger(indexed) && indexed >= -1 && indexed < hot.length),
        "unsupported-projection",
      );
      const prior = new Map<string, string | null>(),
        keys = new Map(nodes.map((n) => [n.event, n]));
      const facts: {
        alias: string;
        key: string;
        event: string;
        seq: number;
        digest: string;
        parent: string | null;
      }[] = [];
      let redirectedLeaf = false;
      for (const [seq] of hot.entries()) {
        const entry = api.event.readTranscriptEventAtSeqInTransaction(db, S, seq);
        const e = entry?.event as Record<string, unknown> | undefined;
        need(
          entry?.seq === seq && e && typeof e.id === "string" && !prior.has(e.id),
          "reference-decode",
        );
        if (seq === 0) {
          need(e.type === "session" && e.id === S, "reference-header");
          continue;
        }
        const rawParent = e.parentId;
        need(
          rawParent === null || (typeof rawParent === "string" && prior.has(rawParent)),
          "reference-parent",
        );
        if (e.type === "leaf") {
          need(
            e.targetId === null ||
              (typeof e.targetId === "string" && keys.has(e.targetId) && prior.has(e.targetId)),
            "reference-target",
          );
          need(
            e.appendParentId === undefined ||
              e.appendParentId === null ||
              (typeof e.appendParentId === "string" && prior.has(e.appendParentId)),
            "reference-append-target",
          );
          need(e.appendMode === undefined, "unsupported-side-control");
          redirectedLeaf ||= rawParent !== e.targetId;
          prior.set(e.id, e.targetId);
          continue;
        }
        const n = keys.get(e.id),
          m = e.message as Record<string, unknown> | undefined;
        const payload = m?.content;
        const text =
          typeof payload === "string"
            ? payload
            : Array.isArray(payload) && payload.length === 1 && payload[0]?.type === "text"
              ? payload[0].text
              : undefined;
        need(
          n &&
            e.type === "message" &&
            m?.role === "user" &&
            m.idempotencyKey === n.key + ":user" &&
            typeof text === "string" &&
            text === content(n.alias),
          "reference-content-or-key",
        );
        const ident = api.keyed.readTranscriptIdentityByEventId(db, S, n.event);
        const matches = all(
          db.db,
          q
            .selectFrom("transcript_event_identities")
            .select(["seq", "event_id"])
            .where("session_id", "=", S)
            .where("message_idempotency_key", "=", n.key + ":user")
            .limit(2),
        ).rows;
        need(
          ident?.eventId === n.event &&
            ident.seq === seq &&
            matches.length === 1 &&
            matches[0]?.event_id === n.event &&
            Number(matches[0].seq) === seq,
          "reference-key-index",
        );
        const expected = n.parent === null ? null : nodes.find((x) => x.alias === n.parent)?.event;
        need(
          expected !== undefined && (rawParent === null ? null : prior.get(rawParent)) === expected,
          "symbolic-parent",
        );
        prior.set(e.id, e.id);
        facts.push({ ...n, seq, digest: sha(text) });
      }
      need(
        facts.length === nodes.length && new Set(nodes.map((n) => n.key)).size === nodes.length,
        "reference-inventory",
      );
      const path = api.active.readActiveTranscriptPathInTransaction(db, S).map((x) => x.id);
      const leaf = keys.get(path.at(-1) ?? "");
      need(leaf, "unknown-active-leaf");
      let tip: N | undefined = leaf;
      const model: string[] = [];
      while (tip) {
        need(!model.includes(tip.event), "model-cycle");
        model.push(tip.event);
        tip = nodes.find((n) => n.alias === tip!.parent);
      }
      need(
        JSON.stringify(model.reverse()) === JSON.stringify(path) &&
          api.identity.isOpenClawAgentDatabasePathCurrent(db),
        "reference-path",
      );
      need(dirty === 1 || projection.leaf_event_id === leaf.event, "reference-index-leaf");
      return {
        connection: fid.incarnation,
        state: {
          session: S,
          file: fid.identity,
          high: hot.length - 1,
          dirty,
          indexed,
          redirectedLeaf,
          path,
          facts,
        },
      };
    },
    { agentId: p.agent, path: p.path },
    { snapshot: true },
  );
  need(view.found, "reference-open");
  return view.value;
}
type Ref = ReturnType<typeof reference>;
type Reader = typeof captureStorage;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function runFixture(
  api: Owners,
  readers: Readonly<Record<Revision, Reader>>,
  pass: number,
  put: Put,
  check: () => void,
  cleanupEnd: number,
  replay?: readonly Move[],
): Promise<Result> {
  const S = randomUUID(),
    prefix: Move[] = [],
    proof: string[] = [];
  let root: string | undefined,
    entered = false,
    callbackDone = false,
    joined = false;
  const log: Put = (kind, value) => put(kind, { pass, S, value });
  let first: Difference | null = null;
  const end = (status: Result["status"], signature: string): Result => ({
    status,
    signature,
    prefix: [...prefix],
    proof: [...proof],
    session: S,
    first,
  });
  try {
    check();
    const result = await api.fixture.withSessionState(S, async ({ state, scope }) => {
      entered = true;
      root = state.root;
      try {
        const filePath = realpathSync(scope.storePath),
          st = statSync(filePath, { bigint: true });
        const p: LiveReaderPlan = {
          attempt: randomUUID(),
          agent: scope.agentId,
          key: scope.sessionKey,
          physical: S,
          path: filePath,
          mainFile: st.dev + ":" + st.ino,
        };
        const m = await api.manager.SessionManager.openAsync(scope, state.workspaceDir);
        const nodes: N[] = [],
          sampled = new Set<string>(),
          requests = new Set<string>();
        const last = new Map<string, Mark>();
        let cursor = "anchor",
          lastCut = "";
        const edges = new Set<string>();
        const labels = (v: Ref) =>
          v.state.path.map((e) => {
            const n = nodes.find((x) => x.event === e);
            need(n, "unowned-path-event");
            return n.alias;
          });
        const node = (alias: string) => {
          const n = nodes.find((n) => n.alias === alias);
          need(n, "unknown-alias");
          return n;
        };
        function observeRef(label: string) {
          check();
          const v = reference(api, p, nodes);
          check();
          need(!sampled.has(v.connection), "reused-reference-handle");
          sampled.add(v.connection);
          return { v, ref: log(label, v) };
        }
        async function append(alias: string, parent: string | null) {
          check();
          need(nodes.length < 6 && !nodes.some((n) => n.alias === alias), "append-cap-or-alias");
          need(
            m.getSessionId() === S &&
              m.getLeafId() === (parent === null ? null : node(parent).event),
            "append-cursor",
          );
          const key = randomUUID();
          log("append-intent", { alias, parent, key });
          let event: string;
          try {
            check();
            event = await m.appendMessageAsync({
              role: "user",
              content: content(alias),
              timestamp: 1,
              idempotencyKey: key + ":user",
            });
          } catch {
            log("append-indeterminate", { alias, key });
            throw new Gap("append-not-joined-successfully");
          }
          log("append-ack", { alias, parent, key, event });
          check();
          need(
            !!event && !nodes.some((n) => n.event === event) && m.getLeafId() === event,
            "ambiguous-append-ack",
          );
          nodes.push({ alias, key, event, parent });
          const cut = observeRef("append-witness");
          need(cut.v.state.path.at(-1) === event, "append-not-on-active-tip");
          const fact = cut.v.state.facts.find((x) => x.alias === alias);
          need(fact && fact.event === event && fact.key === key, "append-witness-identity");
          cursor = alias;
          last.set(alias, {
            session: S,
            file: cut.v.state.file,
            key,
            event,
            seq: fact.seq,
            digest: fact.digest,
            active: true,
            ref: cut.ref,
            path: labels(cut.v),
          });
          return cut;
        }
        // Bootstrap only; no other action is prescribed.
        const anchorCut = await append("anchor", null);
        let view = anchorCut.v;
        log("initial", { cursor, abstract: "tip/anchor", witness: anchorCut.ref });
        function ancestor(a: N, b: N) {
          for (let p = b.parent; p !== null; p = node(p).parent) if (a.alias === p) return true;
          return false;
        }
        const tip = (): "tip" | "away" => (nodes.some((n) => n.parent === cursor) ? "away" : "tip");
        function offers(): StorageOffer[] {
          const at = node(cursor),
            array: StorageOffer[] = [];
          if (nodes.length < 6) array.push({ op: "append", alias: cursor, shape: tip() });
          for (const n of nodes) {
            if (n !== at && !ancestor(at, n)) {
              const shape = ancestor(n, at) ? "ancestor" : "other-branch";
              array.push({ op: "navigate", alias: n.alias, shape });
            }
            array.push({ op: "read", alias: n.alias, shape: "keyed" });
          }
          return array;
        }
        const budget = replay?.length ?? 24;
        need(budget > 0 && budget <= 24, "decision-cap");
        for (let step = 0; step < budget; step++) {
          check();
          const retained = replay?.[step],
            from = tip(),
            legal = offers();
          need(
            m.getSessionId() === S && m.getLeafId() === node(cursor).event,
            "decision-owner-cursor",
          );
          const operand = retained && replayOperand(retained, cursor, legal);
          if (retained && !operand) return end("incomplete", "replay-precondition");
          const choice = api.driver.selectStorageChoice(seed, step, from, legal, prefix, operand),
            move = choice.chosen;
          if (
            retained &&
            (move.op === "append"
              ? !retained.makes || nodes.some((n) => n.alias === retained.makes)
              : retained.makes !== undefined)
          )
            return end("incomplete", "replay-dependency");
          const makes = move.op === "append" ? (retained?.makes ?? "n" + nodes.length) : undefined;
          const action = {
            actor: choice.actor,
            cursor,
            from,
            chosen: move,
            ...(makes ? { makes } : {}),
          };
          const receipt = log("choice", { ...choice, ...action });
          prefix.push(action);
          check();
          let edge: string,
            refs: string[] = [];
          if (move.op === "append") {
            const location = tip(),
              cut = await append(makes!, cursor);
            view = cut.v;
            refs = [cut.ref];
            edge = "append-" + location;
          } else if (move.op === "navigate") {
            const n = node(move.alias),
              oldTip = view.state.path.at(-1);
            const relation = ancestor(n, node(cursor)) ? "ancestor" : "other-branch";
            check();
            try {
              await m.branchAsync(n.event);
            } catch {
              log("navigation-indeterminate", { receipt, alias: n.alias });
              throw new Gap("navigation-not-joined");
            }
            log("navigation-ack", { receipt, alias: n.alias, event: n.event });
            check();
            need(m.getLeafId() === n.event, "navigation-cursor");
            const cut = observeRef("navigation-witness");
            need([oldTip, n.event].includes(cut.v.state.path.at(-1)), "unexplained-navigation");
            view = cut.v;
            cursor = n.alias;
            edge = "navigate-" + relation;
            refs = [cut.ref];
          } else {
            const n = node(move.alias),
              before = observeRef("before-pair");
            need(same(before.v.state, view.state), "unowned-write-before-pair");
            function call(reader: Reader) {
              check();
              try {
                return reader({ ...p, control: { key: n.key } }, "control");
              } catch {
                return null;
              }
            }
            const rawOld = call(readers[oldPin]),
              rawNew = call(readers[newPin]);
            const after = observeRef("after-pair");
            need(same(before.v.state, after.v.state), "cut-changed-during-pair");
            view = after.v;
            const fact = view.state.facts.find((x) => x.alias === n.alias);
            need(fact && fact.key === n.key && fact.event === n.event, "missing-focus-witness");
            const expected = view.state.path.map((event) => {
              const y = view.state.facts.find((y) => y.event === event)!;
              return { event, parent: y.parent === null ? null : node(y.parent).event, seq: y.seq };
            });
            const present = view.state.path.includes(fact.event),
              prior = last.get(n.alias);
            const mark: Mark = {
              session: view.state.session,
              file: view.state.file,
              key: fact.key,
              event: fact.event,
              seq: fact.seq,
              digest: fact.digest,
              active: present,
              ref: after.ref,
              path: labels(view),
            };
            edge = transition(prior, mark);
            const cutKey = JSON.stringify([n.alias, view.state.high, mark.path]);
            if (lastCut === cutKey && prior?.active === present) edge = "read-unchanged";
            lastCut = cutKey;
            last.set(n.alias, mark);
            const storeRef = log("store-transition", {
              receipt,
              alias: n.alias,
              edge,
              prior,
              current: mark,
              before: before.ref,
              after: after.ref,
              added: !edges.has(edge),
            });
            edges.add(edge);
            function project(v: ReturnType<Reader> | null): Arm {
              if (!v?.request || requests.has(v.request))
                return { kind: "unbound", reason: "missing-or-reused-request" };
              requests.add(v.request);
              if (v.kind !== "read")
                return {
                  kind: "refusal",
                  request: v.request,
                  reason: ["history-incomplete", "leaf-or-parent-mismatch"].includes(v.reason)
                    ? v.reason
                    : "other-refusal",
                };
              if (
                !v.connection ||
                sampled.has(v.connection) ||
                v.attempt !== p.attempt ||
                v.session !== S ||
                v.sessionKey !== p.key ||
                v.mainFile !== mark.file
              )
                return { kind: "unbound", request: v.request, reason: "reader-handle" };
              sampled.add(v.connection);
              const x = v.control.inputs[0];
              if (
                v.control.key !== n.key ||
                v.control.inputKey !== n.key + ":user" ||
                v.control.inputObservation !== "single" ||
                v.control.inputs.length !== 1 ||
                !x ||
                x.event !== mark.event ||
                x.seq !== mark.seq ||
                x.textDigest !== mark.digest ||
                typeof x.onBranch !== "boolean"
              )
                return { kind: "unbound", request: v.request, reason: "reader-row" };
              const path = v.lineage.map((y) => ({ event: y.event, parent: y.parent, seq: y.seq }));
              const aliases = path.map((y) => [
                nodes.find((z) => z.event === y.event)?.alias ?? "foreign",
                y.parent === null
                  ? null
                  : (nodes.find((z) => z.event === y.parent)?.alias ?? "foreign"),
              ]);
              return {
                kind: "value",
                request: v.request,
                connection: v.connection,
                onBranch: x.onBranch,
                session: v.session,
                file: v.mainFile,
                key: v.control.key,
                event: x.event,
                seq: x.seq,
                digest: x.textDigest,
                leaf: v.leaf,
                high: v.lastSequence,
                path,
                labels: aliases,
                difference:
                  x.onBranch !== present
                    ? "membership"
                    : !same(path, expected) || v.leaf !== expected.at(-1)?.event
                      ? "lineage"
                      : v.lastSequence !== view.state.high
                        ? "high-water"
                        : null,
              };
            }
            const pair: Pair = { [oldPin]: project(rawOld), [newPin]: project(rawNew) };
            const ref: BoundRow = {
              session: mark.session,
              file: mark.file,
              key: mark.key,
              event: mark.event,
              seq: mark.seq,
              digest: mark.digest,
              leaf: expected.at(-1)!.event,
              high: view.state.high,
              path: expected,
            };
            const rr = log("paired-read", {
              receipt,
              attempt: p.attempt,
              alias: n.alias,
              mark,
              reference: ref,
              storeRef,
              before: before.ref,
              after: after.ref,
              pair,
            });
            refs = [before.ref, after.ref, storeRef, rr];
            const supported =
              view.state.dirty === 1
                ? "history-incomplete"
                : view.state.redirectedLeaf
                  ? "leaf-or-parent-mismatch"
                  : null;
            // Physical IDs are rebound at every fresh store. Only witnessed logical facts enter signatures.
            const witness = [n.alias, n.parent, mark.digest, present, mark.path];
            const describe = (arm: Arm) =>
              arm.kind === "value"
                ? [arm.kind, arm.difference, arm.onBranch, arm.labels, arm.high - view.state.high]
                : [arm.kind, arm.reason];
            const signature = JSON.stringify([
              witness,
              describe(pair[oldPin]),
              describe(pair[newPin]),
            ]);
            function note(kind: Difference["kind"]) {
              const hit = { kind, signature, prefix: [...prefix], proof: [...refs] };
              log("discrepancy", hit);
              if (!first) log("first-discrepancy", hit);
              return first ?? hit;
            }
            if (
              [pair[oldPin], pair[newPin]].some((x) => x.kind === "value" && x.difference !== null)
            ) {
              first = note("wrong-value");
              proof.push(...refs);
              return end("counterexample", signature);
            }
            if (pair[oldPin].kind === "unbound" || pair[newPin].kind === "unbound")
              return end("incomplete", "unbound-reader-observation");
            if (pair[oldPin].kind !== pair[newPin].kind) first = note("availability");
            if (
              pair[newPin].kind !== "value" ||
              (pair[oldPin].kind === "refusal" && pair[oldPin].reason !== supported)
            )
              return end("incomplete", "unexpected-reader-availability");
            if (candidateCut(edge, pair, supported, ref)) {
              need(prior?.active && !mark.active && first, "missing-discrepancy-witness");
              const sig = JSON.stringify([edge, prior.path, signature]);
              proof.push(prior.ref, ...refs);
              log("directional-candidate", {
                receipt,
                signature: sig,
                prior,
                mark,
                proof,
                first: first.signature,
              });
              return end("candidate", sig);
            }
            continue;
          }
          const added = edges.has(edge) ? [] : [edge];
          edges.add(edge);
          log("decision", { receipt, status: "observed", edge, coverageAdded: added, refs });
        }
        return end("incomplete", replay ? "prefix-exhausted" : "budget-exhausted");
      } catch (e) {
        return end("incomplete", e instanceof Gap ? e.message : "owner-or-evidence-unavailable");
      } finally {
        callbackDone = true;
      }
    });
    joined = true;
    check();
    return result;
  } catch (e) {
    const reason = e instanceof Gap ? e.message : "fixture-or-owner-unavailable";
    log("stopped", { reason, prefixLength: prefix.length });
    return end("incomplete", reason);
  } finally {
    let gone = false;
    if (root) {
      try {
        lstatSync(root);
      } catch (e) {
        gone = (e as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
    const timely = performance.now() <= cleanupEnd;
    log("fixture-cleanup", { entered, callbackDone, joined, rootAbsent: gone, timely });
    need(joined && gone && timely, "cleanup-unconfirmed");
  }
}

// Try longest contiguous deletions first, then singletons. Never replace a lost operand.
function reduction(prefix: Move[]) {
  for (let size = prefix.length - 1; size >= 1; size--)
    for (let i = 0; i + size < prefix.length; i++) {
      const candidate = prefix.filter((_, k) => k < i || k >= i + size);
      if (!candidate.length || candidate.at(-1) !== prefix.at(-1)) continue;
      const alive = new Set(["anchor"]);
      let cursor = "anchor",
        ok = true;
      for (const m of candidate) {
        if (m.actor !== "store" || m.cursor !== cursor || !alive.has(m.chosen.alias)) {
          ok = false;
          break;
        }
        if (m.makes) {
          if (alive.has(m.makes)) {
            ok = false;
            break;
          }
          alive.add(m.makes);
          cursor = m.makes;
        }
        if (m.chosen.op === "navigate") cursor = m.chosen.alias;
      }
      if (ok) return candidate;
    }
  return undefined;
}

type Verdict = "incomplete" | "counterexample" | "rediscovered";

// Called only after a confirmed full replay and a joined optional reduction.
// Legality and the discrepancy signature are supplied by the fixture.
function settleDeletion(
  status: Verdict,
  original: Result,
  full: Result,
  actions: Move[],
  reduced: Result,
) {
  const consumed = reduced.prefix.length;
  const bound =
    actions.length > 0 &&
    actions.length < full.prefix.length &&
    reduced.session !== original.session &&
    reduced.session !== full.session &&
    consumed <= actions.length &&
    sameActions(reduced.prefix, actions.slice(0, consumed));
  let outcome:
    | "ineligible"
    | "not-reproduced"
    | "reproduced"
    | "new-contradiction"
    | "unconfirmed" = "unconfirmed";
  if (bound && reduced.status === "incomplete") {
    if (
      consumed < actions.length &&
      ["replay-precondition", "replay-dependency"].includes(reduced.signature)
    )
      outcome = "ineligible";
    else if (consumed === actions.length && reduced.signature === "prefix-exhausted")
      outcome = "not-reproduced";
  } else if (
    bound &&
    reduced.first &&
    reduced.proof.length >= 3 &&
    reduced.first.proof.length >= 3 &&
    [...reduced.proof, ...reduced.first.proof].every(
      (ref) =>
        ![
          ...original.proof,
          ...(original.first?.proof ?? []),
          ...full.proof,
          ...(full.first?.proof ?? []),
        ].includes(ref),
    )
  ) {
    if (reproduced(original, reduced, actions)) outcome = "reproduced";
    else outcome = reduced.status === "counterexample" ? "new-contradiction" : "not-reproduced";
  }
  return {
    outcome,
    best: outcome === "reproduced" ? reduced.prefix : full.prefix,
    status:
      outcome === "unconfirmed"
        ? ("incomplete" as const)
        : outcome === "new-contradiction"
          ? ("counterexample" as const)
          : status,
  };
}

it("explores witnessed branch membership and replays retained choices on fresh stores", async () => {
  const start = performance.now(),
    workEnd = start + 90_000,
    cleanupEnd = workEnd + 15_000;
  const check = () => need(performance.now() < workEnd, "work-deadline");
  const tmp = realpathSync(process.env.RUNNER_TEMP ?? "/no-admitted-runner-temp");
  const out = join(tmp, "chaos-storage-exploration");
  need(
    process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      process.env.GITHUB_REPOSITORY === "openclaw/openclaw" &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
      !!process.env.GITHUB_SHA?.match(/^[0-9a-f]{40}$/) &&
      /^\d+$/.test(process.env.GITHUB_RUN_ID ?? ""),
    "missing-hosted-job-binding",
  );
  mkdirSync(out, { mode: 0o700 });
  const name = join(out, "decisions.jsonl"),
    fd = openSync(name, "wx", 0o600);
  let bytes = 0,
    seq = 0,
    chain = "root",
    status: Verdict = "incomplete";
  let fullWitness: { receipt: string; prefix: Move[] } | undefined,
    deletionPending = false;
  const put: Put = (kind, value) => {
    const data = Buffer.from(JSON.stringify({ seq: ++seq, prev: chain, kind, value }) + "\n");
    need(
      seq <= 900 && data.length <= 48 * 1024 && bytes + data.length <= 2 * 1024 * 1024,
      "trace-cap",
    );
    need(writeSync(fd, data) === data.length, "trace-write");
    fsyncSync(fd);
    bytes += data.length;
    chain = sha(data);
    return chain;
  };
  try {
    put("profile", {
      seed,
      source: pins[1][0],
      readers: pins.map(([revision, , digest]) => ({ revision, digest })),
      harness: process.env.GITHUB_SHA,
      run: process.env.GITHUB_RUN_ID,
      profile: "keyed-hot-store-v2",
      decisions: 24,
      nodes: 6,
      replays: 2,
      workMs: 90000,
      cleanupMs: 15000,
      workers: 1,
      fileParallelism: false,
      receiptClock: "performance.now",
      start,
      workEnd,
      cleanupEnd,
    });
    const include = process.env.OPENCLAW_VITEST_INCLUDE_FILE;
    need(
      include && same(JSON.parse(readFileSync(include, "utf8")), [file]),
      "missing-exact-selection",
    );
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const sources = pins.map(([, base, digest]) => {
      const path = join(dir, base);
      need(
        realpathSync(path) === path &&
          lstatSync(path).isFile() &&
          sha(readFileSync(path)) === digest,
        "reader-source-drift",
      );
      return path;
    });
    const old = await import(/* @vite-ignore */ sources[0]!);
    const current = await import("./storage-fresh-reader.ts");
    need(typeof old.captureStorage === "function", "historical-reader-not-attached");
    const readers: Record<Revision, Reader> = {
      [oldPin]: old.captureStorage,
      [newPin]: current.captureStorage,
    };
    const api = await owners();
    const run = (pass: number, items?: Move[]) =>
      runFixture(api, readers, pass, put, check, cleanupEnd, items);
    const original = await run(0);
    put("discovery", original);
    status = original.status === "counterexample" ? "counterexample" : "incomplete";
    // Replay durable decisions, not a reader's answer or another selection.
    const saved: Move[] = [];
    let previous = "root";
    for (const line of readFileSync(name, "utf8").trimEnd().split("\n")) {
      const row = JSON.parse(line);
      need(row.prev === previous, "discovery-receipt-loss");
      previous = sha(line + "\n");
      if (row.kind === "choice" && row.value.pass === 0) {
        const { actor, from, cursor, chosen, makes } = row.value.value;
        saved.push({ actor, cursor, from, chosen, ...(makes ? { makes } : {}) });
      }
    }
    need(
      previous === chain &&
        sameActions(saved, original.prefix) &&
        saved.every((x, i) => same(x, original.prefix[i])),
      "discovery-prefix-mismatch",
    );
    let best: Move[] | undefined,
      fullConfirmed = false;
    function verify(x: Result, actions: Move[]) {
      return reproduced(original, x, actions);
    }
    if (
      original.status !== "incomplete" &&
      original.first &&
      original.proof.length &&
      performance.now() < workEnd
    ) {
      const full = await run(1, saved);
      fullConfirmed =
        verify(full, saved) &&
        full.first !== null &&
        sameActions(original.first.prefix, full.first.prefix);
      const fullReceipt = put("prefix-replay", { ...full, sameFirstAndFinal: fullConfirmed });
      if (fullConfirmed) {
        fullWitness = { receipt: fullReceipt, prefix: full.prefix };
        best = full.prefix;
      }
      if (original.status === "counterexample" || full.status === "counterexample")
        status = "counterexample";
      else if (original.status === "candidate" && fullConfirmed) status = "rediscovered";
      const shorter = best && reduction(best);
      if (shorter && performance.now() < workEnd) {
        deletionPending = true;
        const reduced = await run(2, shorter);
        const next = settleDeletion(status, original, full, shorter, reduced);
        put("deletion-replay", {
          ...reduced,
          actions: shorter,
          outcome: next.outcome,
          fullReceipt,
        });
        deletionPending = false;
        best = next.best;
        status = next.status;
      }
    }
    put("best-supported", {
      status,
      original: original.prefix,
      first: original.first,
      fullConfirmed,
      independentlyReproduced: best ?? null,
      label: best ? "best-found" : "unminimized",
      remainingFrontier: ["reactivated"],
    });
    check();
    put("terminal", { status, closedFixtures: true });
  } catch (e) {
    // A teardown or evidence failure does not erase the earlier decision records.
    status = "incomplete";
    put("terminal", {
      status,
      reason: e instanceof Gap ? e.message : "setup-or-retention-unavailable",
      fullConfirmed: !!fullWitness,
      fullWitness,
      deletion: deletionPending ? "unconfirmed" : undefined,
    });
  } finally {
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  // Verify the exact artifact, not just a successful write return.
  const lines = readFileSync(name, "utf8").split("\n");
  need(lines.pop() === "" && lines.length === seq, "trace-truncated");
  let prev = "root";
  for (const [i, line] of lines.entries()) {
    const row = JSON.parse(line);
    need(row.seq === i + 1 && row.prev === prev, "trace-chain");
    prev = sha(line + "\n");
  }
  const sealed = prev === chain && performance.now() <= cleanupEnd;
  assert.ok(
    sealed && status === "rediscovered",
    "store exploration: " + status + "; see decisions.jsonl",
  );
}, 105_000);

it("does not qualify reversed arms, a missing value, a wrong value or agreement", () => {
  // Decision-boundary control only; not a stored row or an independent reproduction.
  const ref: BoundRow = {
    session: "S",
    file: "file",
    key: "K",
    event: "E",
    seq: 2,
    digest: sha("control"),
    high: 4,
    leaf: "tip",
    path: [
      { event: "anchor", parent: null, seq: 1 },
      { event: "tip", parent: "anchor", seq: 4 },
    ],
  };
  const value: Arm = {
    ...ref,
    kind: "value",
    request: "check",
    connection: "check",
    onBranch: false,
    labels: [
      ["anchor", null],
      ["n2", "anchor"],
    ],
    difference: null,
  };
  const refusal: Arm = { kind: "refusal", request: "check", reason: "history-incomplete" };
  const check = (a: Arm, b: Arm, edge = "active-to-off") =>
    candidateCut(edge, { [oldPin]: a, [newPin]: b }, "history-incomplete", ref);
  assert.equal(check(refusal, value), true);
  assert.equal(check(value, refusal), false);
  assert.equal(check(value, value), false);
  assert.equal(check(refusal, { kind: "unbound", reason: "missing" }), false);
  assert.equal(check(refusal, { ...value, difference: "lineage" }), false);
  assert.equal(check(refusal, { ...value, event: "different" }), false);
  assert.equal(check(refusal, { ...value, high: 2 }), false);
  assert.equal(check(refusal, { ...value, path: [] }), false);
  assert.equal(check(refusal, value, "read-inactive"), false);
});

it("deletes a redundant read without demanding its old ranking or replacing its operand", async () => {
  const { selectStorageChoice } = await import("./storage-driver.ts");
  const append: StorageOffer = { op: "append", alias: "anchor", shape: "tip" };
  const read: StorageOffer = { op: "read", alias: "n1", shape: "keyed" };
  const created: Move = {
    actor: "store",
    cursor: "anchor",
    from: "tip",
    chosen: append,
    makes: "n1",
  };
  const redundant: Move = { actor: "store", cursor: "n1", from: "tip", chosen: read };
  const last: Move = { ...redundant };
  const original = [created, redundant, last],
    shorter = reduction(original);
  assert.ok(shorter && sameActions(shorter, [created, last]));
  const legal: StorageOffer[] = [read, { op: "append", alias: "n1", shape: "tip" }];
  const operand = replayOperand(last, "n1", legal);
  assert.ok(operand);
  const before = selectStorageChoice(seed, 2, "tip", legal, original.slice(0, 2), operand);
  const after = selectStorageChoice(seed, 1, "tip", legal, shorter.slice(0, 1), operand);
  assert.deepEqual(after.chosen, before.chosen);
  assert.notDeepEqual(after.ranks, before.ranks);
  assert.equal(replayOperand(last, "anchor", legal), undefined);
  assert.equal(
    replayOperand(
      last,
      "n1",
      legal.filter((x) => x.op !== "read"),
    ),
    undefined,
  );
  // Legal deletion is only a proposal. Missing fresh physical proof cannot promote it.
  const absent: Result = {
    status: "incomplete",
    signature: "no-witness",
    prefix: shorter,
    proof: [],
    session: "control",
    first: null,
  };
  assert.equal(reproduced(absent, absent, shorter), false);

  // Decision control only: these references are not store evidence.
  const witness = (session: string, prefix: Move[], signature = "A"): Result => {
    const proof = ["before", "after", "pair"].map((label) => session + ":" + label);
    return {
      status: "candidate",
      session,
      prefix,
      signature,
      proof,
      first: { kind: "availability", signature, prefix, proof },
    };
  };
  const discovery = witness("discovery", original),
    full = witness("full", original);
  assert.ok(reproduced(discovery, full, original));
  const settle = (result: Result) =>
    settleDeletion("rediscovered", discovery, full, shorter, result);
  const miss = { ...absent, session: "deletion", signature: "prefix-exhausted" };
  assert.deepEqual(settle(miss), {
    outcome: "not-reproduced",
    best: full.prefix,
    status: "rediscovered",
  });
  assert.deepEqual(settle({ ...miss, signature: "replay-precondition", prefix: [created] }), {
    outcome: "ineligible",
    best: full.prefix,
    status: "rediscovered",
  });
  assert.deepEqual(settle(witness("deletion", shorter, "B")), {
    outcome: "not-reproduced",
    best: full.prefix,
    status: "rediscovered",
  });
  assert.deepEqual(settle(witness("deletion", shorter)), {
    outcome: "reproduced",
    best: shorter,
    status: "rediscovered",
  });
  assert.deepEqual(settle({ ...witness("deletion", shorter, "B"), status: "counterexample" }), {
    outcome: "new-contradiction",
    best: full.prefix,
    status: "counterexample",
  });
  assert.deepEqual(settle({ ...miss, signature: "trace-write" }), {
    outcome: "unconfirmed",
    best: full.prefix,
    status: "incomplete",
  });
});
