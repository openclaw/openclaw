import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { registerSessionTranscriptSearchSqlite } from "./session-transcript-search-sqlite.js";

it("reuses literal matchers while interleaved queries retain their own patterns", () => {
  using database = new DatabaseSync(":memory:");
  registerSessionTranscriptSearchSqlite(database);
  using compile = vi.spyOn(globalThis, "RegExp");
  const firstPatterns = ["[ａＡ][ｉＩ]活用", "[ｊＪ][ｒＲ]東日本"];
  const secondPatterns = ["[ｊＪ][ｒＲ]東日本"];
  const first = database.prepare(
    "SELECT openclaw_transcript_match(column1, ?) AS matched FROM (VALUES ('生成ａｉ活用とＪＲ東日本'), ('生成ａｉ活用だけ'), ('生成Ａｉ活用とｊＲ東日本'))",
  );
  const second = database.prepare(
    "SELECT openclaw_transcript_match('明日はＪＲ東日本', ?) AS matched",
  );
  const matches: unknown[] = [];
  for (const row of first.iterate(JSON.stringify(firstPatterns))) {
    matches.push(row.matched);
    if (matches.length === 2) {
      expect(compile).toHaveBeenCalledTimes(2);
      expect(second.get(JSON.stringify(secondPatterns))).toEqual({ matched: 1 });
    }
  }
  expect(matches).toEqual([1, 0, 1]);
  expect(compile.mock.calls).toEqual([
    [firstPatterns[0], "u"],
    [firstPatterns[1], "u"],
    [secondPatterns[0], "u"],
    [firstPatterns[0], "u"],
    [firstPatterns[1], "u"],
  ]);
});
