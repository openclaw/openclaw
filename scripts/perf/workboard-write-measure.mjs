import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { dispatchAndStartWorkboardCards } from "../../extensions/workboard/src/dispatcher.ts";
import { createWorkboardSqliteStores } from "../../extensions/workboard/src/sqlite-store.ts";
import { WorkboardStore } from "../../extensions/workboard/src/store.ts";
import { resolveDatabaseEngineSelection } from "../../src/infra/database-engine/config.ts";
import { installDatabaseEngineSelection } from "../../src/infra/database-engine/context.ts";

const url = new URL(process.env.OPENCLAW_BENCH_POSTGRES_URL);
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
assert(
  /^\/workboard_bench_[a-z0-9_]+$/.test(url.pathname),
  "Use a fresh disposable benchmark database",
);
const large = process.argv[2] === "large";
assert(large || process.argv[2] === "small");
const [cards, events, comments] = large ? [1291, 16538, 7601] : [30, 390, 180];
const root = await mkdtemp(path.join(tmpdir(), "workboard-write-"));
process.env.OPENCLAW_STATE_DIR = root;
const db = new Client({ connectionString: url.href });
await db.connect();
const selection = await resolveDatabaseEngineSelection({
  database: { engine: "postgres", postgres: { connection: url.href, schemaPrefix: "bench" } },
});
installDatabaseEngineSelection(selection);
assert.equal(
  (await db.query("select 1 from pg_tables where tablename = 'workboard_cards'")).rowCount,
  0,
);
const stores = createWorkboardSqliteStores({
  dbPath: path.join(root, "plugins/workboard/workboard.sqlite"),
  workerModuleUrl: new URL(
    "../../extensions/workboard/src/sqlite-store.worker.ts",
    import.meta.url,
  ),
});
const store = new WorkboardStore(stores.cards, stores);
async function counters() {
  const { rows } = await db.query(`
    SELECT queryid, query, calls::integer, rows::integer AS rows
    FROM public.pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname=current_database())
      AND query ~* '^\\s*(select|with)' AND query ~* 'from\\s+"?workboard_' AND query NOT LIKE '%pg_stat_statements%'`);
  return new Map(rows.map((row) => [row.queryid, row]));
}
async function measure(name, operation) {
  const before = await counters();
  const start = performance.now();
  const value = await operation();
  const ms = performance.now() - start;
  const reads = [];
  for (const [key, row] of await counters()) {
    const calls = row.calls - (before.get(key)?.calls ?? 0);
    if (calls) {
      reads.push({ sql: row.query, calls, rows: row.rows - (before.get(key)?.rows ?? 0) });
    }
  }
  assert(reads.length > 0);
  console.log(JSON.stringify({ sample, name, ms, reads }));
  return value;
}
let sample = 0;
try {
  await store.ready();
  const { rows: schemas } = await db.query(
    "select schemaname from pg_tables where tablename = 'workboard_cards'",
  );
  assert.equal(schemas.length, 1);
  const schema = schemas[0].schemaname;
  assert(/^bench_workboard_[a-f0-9]+$/.test(schema));
  await db.query(`SET search_path TO "${schema}", public`);
  await db.query(`
    INSERT INTO workboard_boards(id, created_at, updated_at)
      SELECT 'board-'||n, 1, 1 FROM generate_series(0,13) n;
    INSERT INTO workboard_cards(id,board_id,automation_json,title,notes,status,priority,position,created_at,updated_at)
      SELECT 'c-'||n,b,json_build_object('boardId',b)::text,'Card '||n,repeat('note ',32),'todo','normal',n,1,1
      FROM generate_series(1,${cards}) n CROSS JOIN LATERAL
        (SELECT 'board-'||(CASE WHEN n<=3 THEN 0 ELSE 1+(n-4)%13 END) b) board;
    INSERT INTO workboard_card_events(id,card_id,ordinal,kind,at)
      SELECT 'e-'||n,'c-'||(1+(n-1)%${cards}),(n-1)/${cards},'created',1 FROM generate_series(1,${events}) n;
    INSERT INTO workboard_card_comments(id,card_id,ordinal,body,created_at)
      SELECT 'm-'||n,'c-'||(1+(n-1)%${cards}),(n-1)/${cards},repeat('comment ',16),1 FROM generate_series(1,${comments}) n;
    INSERT INTO workboard_card_links(id,card_id,ordinal,type,target_card_id,created_at)
      SELECT 'l-'||n,'c-'||n,0,'relates_to','c-1',1 FROM generate_series(5,${cards}) n;
    ANALYZE workboard_cards; ANALYZE workboard_card_links; ANALYZE workboard_card_events; ANALYZE workboard_card_comments;
  `);
  console.log(
    JSON.stringify({
      cards,
      events,
      comments,
      boards: 14,
      schema,
      load: loadavg(),
      server: (await db.query("SHOW server_version")).rows[0],
    }),
  );
  const dependencies = process.argv[3] === "dependencies";
  if (dependencies) {
    await db.query(`
      UPDATE workboard_cards SET agent_id='busy', status=CASE id WHEN 'c-3' THEN 'ready' ELSE 'running' END WHERE id IN ('c-3', 'c-4');
      INSERT INTO workboard_card_links(id,card_id,ordinal,type,target_card_id,created_at) VALUES
        ('parent-1','c-1',0,'parent','c-5',1), ('parent-5','c-5',1,'parent','c-6',1);
    `);
  }
  for (sample = 0; sample <= 5; sample++) {
    if (dependencies) {
      const linked = await measure("link", () => store.linkCards("c-1", "c-2"));
      assert.equal(linked.status, "todo");
      assert(
        linked.metadata.links.some((link) => link.type === "parent" && link.targetCardId === "c-1"),
      );
      const dispatch = await measure("dispatch", () =>
        dispatchAndStartWorkboardCards({
          store,
          options: { boardId: "board-0" },
          subagent: { run: async () => assert.fail("Owner is already running on another board") },
        }),
      );
      assert.deepEqual(dispatch.started, []);
      assert.deepEqual(dispatch.startFailures, []);
      await db.query(`
        DELETE FROM workboard_card_links WHERE (card_id='c-1' AND type='child') OR card_id='c-2';
        DELETE FROM workboard_card_events WHERE card_id IN ('c-1','c-2') AND kind <> 'created';
      `);
      continue;
    }
    const input = { title: "Measured", boardId: "board-0", idempotencyKey: "measured" };
    const card = await measure("create", () => store.create(input));
    assert.equal(card.position, 1003);
    const reused = await measure("retry", () => store.create(input));
    assert.equal(reused.id, card.id);
    await db.query(
      "INSERT INTO workboard_card_links(id,card_id,ordinal,type,target_card_id,created_at) VALUES ('incoming','c-4',0,'relates_to',$1,1)",
      [card.id],
    );
    const deleted = await measure("delete", () => store.delete(card.id));
    assert.deepEqual(
      deleted.referenceUpdates?.map((receipt) => receipt.id),
      ["c-4"],
    );
    await db.query("DELETE FROM workboard_card_events WHERE card_id='c-4' AND kind <> 'created'");
  }
} finally {
  await store.close();
  await db.end();
  await rm(root, { recursive: true, force: true });
}
