import { expect, it } from "vitest";
import { extractSqliteTableSchema, hasUnquotedSqlKeyword } from "./sqlite-schema-sql.js";

it.each(["STRICT", "STRICT, WITHOUT ROWID"])(
  "extracts a %s table without consuming its neighboring table",
  (options) => {
    const table = `CREATE TABLE IF NOT EXISTS selected (\n  id TEXT PRIMARY KEY\n) ${options};`;
    const schema = `${table}\nCREATE TABLE IF NOT EXISTS neighbor (\n  id INTEGER PRIMARY KEY\n) STRICT;`;
    expect(extractSqliteTableSchema(schema, "selected")).toBe(table);
    expect(extractSqliteTableSchema(schema, "selected", { includeEndMarker: false })).toBe(
      "CREATE TABLE IF NOT EXISTS selected (\n  id TEXT PRIMARY KEY",
    );
  },
);

it.each([
  [
    "only quoted keywords",
    "SELECT 'INSERT', \"DELETE\", [UPDATE], `INSERT` /* UPDATE */ -- DELETE",
    false,
  ],
  ["doubled delimiters", "SELECT 'a'' INSERT', \"b\"\" DELETE\", `c`` UPDATE`, [INSERT]]", false],
  ["unterminated string", "SELECT 'INSERT", false],
  ["unterminated identifier", 'SELECT "UPDATE', false],
  ["unterminated bracket", "SELECT [DELETE", false],
  ["unterminated comment", "SELECT 1 /* INSERT", false],
  ["line comment", "-- INSERT\nUPDATE records SET value = 1", true],
  ["comment after quote", "'a''b' /* DELETE */ INSERT INTO records VALUES (1)", true],
  ["CTE write", "WITH item AS (SELECT 1) DELETE FROM records", true],
  ["quoted CTE names", 'WITH "UPDATE" AS (SELECT 1 AS "DELETE") SELECT * FROM "UPDATE"', false],
] as const)("finds unquoted mutation tokens: %s", (_name, sql, expected) => {
  const keywords = /\b(?:INSERT|UPDATE|DELETE)\b/giu;
  expect(hasUnquotedSqlKeyword(sql, keywords)).toBe(expected);
  expect(keywords.lastIndex).toBe(0);
});

it.each([
  ["", false],
  ["''", false],
  ["'x' ", true],
  ["/*x*/", false],
  ["--x\n", false],
  ["--x\n ", true],
  ["x", true],
] as const)("keeps zero-width keyword matches bounded by SQL characters", (sql, expected) => {
  expect(hasUnquotedSqlKeyword(sql, /(?:)/gu)).toBe(expected);
});

it("preserves global-regex lastIndex and rejects nonglobal expressions", () => {
  const keywords = /UPDATE/gu;
  keywords.lastIndex = 7;
  expect(hasUnquotedSqlKeyword("UPDATE 'UPDATE'", keywords)).toBe(false);
  expect(keywords.lastIndex).toBe(7);
  expect(() => hasUnquotedSqlKeyword("UPDATE", /UPDATE/u)).toThrow(TypeError);
});
