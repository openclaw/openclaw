import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { readPositiveIntEnv, readTcpPortEnv } from "../env-limits.mjs";
import {
  assertColdTranscriptRows,
  gatewayCall,
  readTranscriptRows,
  runCli,
  seedColdStorageFixture,
  waitForArchives,
} from "../session-cold-storage/fixture.mjs";
import { assertColdRecallOutcome } from "./cold-recall-outcome.mjs";

const [phase, entry, fixturePath] = process.argv.slice(2);
assert.ok(entry && fixturePath, "Expected seed|recall, installed CLI entry, and fixture path");
const context = {
  entry,
  env: process.env,
  url: `ws://127.0.0.1:${readTcpPortEnv("PORT", 18789)}`,
  token: process.env.OPENCLAW_GATEWAY_TOKEN,
};
const stateDir = process.env.OPENCLAW_STATE_DIR;
assert.ok(stateDir, "OPENCLAW_STATE_DIR is required");

if (phase === "seed") {
  const fixtures = await seedColdStorageFixture({
    stateDir,
    workspaceDir: process.env.OPENCLAW_TEST_WORKSPACE_DIR,
  });
  const fixture = fixtures.find((row) => row.label === "old");
  assert.ok(fixture, "The fixture must include an old transcript");
  await runCli(context, ["doctor", "--fix", "--yes", "--force"]);
  const rows = readTranscriptRows(stateDir, fixture.sessionId);
  assert.ok(rows.length > 0, "Doctor must import the historical transcript");
  await writeFile(fixturePath, JSON.stringify({ ...fixture, rows }));
} else if (phase === "recall") {
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  // Let chat.send be the first path that loads the archived conversation.
  await waitForArchives(context, [fixture.sessionId]);
  // The HTTP case supplies get_weather externally; the agent recall uses no tools.
  const config = await gatewayCall(context, "config.get", {});
  const policy = await gatewayCall(context, "config.patch", {
    raw: JSON.stringify({ tools: { allow: [], deny: ["*"] } }),
    baseHash: config.hash,
    replacePaths: ["tools.allow"],
  });
  assert.equal(policy.restart, undefined);
  assertColdTranscriptRows(stateDir, fixture);

  const message =
    "What recall code did I give you earlier? Reply with only that code. Do not use tools.";
  assert.ok(!message.includes(fixture.nonce));
  const timeoutMs = readPositiveIntEnv("OPENCLAW_OPENAI_CHAT_TOOLS_TIMEOUT_SECONDS", 180) * 1000;
  const requestRunId = randomUUID();
  const started = await gatewayCall(context, "chat.send", {
    sessionKey: fixture.sessionKey,
    message,
    idempotencyKey: requestRunId,
    deliver: false,
  });
  assert.equal(started.status, "started");
  assert.equal(started.runId, requestRunId);
  const completed = await gatewayCall(
    context,
    "agent.wait",
    { runId: started.runId, timeoutMs },
    { timeoutMs: timeoutMs + 5000 },
  );
  assert.equal(completed.status, "ok", `Recall run ${started.runId} did not complete`);
  // Bracket the first history read. A later append is not evidence it was visible to this call.
  const beforeHistory = readTranscriptRows(stateDir, fixture.sessionId);
  const history = await gatewayCall(context, "chat.history", {
    sessionKey: fixture.sessionKey,
    limit: 20,
  });
  assertColdRecallOutcome({
    fixture,
    runId: started.runId,
    completed,
    beforeHistory,
    history,
    afterHistory: readTranscriptRows(stateDir, fixture.sessionId),
  });

  const listed = await gatewayCall(context, "sessions.list", {
    agentId: "main",
    archived: "all",
    limit: 20,
  });
  const session = listed.sessions?.find((row) => row.key === fixture.sessionKey);
  assert.ok(session, "The completed recall session must be listed");
  const modelRef = process.env.MODEL_REF;
  assert.ok(modelRef?.startsWith("openai/"));
  assert.equal(session.modelProvider, "openai");
  assert.equal(session.model, modelRef.slice("openai/".length));
  assert.ok(session.inputTokens > 0);
  assert.ok(session.outputTokens > 0);
  assert.ok(session.totalTokens > 0);
  console.log(
    JSON.stringify({
      ok: true,
      scenario: "cold-transcript-recall",
      runId: started.runId,
      provider: session.modelProvider,
      model: session.model,
      preservedEvents: fixture.rows.length,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
    }),
  );
} else {
  throw new Error(`Unknown cold transcript recall phase: ${phase}`);
}
