import { expect, it, vi, type Mock } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import type { RunCliAgentParams } from "../cli-runner/types.js";
import { classifyEmbeddedAgentRunResultForModelFallback as classifyFallback } from "../embedded-agent-runner/result-fallback-classifier.js";
import { FailoverError } from "../failover-error.js";
import { MISSING_REPLY_NOTICE_TEXT } from "../reply-completion.js";
import { INTER_SESSION_REPLY_POLICY_CASES } from "./attempt-execution.announce.test-support.js";
import {
  makeSessionEntry,
  type RunAgentAttemptOverrides,
} from "./attempt-execution.cli.test-support.js";
import type { runAgentAttempt } from "./attempt-execution.js";

async function runPreparedAttempt(params: RunCliAgentParams) {
  const { runPreparedCliAgent } =
    await vi.importActual<typeof import("../cli-runner.js")>("../cli-runner.js");
  const context = buildPreparedCliRunContext({
    workspaceDir: params.workspaceDir,
    model: params.model,
    backend: { sessionMode: "none" },
  });
  context.params = {
    ...params,
    admittedRunContext: context.params.admittedRunContext,
  };
  return runPreparedCliAgent(context);
}

export function registerCommandReplyPolicyTests({
  runStoredAttempt,
  seedSessionStore,
  runEmbeddedAgentMock: embeddedRunner,
  runCliAgentMock: cliRunner,
  executePreparedCliRunMock: execute,
}: {
  runStoredAttempt: (
    overrides: Omit<RunAgentAttemptOverrides, "agentDir" | "storePath" | "workspaceDir">,
  ) => ReturnType<typeof runAgentAttempt>;
  seedSessionStore: (
    sessionKey: string,
    entry: SessionEntry,
  ) => Promise<Record<string, SessionEntry>>;
  runEmbeddedAgentMock: ReturnType<typeof vi.fn>;
  runCliAgentMock: Mock<typeof runPreparedAttempt>;
  executePreparedCliRunMock: ReturnType<typeof vi.fn>;
}) {
  it.each(["openai", "claude-cli"])(
    "applies %s inter-session reply policy to internal, direct, and group sessions",
    async (provider) => {
      const cli = provider === "claude-cli";
      const runner = cli ? cliRunner : embeddedRunner;
      for (const [
        expectation,
        sessionKey,
        messageChannel,
        privateCompletion,
        sourceTool = "subagent_settle",
        replyExpectation,
        entry,
      ] of INTER_SESSION_REPLY_POLICY_CASES) {
        const sessionEntry = makeSessionEntry(`session-${messageChannel}`, entry);
        const sessionStore = await seedSessionStore(sessionKey, sessionEntry);
        const resultRequired = expectation === "result-required";
        if (cli) {
          cliRunner.mockImplementationOnce(runPreparedAttempt);
          execute.mockResolvedValueOnce({ text: "NO_REPLY", rawText: "NO_REPLY" });
        } else {
          runner.mockResolvedValueOnce({ meta: { durationMs: 1 } });
        }

        const attempt = runStoredAttempt({
          providerOverride: provider,
          modelOverride: provider === "openai" ? "gpt-5.4" : "opus",
          sessionEntry,
          sessionKey,
          sessionStore,
          messageChannel,
          cfg: { agents: { defaults: { silentReply: { group: "allow" } } } },
          opts: {
            privateCompletion: privateCompletion || undefined,
            replyExpectation,
            inputProvenance: { kind: "inter_session", sourceTool },
          },
        });
        if (cli && resultRequired) {
          const result = await attempt;
          expect(result.meta.error).toMatchObject({
            kind: "incomplete_turn",
            message: MISSING_REPLY_NOTICE_TEXT,
            fallbackSafe: false,
          });
          expect(result.meta.terminalReply).toEqual({ disposition: "empty" });
          expect(result.payloads).toBeUndefined();
          expect(classifyFallback({ result, provider, model: "opus" })).toBeNull();
        } else {
          const result = await attempt;
          if (cli) {
            expect([result.payloads, result.meta.error]).toEqual([undefined, undefined]);
            expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
            expect(result.meta.finalAssistantRawText).toBe("NO_REPLY");
            expect(classifyFallback({ result, provider, model: "opus" })).toBeNull();
          }
        }

        expect(runner.mock.calls.at(-1)?.[0]).toMatchObject({
          terminalReplyExpectation: expectation,
          silentReplyPromptMode: resultRequired ? "none" : undefined,
        });
      }
    },
  );

  it.each([
    ["subagent", undefined, "none", "NO_REPLY"],
    ["subagent", undefined, "none", ""],
    [undefined, undefined, undefined, "NO_REPLY"],
    ["subagent", "generic", "generic", "NO_REPLY"],
  ] as const)(
    "keeps the CLI silence prompt on lane %s with override %s (expected %s) for %j",
    async (lane, silentReplyPromptMode, expected, text) => {
      const sessionKey = "agent:main:discord:channel:wake";
      const sessionEntry = makeSessionEntry("wake");
      const sessionStore = await seedSessionStore(sessionKey, sessionEntry);
      for (const replyExpectation of [undefined, "allow-authored-silence"] as const) {
        cliRunner.mockImplementationOnce(runPreparedAttempt);
        execute.mockResolvedValueOnce(
          text
            ? { text, rawText: text }
            : {
                text,
                didSendViaMessagingTool: true,
                messagingToolSentTargets: [
                  { tool: "message", to: "wake", sourceReplyFinal: false },
                ],
              },
        );
        const result = await runStoredAttempt({
          providerOverride: "claude-cli",
          modelOverride: "opus",
          sessionEntry,
          sessionKey,
          sessionStore,
          messageChannel: "discord",
          opts: { lane, silentReplyPromptMode, replyExpectation },
        });
        expect(cliRunner.mock.calls.at(-1)?.[0].silentReplyPromptMode).toBe(expected);
        if (!text) {
          expect(result.meta.error?.kind).toBe("incomplete_turn");
          expect(result.payloads).toBeUndefined();
        } else if (replyExpectation) {
          expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
        }
      }
    },
  );

  it("preserves a genuine CLI failure while consuming a private completion", async () => {
    const sessionKey = "agent:main:direct:failed-private-completion";
    const sessionEntry = makeSessionEntry("failed-private-completion");
    const failure = new FailoverError("backend unavailable", { reason: "server_error" });
    cliRunner.mockImplementationOnce(runPreparedAttempt);
    execute.mockRejectedValueOnce(failure);

    await expect(
      runStoredAttempt({
        providerOverride: "claude-cli",
        modelOverride: "opus",
        sessionEntry,
        sessionKey,
        sessionStore: await seedSessionStore(sessionKey, sessionEntry),
        messageChannel: "webchat",
        opts: {
          privateCompletion: true,
          replyExpectation: "optional",
          inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" },
        },
      }),
    ).rejects.toBe(failure);
  });
}
