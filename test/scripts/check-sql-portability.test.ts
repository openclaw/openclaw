import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { findSqlPortabilityViolations, main } from "../../scripts/check-sql-portability.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const observedBatches = vi.hoisted((): { current: string[][] | undefined } => ({
  current: undefined,
}));
vi.mock("../../scripts/lib/native-typescript.mts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../scripts/lib/native-typescript.mts")>();
  return {
    ...actual,
    createNativeTypeScriptParser: (
      ...args: Parameters<typeof actual.createNativeTypeScriptParser>
    ) => {
      const parser = actual.createNativeTypeScriptParser(...args);
      const parse = parser.parseSourceFiles;
      parser.parseSourceFiles = (sources) => {
        observedBatches.current?.push(sources.map(({ fileName }) => fileName));
        return parse(sources);
      };
      return parser;
    },
  };
});
afterEach(() => {
  observedBatches.current = undefined;
  vi.restoreAllMocks();
});

it("bounds native parser batches without losing ordered working-tree or staged diagnostics", () => {
  const root = directories.make("sql-portability-batches-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(path.join(root, "src"));
  const files = Array.from(
    { length: 35 },
    (_, index) => `src/query-${String(index).padStart(2, "0")}.ts`,
  );
  for (const file of files) {
    fs.writeFileSync(path.join(root, file), "export const sql = 1;\n");
  }
  const first = files[0]!;
  const last = files.at(-1)!;
  fs.writeFileSync(path.join(root, first), "rows.limit(-1);\n");
  fs.writeFileSync(path.join(root, last), 'eb.fn("max", ["a", "b"]);\n');
  fs.writeFileSync(path.join(root, "schema.sql"), "SELECT min(a,b);\n");
  fs.writeFileSync(path.join(root, "src", "schema.sql"), "SELECT min(a,b);\n");
  fs.writeFileSync(path.join(root, "src", "safe.ts"), "export const answer = 42;\n");
  fs.writeFileSync(path.join(root, "src", "ignored.test.ts"), "rows.limit(-1);\n");
  const generated = path.join(root, "src", "state", "postgres-schema.generated");
  fs.mkdirSync(generated, { recursive: true });
  fs.writeFileSync(path.join(generated, "agent.postgres.sql"), "SELECT max(a,b);");
  fs.writeFileSync(path.join(generated, "sqlite-state-catalogs.ts"), "rows.limit(-1);");
  execFileSync("git", ["add", "."], { cwd: root });
  fs.writeFileSync(path.join(root, last), "rows.limit(1);\n");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  for (const staged of [false, true]) {
    observedBatches.current = [];
    errors.mockClear();
    expect(main(root, staged)).toBe(1);
    expect(observedBatches.current.flat()).toEqual(files);
    expect(Math.max(...observedBatches.current.map((batch) => batch.length))).toBeLessThanOrEqual(
      32,
    );
    expect(errors.mock.calls.flat()).toEqual([
      "src/schema.sql:1: multi-argument min; use the database-engine dialect owner.",
      `${first}:1: negative LIMIT; use the database-engine dialect owner.`,
      ...(staged ? [`${last}:1: multi-argument max; use the database-engine dialect owner.`] : []),
    ]);
  }
});

it("rejects SQLite scalar extrema and negative LIMIT expressions without confusing aggregates or SQL data", () => {
  const cases = [
    ['eb.fn<number>("max", [eb.ref("a"), eb.val(0)])', ["multi-argument max"]],
    ['query.fn.agg<number>("min", ["a", "b", "c"])', ["multi-argument min"]],
    ['eb.fn("max", ["a"]).over()', []],
    ['eb.fn.max("a")', []],
    ["rows.limit(-1)", ["negative LIMIT"]],
    ["rows.limit(eb.lit(-1))", ["negative LIMIT"]],
    ["rows.limit(eb => eb.val(-1))", ["negative LIMIT"]],
    ["rows.limit((eb) => { return eb.lit(-1); })", ["negative LIMIT"]],
    ["rows.limit(sql`-1`)", ["negative LIMIT"]],
    ["rows.limit(sql`${-1}`)", ["negative LIMIT"]],
    ["rows.limit(20).offset(10)", []],
    ["rows.limit(Math.max(0, input - 1))", []],
    ["rows.limit(valid ? depth : -1)", ["negative LIMIT"]],
    ["rows.limit(engineUnboundedRowLimit(db))", []],
    ["sql`SELECT max(a, coalesce(b, 0)) FROM t`", ["multi-argument max"]],
    ["sql`SELECT max(a), min(b) FROM t`", []],
    ["sql`SELECT max(${a}, ${b})`", ["multi-argument max"]],
    ['sql`SELECT ${"SELECT min(a,b)"} AS message`', []],
    ['eb.val("SELECT min(a,b)")', []],
    [
      'rows.onConflict(oc => oc.column("id").doUpdateSet({ n: sql`max(a,b)` }))',
      ["multi-argument max"],
    ],
    ["sql`SELECT ${sql`max(a,b)`}`", ["multi-argument max"]],
    ['sql`SELECT ${eb.fn("max", ["a", "b"])}`', ["multi-argument max"]],
    ["sql.raw(`max(${column}, 0)`)", ["multi-argument max"]],
    ["sql.raw(`LIMIT -1 OFFSET ${offset}`)", ["negative LIMIT"]],
    ["db.prepare(`SELECT a FROM t LIMIT -1 OFFSET ${offset}`)", ["negative LIMIT"]],
    [
      'events.on("ready", () => { const query = "SELECT max(a,b)"; db.exec(query); })',
      ["multi-argument max"],
    ],
    ["sql`SELECT a FROM t LIMIT -1 OFFSET 3`", ["negative LIMIT"]],
    ['db.prepare("SELECT id FROM items LIMIT 10, -1")', ["negative LIMIT"]],
    ["sql`SELECT id FROM items LIMIT coalesce(${offset}, 0), (-1)`", ["negative LIMIT"]],
    ["sql`SELECT id FROM items LIMIT 10, 20`", []],
    ["sql`SELECT id FROM items LIMIT 10 OFFSET 0`", []],
    ["sql`(SELECT id FROM items LIMIT 10) UNION SELECT id, -1 FROM other`", []],
    ["sql`SELECT a FROM t LIMIT ${-1}`", ["negative LIMIT"]],
    ['db.prepare("INSERT INTO messages(body) VALUES (?)").run("SELECT max(a,b)")', []],
    ['db.prepare("SELECT max(a,b)").get()', ["multi-argument max"]],
    ["const statement = `SELECT min(a, b) FROM t`", ["multi-argument min"]],
    [
      'const ddl = "CREATE TABLE t (n INTEGER CHECK (min(n, 10) = n))"; db.exec(ddl);',
      ["multi-argument min"],
    ],
    [
      "const ddl = `create view v as select max(n, 10) from t`; db.exec(ddl);",
      ["multi-argument max"],
    ],
    ['db.prepare("SELECT a FROM t LIMIT -1")', ["negative LIMIT"]],
    ["sql`SELECT max(a), 'min(a,b) LIMIT -1', \"max(a,b)\" FROM t /* max(a,b) */`", []],
    ["sql`SELECT $$max(a,b) LIMIT -1$$ AS message`", []],
    ["sql`SELECT $$max(a,b)$$, max(a,b) FROM t`", ["multi-argument max"]],
    ['// eb.fn("max", [a,b])\nconst prose = "max(a,b) LIMIT -1";', []],
  ] as const;
  using parser = createNativeTypeScriptParser();
  const sources = parser.parseSourceFiles(
    cases.map(([text], index) => ({
      fileName: `fixture-${index}.ts`,
      text,
    })),
  );
  for (const [index, [text, expected]] of cases.entries()) {
    const source = sources[index];
    if (!source) {
      throw new Error(`Missing parsed fixture ${index}`);
    }
    expect
      .soft(
        findSqlPortabilityViolations(source).map((issue) => issue.construct),
        text,
      )
      .toEqual(expected);
  }
});

it("honors expression-local SQLite markers and checks the selected production tree", () => {
  const root = directories.make("sql-portability-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(path.join(root, "src"));
  const file = path.join(root, "src", "query.ts");
  fs.writeFileSync(
    file,
    [
      "if (!postgres) {",
      '  const allowed = /* pg-sqlite-only: Guarded native SQLite branch. */ eb.fn("max", ["a", "b"]);',
      "  const bounded = /* pg-sqlite-only: Guarded recursive SQLite CTE. */ rows.limit(-1);",
      "  const raw = /* pg-sqlite-only: Private native SQLite index. */ sql`SELECT min(a, b)`;",
      "}",
      'const unguarded = eb.fn("min", ["a", "b"]);',
      'const nativeRaw = /* pg-sqlite-only: Private native SQLite index. */ sql.raw("max(a,b)");',
    ].join("\n"),
  );
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(root)).toBe(1);
  expect(errors.mock.calls.flat()).toEqual([
    "src/query.ts:6: multi-argument min; use the database-engine dialect owner.",
  ]);
  fs.writeFileSync(file, 'const neutral = eb.fn("least", ["a", "b"]);');
  fs.writeFileSync(path.join(root, "src", "query.test.ts"), "rows.limit(-1)");
  expect(main(root)).toBe(0);

  execFileSync("git", ["add", "."], { cwd: root });
  fs.writeFileSync(file, 'const regression = eb.fn("max", ["a", "b"]);');
  expect(main(root)).toBe(1);
  expect(main(root, true)).toBe(0);
  execFileSync("git", ["add", "."], { cwd: root });
  fs.writeFileSync(file, 'const neutral = eb.fn("greatest", ["a", "b"]);');
  expect(main(root)).toBe(0);
  expect(main(root, true)).toBe(1);

  fs.writeFileSync(file, "");
  const sqlFile = path.join(root, "src", "query.sql");
  fs.writeFileSync(sqlFile, "-- stored query\nSELECT max(a, 0) FROM t LIMIT -1;");
  expect(main(root)).toBe(1);
  execFileSync("git", ["add", "."], { cwd: root });
  fs.writeFileSync(sqlFile, "SELECT max(a) FROM json_each(?) LIMIT 1;");
  expect(main(root)).toBe(0);
  expect(main(root, true)).toBe(1);
});
