import assert from "node:assert/strict";
import fs from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Check } from "typebox/value";
import { SessionsFilesListResultSchema } from "../../packages/gateway-protocol/src/schema/sessions-files.js";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    messages: { type: "string" },
    bytes: { type: "string" },
    warm: { type: "string" },
    serve: { type: "boolean" },
  },
});
const integer = (name: "messages" | "bytes" | "warm", fallback: number) =>
  parseStrictIntegerOption({ raw: values[name], label: name, min: 1, fallback });
const messages = integer("messages", 1200);
const bytes = integer("bytes", 16384);
const warm = integer("warm", 12);
const scratch = fs.mkdtempSync(path.join(tmpdir(), "session-files-"));
process.env = createGatewayBenchEnv(scratch, path.join(scratch, "config.json"), {
  startupTrace: false,
});
const workspace = path.join(scratch, "workspace");
fs.mkdirSync(workspace);
for (const name of ["read.txt", "changed.txt", "unrelated.txt"]) {
  fs.writeFileSync(path.join(workspace, name), "synthetic");
}
const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
  await import("../../src/config/runtime-snapshot.js");
const cfg = { agents: { entries: { main: { workspace } } } };
setRuntimeConfigSnapshot(cfg);
const { upsertSessionEntryCore, persistSessionTranscriptTurn, waitForSessionTranscriptProjection } =
  await import("../../src/config/sessions/session-accessor.js");
const { sessionsFilesHandlers } =
  await import("../../src/gateway/server-methods/sessions-files.js");
const { withLocalGatewayRequestScope } = await import("../../src/gateway/local-request-context.js");
const { getPluginRuntimeGatewayRequestScope } =
  await import("../../src/plugins/runtime/gateway-request-scope.js");
const { projectWorkspaceCatalog, workspaceCatalogChildren } =
  await import("../../ui/src/pages/chat/components/chat-session-workspace-catalog.ts");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const method = "sessions.files.list";
const context = await withLocalGatewayRequestScope(
  { deps: {}, getRuntimeConfig: () => cfg },
  () => {
    const current = getPluginRuntimeGatewayRequestScope()?.context;
    assert(current);
    return current;
  },
);
async function seed(index: number, count: number) {
  const sessionId = `files-${index}`;
  const scope = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}` };
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1, spawnedCwd: workspace });
  const output = "x".repeat(bytes);
  const tool = (name: string, args: Record<string, string>) => ({
    role: "assistant",
    content: [{ type: "toolCall", name, arguments: args }],
  });
  await persistSessionTranscriptTurn(scope, {
    touchSessionEntry: false,
    messages: Array.from({ length: count + 2 }, (_, i) => ({
      eventId: `event-${i}`,
      parentId: i === 0 ? null : `event-${i - 1}`,
      message:
        i === 0
          ? tool("read", { path: "read.txt" })
          : i === count + 1
            ? tool("apply_patch", {
                input: "*** Begin Patch\n*** Update File: changed.txt\n*** End Patch\n",
              })
            : { role: "toolResult", content: [{ type: "text", text: output }] },
    })),
  });
  await waitForSessionTranscriptProjection(scope);
  return scope.sessionKey;
}
async function list(sessionKey: string) {
  const params = { sessionKey, agentId: "main", path: "", search: "" };
  let result: unknown;
  const handler = sessionsFilesHandlers[method];
  assert(handler);
  await handler({
    req: { type: "req", id: "synthetic", method, params },
    params,
    client: null,
    isWebchatConnect: () => false,
    context,
    respond(ok, payload, error) {
      assert(ok, error?.code);
      result = payload;
    },
  });
  assert(Check(SessionsFilesListResultSchema, result));
  assert.equal(result.sessionKey, sessionKey);
  const catalog = projectWorkspaceCatalog(result);
  const names = (filter: "changed" | "read") =>
    workspaceCatalogChildren(catalog, filter)
      .get("")
      ?.map((row) => row.name);
  assert.deepEqual(names("changed"), ["changed.txt"]);
  assert.deepEqual(names("read"), ["read.txt"]);
}
async function measure(sessionKey: string, requests: number) {
  const cpu = process.cpuUsage();
  const started = performance.now();
  for (let i = 0; i < requests; i++) {
    await list(sessionKey);
  }
  const ms = (performance.now() - started) / requests;
  const used = process.cpuUsage(cpu);
  return {
    requests,
    ms,
    cpuMs: (used.user + used.system) / 1000 / requests,
    rss: process.memoryUsage.rss(),
  };
}
let index = 0;
async function sample() {
  const key = await seed(++index, messages);
  const cold = await measure(key, 1);
  const reopened = await measure(key, warm);
  console.log(JSON.stringify({ index, messages, bytes, cold, warm: reopened, load: loadavg() }));
}
try {
  await list(await seed(index, 1));
  if (values.serve) {
    console.log("ready");
    for await (const line of createInterface({ input: process.stdin })) {
      assert.equal(line, "sample");
      await sample();
    }
  } else {
    await sample();
  }
} finally {
  await closeOpenClawStateDatabaseAsync();
  clearRuntimeConfigSnapshot();
  fs.rmSync(scratch, { recursive: true, force: true });
}
