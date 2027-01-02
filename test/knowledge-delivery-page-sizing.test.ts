import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { scribeHistory } from "../src/agents/tools/sessions-history-tool.scribe.test-support.js";

it("carries an accepted learning page size without dropping rows or sharing it with another source", async () => {
  const key = "agent:main:page-sizing",
    sibling = "agent:main:small-page";
  const rows = Array.from({ length: 60 }, (_, i) => ({
    role: "user",
    timestamp: 1000 + i,
    content: `row-${i}:` + "x".repeat(24000),
    __openclaw: { id: `m-${i}`, seq: i + 1 },
  }));
  const small = [
    { role: "user", timestamp: 1000, content: "small", __openclaw: { id: "small", seq: 1 } },
  ];
  const requests: { key: string; limit: number; offset: number; rows: number; bytes: number }[] =
    [];
  const { read, work } = scribeHistory(
    key,
    2000,
    ({ method, params }) => {
      const input = asOptionalRecord(params);
      assert(input);
      if (method !== "chat.history") {
        return {
          key:
            typeof input.key === "string"
              ? input.key
              : typeof input.sessionKey === "string"
                ? input.sessionKey
                : key,
          agentId: "main",
        };
      }
      const selected = input.sessionKey === sibling ? small : rows;
      const limit = typeof input.limit === "number" ? input.limit : 200;
      const offset = typeof input.offset === "number" ? input.offset : 0;
      const end = selected.length - offset,
        start = Math.max(0, end - limit),
        messages = selected.slice(start, end);
      requests.push({
        key: String(input.sessionKey),
        limit,
        offset,
        rows: messages.length,
        bytes: Buffer.byteLength(JSON.stringify(messages)),
      });
      return {
        messages,
        offset,
        totalMessages: selected.length,
        hasMore: start > 0,
        ...(start > 0 ? { nextOffset: selected.length - start } : {}),
        readWindow: { source: String(input.sessionKey), latestResetRawSeq: null },
      };
    },
    { sibling, maxBytes: 64000 },
  );
  const seen: string[] = [];
  let offset = 0,
    firstRequests = 0,
    secondRequests: typeof requests = [],
    pageNumber = 0;
  const started = performance.now();
  for (;;) {
    const before = requests.length;
    const page = await read(offset, 200, 64000);
    assert(Array.isArray(page.messages));
    for (const value of page.messages) {
      const message = asOptionalRecord(value);
      assert(typeof message?.content === "string");
      seen.push(message.content);
    }
    if (pageNumber === 0) {
      firstRequests = requests.length;
    }
    if (pageNumber === 1) {
      secondRequests = requests.slice(before);
    }
    pageNumber++;
    if (page.hasMore === false) {
      break;
    }
    assert(typeof page.nextOffset === "number" && page.nextOffset > offset);
    offset = page.nextOffset;
  }
  const durationMs = performance.now() - started;
  const mainRequests = requests.slice();
  await read(0, 200, 64000, sibling);
  if (process.env.DELIVERY_PAGING_OBSERVATIONS) {
    writeFileSync(
      process.env.DELIVERY_PAGING_OBSERVATIONS,
      JSON.stringify(
        {
          durationMs,
          firstRequests,
          secondRequests,
          requests: mainRequests,
          sourceRowsReturned: mainRequests.reduce((n, r) => n + r.rows, 0),
          sourceBytesReturned: mainRequests.reduce((n, r) => n + r.bytes, 0),
          deliveredRows: seen.length,
        },
        null,
        2,
      ),
    );
  }
  expect(seen.toSorted()).toEqual(rows.map((row) => row.content).toSorted());
  expect(new Set(seen).size).toBe(60);
  expect(work.publicationWindow(key, 1059)).toBe(2000);
  expect(requests.at(-1)).toMatchObject({ key: sibling, limit: 200 });
  expect(secondRequests).toHaveLength(1);
  expect(secondRequests[0]?.limit).toBeLessThanOrEqual(2);
});
