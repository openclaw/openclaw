import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { setTestEnvValue } from "../test-utils/env.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createClaudeCliGatewayConfig,
  createClaudeCliGatewayEnv,
} from "./server.chat-cli-auth.test-support.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils.js";
import * as gatewayFixture from "./test-helpers.e2e.js";

// A Claude CLI turn narrates between tool calls, then hits the subscription's
// weekly limit. Only the external executable is a fixture: profile selection,
// cooldown bookkeeping, model fallback, transcript and reply rendering are real.
const EXHAUSTED_TOKEN = "synthetic-exhausted-anthropic-token";
const SPARE_TOKEN = "synthetic-spare-anthropic-token";
const WEEKLY_LIMIT = "You've hit your weekly limit · resets 2am (Europe/Warsaw)";
const NARRATION = ["Server bought.", "Forgejo is up."];
const SPARE_REPLY = "Spare account reply.";

const fakeClaude = (logPath: string) => String.raw`
const { appendFileSync, readFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
if (process.argv.includes("--version")) {
  process.stdout.write("2.1.226 (Claude Code fixture)\n");
  process.exit(0);
}
if (process.argv.includes("auth")) {
  send({ loggedIn: false });
  process.exit(0);
}
const descriptor = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
const token = descriptor === undefined ? undefined : readFileSync(Number(descriptor), "utf8");
const modelIndex = process.argv.indexOf("--model");
const model = modelIndex >= 0 ? process.argv[modelIndex + 1] : undefined;
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id,
      response: message.request.subtype === "initialize" ? { commands: [], models: [] } : {},
    } });
    return;
  }
  if (message.type !== "user") return;
  const resumeIndex = process.argv.indexOf("--resume");
  const sessionId = process.argv[(resumeIndex >= 0 ? resumeIndex : process.argv.indexOf("--session-id")) + 1];
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ token, model, sessionId }) + "\n");
  send({ type: "system", subtype: "init", session_id: sessionId, model, tools: ["Bash"], cwd: process.cwd() });
  if (token === ${JSON.stringify(EXHAUSTED_TOKEN)}) {
    // Like the real CLI with --include-partial-messages: text deltas, then the
    // message snapshot; narration, a tool round-trip, more narration, then the limit.
    const delta = (text) => send({ type: "stream_event", session_id: sessionId,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
    delta(${JSON.stringify(NARRATION[0])});
    send({ type: "assistant", session_id: sessionId, message: { id: "msg_1", role: "assistant", model,
      content: [{ type: "text", text: ${JSON.stringify(NARRATION[0])} },
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "true" } }] } });
    send({ type: "user", session_id: sessionId, message: { role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } });
    delta(${JSON.stringify(NARRATION[1])});
    send({ type: "assistant", session_id: sessionId, message: { id: "msg_2", role: "assistant", model,
      content: [{ type: "text", text: ${JSON.stringify(NARRATION[1])} }] } });
    send({ type: "result", subtype: "success", is_error: true, session_id: sessionId,
      result: ${JSON.stringify(WEEKLY_LIMIT)} });
    return;
  }
  const text = ${JSON.stringify(SPARE_REPLY)};
  send({ type: "assistant", session_id: sessionId, message: { id: "msg_3", role: "assistant", model,
    content: [{ type: "text", text }] } });
  send({ type: "result", subtype: "success", is_error: false, result: text, session_id: sessionId });
});
`;

const credential = (token: string) =>
  ({ type: "token", provider: "anthropic", token }) satisfies AuthProfileCredential;

async function startWeeklyLimitGateway(withSpare: boolean) {
  const state = await createOpenClawTestState({
    label: "chat-cli-weekly-limit",
    env: createClaudeCliGatewayEnv(),
  });
  const binDir = state.path("bin");
  await fs.mkdir(binDir);
  await fs.mkdir(state.workspaceDir, { recursive: true });
  const turnLog = state.path("claude-turns.jsonl");
  await fs.writeFile(turnLog, "");
  const executable = path.join(binDir, "claude");
  await fs.writeFile(executable, `#!${process.execPath}\n${fakeClaude(turnLog)}`, { mode: 0o755 });
  setTestEnvValue("PATH", binDir);
  const nativeRoot = path.join(state.home, ".claude");
  await fs.mkdir(nativeRoot);
  setTestEnvValue("CLAUDE_CONFIG_DIR", nativeRoot);
  const order = withSpare ? ["anthropic:exhausted", "anthropic:spare"] : ["anthropic:exhausted"];
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      "anthropic:exhausted": credential(EXHAUSTED_TOKEN),
      ...(withSpare && { "anthropic:spare": credential(SPARE_TOKEN) }),
    },
    order: { anthropic: order },
  });
  const primary = "anthropic/claude-opus-4-6";
  const fallback = "anthropic/claude-sonnet-4-6";
  const token = "chat-cli-weekly-limit-test";
  const cfg: OpenClawConfig = createClaudeCliGatewayConfig(state.workspaceDir, primary, token);
  cfg.agents!.defaults!.model = { primary, fallbacks: [fallback] };
  cfg.agents!.defaults!.models![fallback] = { agentRuntime: { id: "claude-cli" } };
  expect(resolveExecutablePath("claude")).toBe(executable);
  const gateway = await gatewayFixture.startGatewayWithClient({
    cfg,
    configPath: state.configPath,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
  });
  await gateway.server.startupSettled;
  const turns = async () =>
    (await fs.readFile(turnLog, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { token?: string; model?: string; sessionId?: string });
  const cleanup = async () => {
    try {
      await gatewayFixture.disconnectGatewayClient(gateway.client);
    } finally {
      try {
        await gateway.server.close({ reason: "CLI weekly limit test cleanup" });
      } finally {
        await state.cleanup();
      }
    }
  };
  return { gateway, turns, cleanup };
}

async function runTurn(
  gateway: Awaited<ReturnType<typeof startWeeklyLimitGateway>>["gateway"],
  sessionKey: string,
) {
  const accepted = await gateway.client.request<{ runId: string }>("chat.send", {
    sessionKey,
    message: "Set up the company server.",
    deliver: false,
    idempotencyKey: randomUUID(),
  });
  const terminal = await gateway.client.request<{ status: string; error?: string }>(
    "agent.wait",
    { runId: accepted.runId, timeoutMs: 30_000 },
    { timeoutMs: 35_000 },
  );
  const history = await gateway.client.request<{ messages: Array<Record<string, unknown>> }>(
    "chat.history",
    { sessionKey },
  );
  return { terminal, messages: history.messages };
}

const textOf = (message: Record<string, unknown>) =>
  typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content
          .map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : ""))
          .join("")
      : "";

describe("Gateway Claude CLI turn interrupted by a weekly usage limit", () => {
  it(
    "keeps the narration in history and in the failure reply when no account is left",
    { timeout: 90_000 },
    async ({ onTestFinished }) => {
      const fixture = await startWeeklyLimitGateway(false);
      onTestFinished(fixture.cleanup);
      const sessionKey = `agent:main:weekly-limit-${randomUUID()}`;
      const { terminal, messages } = await runTurn(fixture.gateway, sessionKey);
      const diagnostic = JSON.stringify({ terminal, messages }, null, 2);

      expect(terminal.status, diagnostic).toBe("error");
      // History: the attempt that streamed narration is kept as an aborted assistant row.
      const progressRow = messages.find(
        (message) =>
          message.role === "assistant" && NARRATION.every((line) => textOf(message).includes(line)),
      );
      expect(progressRow, diagnostic).toBeDefined();
      expect(textOf(progressRow!)).toContain("[Turn interrupted before a final reply:");
      // Channel: the failure reply leads with what was already done.
      const failure = messages.find((message) => message.customType === "run-failed-before-reply");
      expect(failure, diagnostic).toBeDefined();
      const failureText = textOf(failure!);
      expect(failureText).toContain("Progress before the turn was interrupted:");
      for (const line of NARRATION) {
        expect(failureText).toContain(line);
      }
    },
  );

  it(
    "moves the turn to the next account in auth order and finishes with a reply",
    { timeout: 90_000 },
    async ({ onTestFinished }) => {
      const fixture = await startWeeklyLimitGateway(true);
      onTestFinished(fixture.cleanup);
      const sessionKey = `agent:main:weekly-limit-${randomUUID()}`;
      const first = await runTurn(fixture.gateway, sessionKey);
      const diagnostic = JSON.stringify({ ...first, turns: await fixture.turns() }, null, 2);

      expect(first.terminal.status, diagnostic).toBe("ok");
      expect(first.messages, diagnostic).toContainEqual(
        expect.objectContaining({
          role: "assistant",
          content: expect.arrayContaining([{ type: "text", text: SPARE_REPLY }]),
        }),
      );
      // The narration the exhausted attempt streamed is still in history.
      expect(
        first.messages.some(
          (message) =>
            message.role === "assistant" &&
            NARRATION.every((line) => textOf(message).includes(line)),
        ),
        diagnostic,
      ).toBe(true);
      const turns = await fixture.turns();
      expect(
        turns.map((turn) => turn.token),
        diagnostic,
      ).toEqual([EXHAUSTED_TOKEN, SPARE_TOKEN]);
      // Switching accounts starts a fresh native session.
      expect(turns[1]?.sessionId).not.toBe(turns[0]?.sessionId);
      const binding = (await loadGatewaySessionEntryReadOnlyAsync(sessionKey)).entry
        ?.cliSessionBindings?.["claude-cli"];
      expect(binding?.authProfileId).toBe("anthropic:spare");

      // The next message stays off the exhausted account until its reset.
      const second = await runTurn(fixture.gateway, sessionKey);
      expect(second.terminal.status).toBe("ok");
      expect((await fixture.turns()).slice(2).map((turn) => turn.token)).toEqual([SPARE_TOKEN]);
    },
  );
});
