import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Value } from "typebox/value";

const [app, protocol] = process.argv.slice(2);
for (const [root, name] of [
  [app, "openclaw"],
  [protocol, "@openclaw/gateway-protocol"],
]) {
  assert.ok(root, "Pass the unpacked openclaw and gateway-protocol package directories");
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, "2026.12.10");
}
const { a: isIndexedSessionEntry } = await import(
  pathToFileURL(resolve(app, "dist/session-entry-codec-BiknPlAD.mjs")).href
);
const { ChatHistoryCursorResultSchema, ResponseFrameSchema } = await import(
  pathToFileURL(resolve(protocol, "dist/schema.mjs")).href
);
const row = JSON.parse(
  await readFile(new URL("./telegram-quote-v2026.12.10.json", import.meta.url), "utf8"),
);
const original = structuredClone(row);
assert.ok(isIndexedSessionEntry(row));
assert.ok(!isIndexedSessionEntry({ ...row, message: { ...row.message, content: {} } }));
const delta = {
  kind: "delta",
  messages: [
    { sessionKey: "agent:main:main", message: row.message, messageId: row.id, messageSeq: 1 },
  ],
  deltaCursor: "cursor-2",
};
assert.ok(Value.Check(ChatHistoryCursorResultSchema, delta));
assert.ok(!Value.Check(ChatHistoryCursorResultSchema, { ...delta, messages: {} }));
const response = { type: "res", id: "read", ok: true, payload: { messages: [row.message] } };
assert.ok(Value.Check(ResponseFrameSchema, response));
assert.ok(!Value.Check(ResponseFrameSchema, { ...response, ok: "yes" }));
assert.deepEqual(row, original);
