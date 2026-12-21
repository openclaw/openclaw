const TABLES = {
  config_machine_state: {
    columns: ["state_key", "value_json", "updated_at_ms"],
    pk: ["state_key"],
    text: ["state_key", "value_json"],
  },
  acp_replay_events: {
    columns: ["session_id", "seq", "at", "session_key", "run_id", "update_json", "estimated_bytes"],
    pk: ["session_id", "seq"],
    text: ["session_id", "session_key", "run_id", "update_json"],
  },
  agent_databases: {
    columns: ["agent_id", "path", "schema_version", "last_seen_at", "size_bytes"],
    pk: ["agent_id", "path"],
    text: ["agent_id", "path"],
  },
};
const SIDES = ["source", "recovery"];
const OPS = [
  "pagedFirst",
  "pagedNext",
  "shortSelect",
  "unpagedSelect",
  "declare",
  "fetch",
  "close",
];
const quote = (x) => '"' + x + '"',
  list = (xs) => xs.map(quote).join(",");
const compact = (s) => s.replace(/[ \r\n\t]+/g, " ").trim();
const cursor = /"port_read_[0-9a-f]{32}"/.source;
const declare = new RegExp("^DECLARE (" + cursor + ") NO SCROLL CURSOR FOR (.+)$");
const fetch = new RegExp("^FETCH FORWARD (1000|\\$[1-9][0-9]*) FROM (" + cursor + ")$");
const close = new RegExp("^CLOSE (" + cursor + ")$");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const bounded = (s, literal) => "(?:" + literal + "|\\$[1-9][0-9]*)";
function grammar(ns, table) {
  const { columns, pk, text } = TABLES[table],
    keys = list(pk),
    names = list(columns);
  const full = quote(ns) + "." + quote(table),
    from = "SELECT " + names + " FROM " + full,
    order = " ORDER BY " + keys;
  const ordered = from + order;
  function page(next) {
    const where = next
      ? " WHERE (" + keys + ") > (" + pk.map((_, i) => "$" + (i + 1)).join(",") + ")"
      : "";
    const bytes = columns
      .map((c) => (text.includes(c) ? "coalesce(octet_length(" + quote(c) + "),@0@)" : "@8@"))
      .join("+");
    const template =
      "WITH page AS (" +
      from +
      where +
      order +
      " LIMIT @1000@), sized AS ( SELECT page.*, sum(" +
      bytes +
      ") OVER (ORDER BY " +
      keys +
      " ROWS UNBOUNDED PRECEDING) AS __port_size, row_number() OVER (ORDER BY " +
      keys +
      ") AS __port_row FROM page) SELECT " +
      names +
      " FROM sized WHERE __port_size <= @4194304@ OR __port_row = @1@" +
      order;
    // WHERE placeholders are exact key bindings; only worker literal positions may be normalized.
    return new RegExp("^" + esc(template).replace(/@(\d+)@/g, bounded) + "$");
  }
  return {
    full,
    names,
    ordered,
    pageFirst: page(false),
    pageNext: page(true),
    short: new RegExp("^" + esc(ordered) + " LIMIT (1000|\\$[1-9][0-9]*)$"),
  };
}
function natural(v, min, label) {
  if (!(typeof v === "number" || (typeof v === "string" && /^(?:0|[1-9][0-9]*)$/.test(v)))) {
    throw new Error("missing or malformed " + label);
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error("invalid " + label);
  }
  return n;
}
const id64 = (s) =>
  typeof s === "string" &&
  /^-?(?:0|[1-9][0-9]{0,18})$/.test(s) &&
  BigInt(s) >= -(1n << 63n) &&
  BigInt(s) < 1n << 63n;
function agree(ok, message) {
  if (!ok) {
    throw new Error(message);
  }
}
function inventory(ns, dbrows) {
  for (const s of SIDES) {
    agree(typeof ns[s] === "string" && /^[a-z_][a-z_0-9]{0,62}$/.test(ns[s]), "bad namespace");
  }
  agree(ns.source !== ns.recovery, "same namespace");
  const matchers = [],
    copy = new Map(),
    owners = new Map(),
    approved = [],
    ids = new Set();
  for (const t of Object.keys(TABLES)) {
    for (const side of SIDES) {
      matchers.push({ table: t, side, g: grammar(ns[side], t) });
    }
    const a = grammar(ns.source, t),
      b = grammar(ns.recovery, t);
    copy.set(
      "INSERT INTO " + b.full + " (" + b.names + ") SELECT " + a.names + " FROM " + a.full,
      t,
    );
  }
  function add(r, table, side, op, extra = {}) {
    agree(id64(r.queryid) && !ids.has(r.queryid), "missing/invalid or duplicate scoped queryid");
    ids.add(r.queryid);
    approved.push({
      table,
      side,
      op,
      ...extra,
      queryid: r.queryid,
      calls: natural(r.calls, 1, "calls"),
      rows: natural(r.rows, 0, "rows"),
    });
  }
  for (const r of dbrows) {
    if (typeof r.query !== "string") {
      continue;
    }
    const q = compact(r.query),
      cp = copy.get(q);
    if (cp) {
      add(r, cp, "source-to-recovery", "copyInsert");
      continue;
    }
    const d = declare.exec(q);
    for (const { table, side, g } of matchers) {
      if (d && d[2] === g.ordered) {
        agree(!owners.has(d[1]), "ambiguous cursor owner");
        owners.set(d[1], { table, side });
        add(r, table, side, "declare", { cursor: d[1] });
        break;
      }
      if (!q.includes(g.full)) {
        continue;
      }
      const m = g.short.exec(q);
      if (m) {
        add(r, table, side, "shortSelect", { limitToken: m[1] });
        break;
      }
      if (q === g.ordered) {
        add(r, table, side, "unpagedSelect");
        break;
      }
      if (g.pageFirst.test(q)) {
        add(r, table, side, "pagedFirst");
        break;
      }
      if (g.pageNext.test(q)) {
        add(r, table, side, "pagedNext");
        break;
      }
      // A near miss in the worker family is not another authorized grammar. Never echo its SQL.
      if (
        q.startsWith(g.ordered + " LIMIT ") ||
        (q.startsWith("WITH page AS (SELECT ") && q.includes("__port_size")) ||
        (d && d[2].includes(g.full))
      ) {
        throw new Error("unrecognized verifier SQL for " + side + "/" + table);
      }
    }
  }
  for (const r of dbrows) {
    if (typeof r.query !== "string") {
      continue;
    }
    const q = compact(r.query),
      f = fetch.exec(q),
      c = close.exec(q),
      name = f?.[2] ?? c?.[1],
      owner = owners.get(name);
    if (owner) {
      add(r, owner.table, owner.side, f ? "fetch" : "close", {
        cursor: name,
        ...(f ? { fetchToken: f[1] } : {}),
      });
    } else if (/^FETCH |^CLOSE /.test(q) && [...owners.keys()].some((x) => q.includes(x))) {
      throw new Error("unrecognized bound cursor operation");
    }
  }
  return approved.toSorted((a, b) => a.queryid.localeCompare(b.queryid));
}
function sum(xs, k) {
  const n = xs.reduce((a, x) => a + x[k], 0);
  agree(Number.isSafeInteger(n), "aggregate overflow");
  return n;
}
function summarize(xs) {
  return { calls: sum(xs, "calls"), rows: sum(xs, "rows") };
}
function totals(xs) {
  const result = {};
  for (const x of xs) {
    for (const [k, v] of Object.entries(x)) {
      result[k] = (result[k] ?? 0) + v;
      agree(Number.isSafeInteger(result[k]), "metric overflow");
    }
  }
  return result;
}
function reduce({ arm, ns, seededRows, runId }, statements) {
  agree(["A", "B"].includes(arm), "invalid arm");
  agree(
    seededRows === 4096 && typeof runId === "string" && runId.length > 0,
    "missing workload binding",
  );
  const observed = Object.fromEntries(SIDES.map((s) => [s, { namespace: ns[s], tables: {} }])),
    copy = {};
  let sparse = 0;
  for (const table of Object.keys(TABLES)) {
    const ins = statements.filter((x) => x.table === table && x.op === "copyInsert");
    agree(ins.length === 1 && ins[0].calls >= 1, "missing/ambiguous local copy " + table);
    const n = ins[0].rows;
    copy[table] = { from: ns.source, to: ns.recovery, ...summarize(ins), queryid: ins[0].queryid };
    if (table === "config_machine_state") {
      agree(n >= seededRows, "large copy smaller than seed");
    } else if (n < 1000) {
      sparse++;
    }
    for (const side of SIDES) {
      const at = side + "/" + table,
        rs = statements.filter((x) => x.table === table && x.side === side);
      const counts = Object.fromEntries(
        OPS.map((op) => [op, summarize(rs.filter((x) => x.op === op))]),
      );
      const c = Object.fromEntries(OPS.map((op) => [op, counts[op].calls]));
      const paged = c.pagedFirst + c.pagedNext,
        select = paged + c.shortSelect + c.unpagedSelect,
        requests = select + c.declare + c.fetch + c.close;
      const delivered =
        counts.pagedFirst.rows +
        counts.pagedNext.rows +
        counts.shortSelect.rows +
        counts.unpagedSelect.rows +
        counts.fetch.rows;
      agree(delivered >= n, "incomplete verifier delivery " + at);
      const cursors = [];
      for (const dec of rs.filter((x) => x.op === "declare")) {
        const controls = rs.filter((x) => x.cursor === dec.cursor);
        const f = summarize(controls.filter((x) => x.op === "fetch")),
          z = summarize(controls.filter((x) => x.op === "close"));
        agree(
          dec.calls === 1 && z.calls === 1 && f.calls === Math.floor(f.rows / 1000) + 1,
          "missing/ambiguous cursor lifecycle " + at,
        );
        cursors.push({
          cursor: dec.cursor,
          queryids: controls.map((x) => x.queryid),
          declare: { calls: dec.calls, rows: dec.rows },
          fetch: f,
          close: z,
          deliveredRows: f.rows,
          requests: dec.calls + f.calls + z.calls,
        });
      }
      agree(requests > 0 && (select > 0 || c.declare > 0), "missing verifier operations " + at);
      const metrics = {
        logicalVerificationPasses: c.pagedFirst + c.shortSelect + c.unpagedSelect + c.declare,
        // Count query-level ordered table reads, NOT physical PostgreSQL plan scans.
        orderedReadStarts: paged + c.shortSelect + c.unpagedSelect + c.declare,
        repeatedReadStarts: c.pagedNext,
        pagedSelectRequests: paged,
        pagedSelectRows: counts.pagedFirst.rows + counts.pagedNext.rows,
        shortSelectRequests: c.shortSelect,
        shortSelectRows: counts.shortSelect.rows,
        unpagedSelectRequests: c.unpagedSelect,
        unpagedSelectRows: counts.unpagedSelect.rows,
        selectRequests: select,
        declareRequests: c.declare,
        declareReportedRows: counts.declare.rows,
        fetchRequests: c.fetch,
        fetchDeliveredRows: counts.fetch.rows,
        closeRequests: c.close,
        closeReportedRows: counts.close.rows,
        verificationRequests: requests,
        verificationDeliveredRows: delivered,
      };
      observed[side].tables[table] = {
        qualified: grammar(ns[side], table).full,
        copiedRows: n,
        counts,
        metrics,
        cursors,
        queryids: rs.map((x) => x.queryid),
      };
    }
  }
  agree(sparse >= 1, "no actually short sentinel; required path coverage missing");
  for (const side of SIDES) {
    observed[side].totals = totals(Object.values(observed[side].tables).map((t) => t.metrics));
  }
  const all = totals(SIDES.map((s) => observed[s].totals));
  all.copyInsertRequests = sum(Object.values(copy), "calls");
  all.copyInsertedRows = sum(Object.values(copy), "rows");
  all.copyPlusVerificationRequests = all.copyInsertRequests + all.verificationRequests;
  return { arm, runId, ns, seededRows, copy, observed, totals: all };
}

export async function workloadSql(client, summary, arm, epoch) {
  const ns = { source: summary.before.state.namespace, recovery: summary.recovery.namespace };
  const raw = (
    await client.query(`SELECT s.queryid::text,s.calls::text,s.rows::text,CASE WHEN octet_length(s.query)<=65536 THEN s.query END AS query,
      current_setting('server_version') AS version,current_user AS role,current_database() AS db,
      current_setting('pg_stat_statements.track') AS track,current_setting('pg_stat_statements.track_utility') AS utility,current_setting('pg_stat_statements.max') AS capacity,
      extversion,i.dealloc::text,i.stats_reset::text AS epoch
      FROM pg_stat_statements s CROSS JOIN pg_stat_statements_info i CROSS JOIN pg_extension e
      WHERE e.extname='pg_stat_statements' AND s.dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND s.userid=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND s.toplevel LIMIT 20001`)
  ).rows;
  const settings = raw[0];
  agree(
    settings?.role === "measure" &&
      settings.db === "measure" &&
      settings.version.startsWith("17.") &&
      settings.extversion === "1.11" &&
      settings.utility === "on" &&
      ["all", "top"].includes(settings.track) &&
      settings.capacity === "20000" &&
      settings.dealloc === "0" &&
      settings.epoch === epoch,
    "incomplete statement statistics",
  );
  agree(
    raw.length <= 20000 &&
      raw.every(
        (x) =>
          typeof x.query === "string" &&
          x.query.length > 0 &&
          x.query !== "<insufficient privilege>",
      ),
    "incomplete statement inventory",
  );
  const rows = raw;
  const result = reduce(
    { arm, ns, seededRows: summary.payloadBefore.rows, runId: summary.update.runId },
    inventory(ns, rows),
  );
  const metrics = Object.fromEntries(allStatementKeys.map((k) => [k, 0]));
  for (const row of raw) {
    const word = /^\s*([A-Za-z]+)/u.exec(row.query)?.[1].toLowerCase();
    const op = allStatements.includes(word) ? word : "other";
    for (const k of ["calls", "rows"]) {
      metrics["whole." + op + "." + k] += natural(row[k], k === "calls" ? 1 : 0, k);
      agree(Number.isSafeInteger(metrics["whole." + op + "." + k]), "aggregate overflow");
    }
  }
  for (const [k, v] of Object.entries(result.totals)) {
    metrics["sql.total." + k] = v;
  }
  for (const side of SIDES) {
    for (const t of Object.keys(TABLES)) {
      for (const [k, v] of Object.entries(result.observed[side].tables[t].metrics)) {
        metrics["sql." + side + "." + t + "." + k] = v;
      }
    }
  }
  for (const t of Object.keys(TABLES)) {
    for (const k of ["calls", "rows"]) {
      metrics["copy." + t + "." + k] = result.copy[t][k];
    }
  }
  return metrics;
}
const allStatements = [
  "select",
  "insert",
  "update",
  "delete",
  "declare",
  "fetch",
  "close",
  "with",
  "other",
];
const allStatementKeys = allStatements.flatMap((op) =>
  ["calls", "rows"].map((k) => "whole." + op + "." + k),
);
export const sqlMetricKeys = (() => {
  const ops = [
    "logicalVerificationPasses",
    "orderedReadStarts",
    "repeatedReadStarts",
    "pagedSelectRequests",
    "pagedSelectRows",
    "shortSelectRequests",
    "shortSelectRows",
    "unpagedSelectRequests",
    "unpagedSelectRows",
    "selectRequests",
    "declareRequests",
    "declareReportedRows",
    "fetchRequests",
    "fetchDeliveredRows",
    "closeRequests",
    "closeReportedRows",
    "verificationRequests",
    "verificationDeliveredRows",
  ];
  return [
    ...allStatementKeys,
    ...[...ops, "copyInsertRequests", "copyInsertedRows", "copyPlusVerificationRequests"].map(
      (k) => "sql.total." + k,
    ),
    ...SIDES.flatMap((s) =>
      Object.keys(TABLES).flatMap((t) => ops.map((k) => "sql." + s + "." + t + "." + k)),
    ),
    ...Object.keys(TABLES).flatMap((t) => ["calls", "rows"].map((k) => "copy." + t + "." + k)),
  ];
})();
