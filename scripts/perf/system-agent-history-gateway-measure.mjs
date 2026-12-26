import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { measureGatewayRpc } from "./gateway-rpc-sample.mjs";

async function savedCommands() {
  const { SystemAgentChatHistory } = await import("../../src/system-agent/chat-history.ts");
  const history = new SystemAgentChatHistory();
  history.seed(
    [
      "config set gateway.port 4242",
      "config set gateway.auth.token synthetic-only",
      "config set agents.defaults.timeoutSeconds 42",
      "config set agents.defaults.maxConcurrent 2",
      "config set gateway.auth.password synthetic-only",
      "config set tools.profile coding",
    ].map((text) => ({ role: "user", text })),
  );
  const lines = history.since(0).map((turn) => turn.text);
  assert.deepEqual(lines, [
    "config set gateway.port 4242",
    "config set gateway.auth.token <redacted secret>",
    "config set agents.defaults.timeoutSeconds 42",
    "config set agents.defaults.maxConcurrent 2",
    "config set gateway.auth.password <redacted secret>",
    'config set tools.profile "coding"',
  ]);
  return lines;
}

await measureGatewayRpc({
  built: true,
  async start(...args) {
    const entries = readdirSync("dist").filter(
      (name) =>
        /^server-[\w-]+\.mjs$/.test(name) &&
        readFileSync(join("dist", name), "utf8").includes("startGatewayServerLive"),
    );
    assert.equal(entries.length, 1, "Build the Gateway first");
    const { startGatewayServer } = await import(pathToFileURL(join("dist", entries[0])).href);
    return startGatewayServer(...args);
  },
  frames: [
    "seedHistory",
    "buildConfigSchemaCore",
    "prepareConfigHintPaths",
    "collectUiHintPaths",
    "findWildcardHintMatch",
    "(garbage collector)",
  ],
  async measure({ client, sample, idle, root }) {
    const { createSqliteAuditRecordReader, createSqliteAuditRecordWriter } =
      await import("../../src/infra/sqlite-audit-record-store.async.ts");
    const options = {
      env: process.env,
      path: join(root, "state", "state", "openclaw.sqlite"),
      scope: "system-agent-transcript",
      maxEntries: 1000,
    };
    assert(existsSync(options.path));
    const reader = createSqliteAuditRecordReader(options);
    const writer = createSqliteAuditRecordWriter(options);
    const latest = async () => (await reader.latest({ limit: 20 })).toReversed();
    assert.deepEqual(await latest(), []);
    const lines = await savedCommands();
    const at = Date.now() - 10000;
    for (const [i, text] of lines.entries()) {
      await writer.register("fixture-" + i, { role: "user", text, at: at + i }, at + i);
    }
    const fixture = await latest();
    assert.deepEqual(
      fixture.map((entry) => entry.value.text),
      lines,
    );
    const message = "config get gateway.bind";
    const rows = [await idle("startup", 3500)];
    let expected;
    async function chat(label, mode) {
      assert.deepEqual(await latest(), fixture);
      const sessionId = randomUUID();
      const { value, row } = await sample(
        label,
        () => client.request("openclaw.chat", { sessionId, message }),
        mode,
      );
      assert.equal(value.sessionId, sessionId);
      assert(value.reply.includes("loopback"));
      const { turns } = await client.request("openclaw.chat.history", { limit: 15 });
      const restored = turns.slice(0, lines.length).map((turn) => turn.text);
      assert.deepEqual(restored, lines);
      assert(!JSON.stringify(turns).includes("synthetic-only"));
      const entries = await latest();
      assert.deepEqual(entries.slice(0, lines.length), fixture);
      const appended = entries.slice(lines.length);
      assert.deepEqual(
        appended.map((entry) => entry.value.text),
        [message, value.reply],
      );
      for (const entry of appended) {
        assert(!entry.key.startsWith("fixture-"));
        assert(await writer.compareAndSet(entry.key, entry.value, null));
      }
      const digest = createHash("sha256")
        .update(JSON.stringify({ lines: restored, reply: value.reply, action: value.action }))
        .digest("hex");
      expected ??= digest;
      assert.equal(digest, expected);
      rows.push({ ...row, digest });
    }
    await chat("first", "profile");
    rows.push(await idle("preWarm"));
    for (let i = 0; i < 6; i++) {
      await chat("warm");
    }
    rows.push(await idle("postWarm"));
    await chat("allocation", "heap");
    await chat("stack", "profile");
    return rows;
  },
});
