import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { runTranscriptSelectionScratchTransaction } from "../config/sessions/session-accessor.sqlite-archive-selection.js";
import { readInheritedThrough } from "../config/sessions/transcript-header.js";
import {
  isCanonicalSessionTranscriptEntry,
  isSessionTranscriptLeafControl,
  scanSessionTranscriptNavigation,
} from "../config/sessions/transcript-tree.js";
import { CompactionChargeTimes } from "./session-cost-usage-charge-time.js";
import {
  billedDisplacedLeafId,
  claimUsageBillingPaths,
  projectUsageScanFields,
} from "./session-cost-usage-inherited.js";
import { parseUsageCostTranscriptRecord } from "./session-cost-usage-pricing.js";
import type { ParsedTranscriptEntry, UsageRollupTiming } from "./session-cost-usage.types.js";

type RecordFields = Record<string, unknown> & { seq: number };
type UsageRow = { seq: number; usage: string; ts: number | null; prior_user?: number | null };
type StagedRecord = [number, string, string | null, number | null, number, number, string | null];

function key(id: string | null): string | null {
  return id === null ? null : JSON.stringify(id);
}

export function createSqliteUsageSelection(database: DatabaseSync, checkProgress?: () => void) {
  // sqlite-allow-raw: disposable schema and prepared primitives for the bulk navigation scan.
  database.exec(`
    CREATE TABLE records (seq INTEGER PRIMARY KEY, fields TEXT NOT NULL, usage TEXT,
      ts INTEGER, is_user INTEGER NOT NULL, canonical INTEGER NOT NULL, supersedes TEXT);
    CREATE TABLE nodes (id TEXT PRIMARY KEY NOT NULL, parent TEXT, seq INTEGER NOT NULL, control INTEGER NOT NULL);
    CREATE TABLE displaced (seq INTEGER PRIMARY KEY, seed TEXT NOT NULL);
    CREATE TABLE membership (kind INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind, id));
    CREATE TABLE reachable (seq INTEGER PRIMARY KEY, depth INTEGER NOT NULL, prior_user INTEGER,
      last_user INTEGER, first_seed INTEGER, inherited INTEGER NOT NULL DEFAULT 0);
  `);
  const prepare = (sql: string) => database.prepare(sql); // sqlite-allow-raw: private bulk replay.
  const insert = prepare("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?)");
  const charges = new CompactionChargeTimes<number>();
  let staged: StagedRecord[] = [];
  let stagedBytes = 0;
  const flush = () => {
    if (staged.length === 0) {
      return;
    }
    runTranscriptSelectionScratchTransaction(database, () => {
      for (const row of staged) {
        insert.run(...row);
      }
    });
    staged = [];
    stagedBytes = 0;
  };
  const append = (seq: number, event: unknown, projectedUsage?: ParsedTranscriptEntry | null) => {
    const fields: RecordFields = { seq };
    const usage =
      projectedUsage === undefined && isRecord(event)
        ? parseUsageCostTranscriptRecord(event)
        : projectedUsage;
    let canonical = false;
    if (isRecord(event)) {
      projectUsageScanFields(event, fields);
      if (fields.compactionCharge === true) {
        charges.add(seq, fields, usage?.timestamp?.getTime());
      }
      canonical = isCanonicalSessionTranscriptEntry(fields);
      for (const name of ["id", "parentId", "targetId", "appendParentId", "appendMode"] as const) {
        if (
          Object.hasOwn(fields, name) &&
          fields[name] !== null &&
          typeof fields[name] !== "string"
        ) {
          fields[name] = false;
        }
      }
      if (!canonical && fields.type !== "session" && fields.type !== "leaf") {
        delete fields.type;
      }
    }
    const timestamp = usage?.timestamp?.getTime() ?? null;
    if (usage) {
      delete usage.timestamp;
    }
    const facts = JSON.stringify(fields);
    const values = usage ? JSON.stringify(usage) : null;
    staged.push([
      seq,
      facts,
      values,
      timestamp,
      Number(usage?.role === "user"),
      Number(canonical),
      key(readNonBlankString(fields.supersedesEntryId) ?? null),
    ]);
    stagedBytes += facts.length + (values?.length ?? 0);
    if (staged.length === 1024 || stagedBytes >= 1024 * 1024) {
      flush();
    }
  };

  function* readFields(): Generator<RecordFields> {
    for (const row of prepare("SELECT fields FROM records ORDER BY seq").iterate()) {
      // SAFETY: append writes non-null JSON text containing a RecordFields projection.
      yield JSON.parse(row.fields as string) as RecordFields;
    }
  }

  function* usageEntries(sql: string, timing?: UsageRollupTiming) {
    let emitted = 0;
    // SAFETY: each internal query selects seq, non-null usage, ts, and optionally prior_user.
    for (const row of prepare(sql).iterate() as Iterable<UsageRow>) {
      if (emitted++ % 1024 === 0) {
        checkProgress?.();
      }
      // SAFETY: append serialized a ParsedTranscriptEntry with its date stored separately.
      const entry = JSON.parse(row.usage) as ParsedTranscriptEntry;
      const ts = charges.chargedAt(row.seq) ?? row.ts;
      if (ts !== null) {
        entry.timestamp = new Date(ts);
      }
      if (row.prior_user != null) {
        timing?.userTimestamps.set(entry, row.prior_user);
      }
      yield entry;
    }
  }

  return {
    append,
    continuation(previousLeafId?: string) {
      flush();
      let visibleLeafId = previousLeafId;
      for (const record of readFields()) {
        if (isSessionTranscriptLeafControl(record) || record.appendMode === "side") {
          return undefined;
        }
        if (!isCanonicalSessionTranscriptEntry(record)) {
          continue;
        }
        const id = record.id;
        const parent = record.parentId === null ? undefined : record.parentId;
        if (
          typeof id !== "string" ||
          !id ||
          (Object.hasOwn(record, "parentId") && parent !== visibleLeafId)
        ) {
          return undefined;
        }
        visibleLeafId = id;
      }
      return {
        visibleLeafId,
        entries: usageEntries(
          "SELECT seq, usage, ts FROM records WHERE canonical = 1 AND usage IS NOT NULL ORDER BY seq",
        ),
      };
    },
    select(mode: "rollup" | "timeline" | "visibility") {
      flush();
      const lookup = prepare("SELECT parent FROM nodes WHERE id = ? AND control = 1");
      const exists = prepare("SELECT 1 FROM nodes WHERE id = ?");
      const add = prepare(`
        INSERT INTO nodes (id, parent, seq, control) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET parent = excluded.parent, seq = excluded.seq,
          control = excluded.control
      `);
      const displaced = prepare("INSERT INTO displaced VALUES (?, ?)");
      const contains = prepare("SELECT 1 FROM membership WHERE kind = ? AND id = ?");
      const mark = prepare(
        "INSERT INTO membership (kind, id) VALUES (?, ?) ON CONFLICT (kind, id) DO NOTHING",
      );
      const clear = prepare("DELETE FROM membership WHERE kind = ?");
      const set = (kind: number) => ({
        has: (id: string) => contains.get(kind, key(id)) !== undefined,
        add: (id: string) => {
          mark.run(kind, key(id));
        },
        clear: () => {
          clear.run(kind);
        },
      });
      let through: string[] | undefined;
      const nav = runTranscriptSelectionScratchTransaction(database, () => {
        function* records() {
          let scanned = 0;
          for (const record of readFields()) {
            if (scanned++ % 1024 === 0) {
              checkProgress?.();
            }
            if (!through && record.type === "session") {
              through = readInheritedThrough(record);
            }
            yield record;
          }
        }
        return scanSessionTranscriptNavigation(records(), {
          byId: {
            controlParent(id) {
              const row = lookup.get(key(id));
              if (!row || row.parent === null) {
                return row ? null : undefined;
              }
              // SAFETY: add stores parent as key(string), or NULL for the root.
              return JSON.parse(row.parent as string) as string;
            },
            has: (id) => exists.get(key(id)) !== undefined,
            set: (id, node) => {
              add.run(
                key(id),
                key(node.parentId),
                node.entry.seq,
                Number(isSessionTranscriptLeafControl(node.entry)),
              );
            },
          },
          addNode(node) {
            const seed = billedDisplacedLeafId(node);
            if (seed != null) {
              displaced.run(node.entry.seq, key(seed));
            }
          },
          resetDescendantIds: set(0),
          invalidLeafControlIds: set(1),
        });
      });
      checkProgress?.();
      // sqlite-allow-raw: indexed native reachability over the private scratch.
      database.exec(`
        CREATE INDEX children ON nodes(parent);
        WITH RECURSIVE tree(id, seq, depth, prior_user, last_user) AS (
          SELECT n.id, n.seq, 0, NULL, CASE WHEN r.is_user = 1 AND n.control = 0 THEN r.ts END
          FROM nodes n JOIN records r USING (seq)
          WHERE NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent)
          UNION ALL
          SELECT n.id, n.seq, t.depth + 1, t.last_user,
            CASE WHEN r.is_user = 1 AND n.control = 0 THEN r.ts ELSE t.last_user END
          FROM tree t JOIN nodes n ON n.parent = t.id JOIN records r ON r.seq = n.seq
        )
        INSERT INTO reachable (seq, depth, prior_user, last_user)
        SELECT seq, depth, prior_user, last_user FROM tree;
      `);
      checkProgress?.();
      const claim = (column: "first_seed" | "inherited", missing: string) =>
        prepare(`
        WITH RECURSIVE path(seq, parent) AS (
          SELECT n.seq, n.parent FROM nodes n JOIN reachable f USING (seq) WHERE n.id = ? AND ${missing}
          UNION ALL
          SELECT n.seq, n.parent FROM path p JOIN nodes n ON n.id = p.parent
          JOIN reachable f ${mode === "rollup" ? "USING (seq)" : "ON f.seq = n.seq"} WHERE ${missing}
        )
        UPDATE reachable SET ${column} = ? WHERE seq IN (SELECT seq FROM path)
      `);
      const bill = claim("first_seed", "f.first_seed IS NULL");
      const inherit = claim("inherited", "f.inherited = 0");
      const leaf = key(nav.leafId);
      // sqlite-allow-raw: bulk selection uses the same billing phases as memory sessions.
      database.exec("CREATE UNIQUE INDEX final_node_sequence ON nodes(seq)");
      if (mode === "visibility") {
        runTranscriptSelectionScratchTransaction(database, () => bill.run(leaf, 0));
        const hasPath =
          prepare(
            "SELECT 1 FROM reachable f JOIN nodes n USING (seq) WHERE f.first_seed = 0 AND n.control = 0 LIMIT 1",
          ).get() !== undefined;
        return {
          visibleLeafId: nav.leafId ?? undefined,
          entries: usageEntries("SELECT seq, usage, ts FROM records WHERE 0"),
          timing: undefined,
          visibility: hasPath
            ? ("active" as const)
            : nav.hasLeafControl
              ? ("empty" as const)
              : ("flat" as const),
        };
      }
      const mask = prepare(`
        INSERT INTO membership (kind, id)
        SELECT 2, r.supersedes FROM reachable f JOIN nodes n USING (seq) JOIN records r USING (seq)
        WHERE f.first_seed IS NOT NULL AND n.control = 0 AND r.supersedes IS NOT NULL
        ON CONFLICT (kind, id) DO NOTHING
      `);
      const eligible = `f.first_seed IS NOT NULL AND n.control = 0
        AND NOT EXISTS (SELECT 1 FROM membership m WHERE m.kind = 2 AND m.id = n.id)`;
      const first = prepare(`
        SELECT 1 FROM reachable f JOIN nodes n USING (seq) WHERE ${eligible} LIMIT 1
      `);
      function* displacedLeaves(): Generator<string> {
        for (const row of prepare("SELECT seed FROM displaced ORDER BY seq").iterate()) {
          // SAFETY: displaced rows contain only non-null key(string) values.
          yield JSON.parse(row.seed as string) as string;
        }
      }
      const { flat } = runTranscriptSelectionScratchTransaction(database, () =>
        claimUsageBillingPaths({
          ...nav,
          displaced: displacedLeaves(),
          inherited: through ?? [],
          claim(id, order) {
            checkProgress?.();
            bill.run(key(id), order);
          },
          maskSuperseded() {
            checkProgress?.();
            mask.run();
            return first.get() !== undefined;
          },
          markInherited(id) {
            checkProgress?.();
            inherit.run(key(id), 1);
          },
          markInheritedCopies() {
            const copies = prepare(`
              SELECT r.seq, n.id, r.supersedes FROM records r JOIN nodes n USING (seq)
              WHERE r.supersedes IS NOT NULL ORDER BY r.seq
            `);
            const inheritedOrCopied = prepare(`
              SELECT 1 FROM nodes n JOIN reachable f USING (seq) WHERE n.id = ? AND f.inherited = 1
              UNION ALL SELECT 1 FROM membership WHERE kind = 3 AND id = ? LIMIT 1
            `);
            const copied = prepare(
              "INSERT INTO membership (kind, id) VALUES (3, ?) ON CONFLICT (kind, id) DO NOTHING",
            );
            const inheritCopy = prepare("UPDATE reachable SET inherited = 1 WHERE seq = ?");
            let walked = 0;
            type Copy = { seq: number; id: string; supersedes: string };
            // SAFETY: the walk selects INTEGER seq and non-null key(string) id and supersedes.
            for (const row of copies.iterate() as Iterable<Copy>) {
              if (walked++ % 1024 === 0) {
                checkProgress?.();
              }
              if (inheritedOrCopied.get(row.supersedes, row.supersedes) !== undefined) {
                copied.run(row.id);
                inheritCopy.run(row.seq);
              }
            }
          },
        }),
      );
      let timing: UsageRollupTiming | undefined;
      if (nav.hasLeafControl) {
        const row = prepare(
          "SELECT last_user FROM nodes JOIN reachable USING (seq) WHERE id = ?",
        ).get(leaf);
        // SAFETY: last_user is an INTEGER timestamp or NULL, and the leaf may be absent.
        const lastUser = row?.last_user as number | null | undefined;
        timing = { userTimestamps: new WeakMap(), activeUserTimestamp: lastUser ?? undefined };
      }
      return {
        timing,
        visibility: undefined,
        visibleLeafId: nav.leafId ?? undefined,
        entries: usageEntries(
          flat
            ? `
          SELECT r.seq, r.usage, r.ts FROM records r LEFT JOIN reachable f USING (seq)
          WHERE r.usage IS NOT NULL AND coalesce(f.inherited, 0) = 0 ORDER BY r.seq
        `
            : `
          SELECT r.seq, r.usage, r.ts, f.prior_user FROM reachable f JOIN nodes n USING (seq)
          JOIN records r USING (seq)
          WHERE ${eligible} AND f.inherited = 0 AND r.usage IS NOT NULL
          ORDER BY f.first_seed, f.depth
        `,
          timing,
        ),
      };
    },
  };
}
