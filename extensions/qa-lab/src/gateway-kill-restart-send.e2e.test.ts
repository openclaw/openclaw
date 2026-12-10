import { randomUUID } from "node:crypto";
import path from "node:path";
import { buildAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { readRestartSession } from "../../../test/gateway-restart.test-support.js";
import { startQaBusServer } from "./bus-server.js";
import { createQaBusState } from "./bus-state.js";
import { createQaGatewayChild } from "./gateway-child.js";
import { isQaPosixProcessGroupAlive, signalQaPosixProcessGroup } from "./posix-process-group.js";
import {
  QA_REPEATED_REQUEST_QUEUED_REPLY_MARKER,
  QA_RESTART_RESUME_PROMPT_RE,
} from "./providers/mock-openai/mock-openai-contracts.js";
import { startQaMockOpenAiServer } from "./providers/mock-openai/server.js";
import { fetchOkJson } from "./providers/mock-openai/server.test-harness.js";
import { readQaMockRequestCursor } from "./providers/shared/debug-request-cursor.js";
import type { QaMockRequestSnapshot } from "./providers/shared/types.js";
import { createQaChannelTransport } from "./qa-channel-transport.js";
import { waitForQaTransportCondition } from "./qa-transport.js";
import {
  readRawQaSessionStore,
  readSessionTranscriptSummary,
} from "./suite-runtime-agent-session.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup().catch((error: unknown) => errors.push(error));
  }
  if (errors.length) {
    throw new AggregateError(errors, "hard-kill test cleanup failed");
  }
});

it.skipIf(process.platform === "win32").each([
  { name: "resumes a killed run once and accepts fresh input after abort", recoverable: true },
  { name: "refuses a source-less killed run and accepts fresh input", recoverable: false },
])(
  "$name",
  async ({ recoverable }) => {
    const state = createQaBusState();
    const transport = createQaChannelTransport(state);
    const bus = await startQaBusServer({ state });
    cleanups.push(() => bus.stop());
    const mock = await startQaMockOpenAiServer();
    cleanups.push(() => mock.stop());
    const owner = createQaGatewayChild();
    cleanups.push(async () => {
      expect((await owner.stop()).errors).toEqual([]);
    });
    const gateway = await owner.start({
      repoRoot,
      providerBaseUrl: `${mock.baseUrl}/v1`,
      providerMode: "mock-openai",
      forcedRuntime: "openclaw",
      transport,
      transportBaseUrl: bus.baseUrl,
      controlUiEnabled: false,
      mutateConfig: (cfg) => ({
        ...cfg,
        plugins: {
          ...cfg.plugins,
          slots: { ...cfg.plugins?.slots, memory: "none" },
          entries: {
            ...cfg.plugins?.entries,
            acpx: { enabled: false },
            "memory-core": { enabled: false },
          },
        },
        tools: {
          ...cfg.tools,
          alsoAllow: ["qa_restart_wait"],
          // Suspend the 30-second tool so the model's wait is pending at SIGKILL.
          codeMode: { enabled: true, timeoutMs: 10_000 },
        },
      }),
    });
    const conversation = { id: "kill-restart-send", kind: "direct" as const };
    const key = buildAgentSessionKey({
      agentId: "qa",
      channel: "qa-channel",
      accountId: transport.accountId,
      peer: { kind: "direct", id: `dm:${conversation.id}` },
      dmScope: gateway.cfg.session?.dmScope,
      identityLinks: gateway.cfg.session?.identityLinks,
    });
    const readEntry = async () => (await readRawQaSessionStore({ gateway }))[key];
    const readTranscript = (options?: Parameters<typeof readSessionTranscriptSummary>[2]) =>
      readSessionTranscriptSummary({ gateway }, key, options);
    const poll = <T>(check: () => Promise<T | undefined>, timeoutMs = 120_000) =>
      transport.waitForCondition(check, timeoutMs, 25);
    const inbound = { accountId: transport.accountId, conversation, senderId: conversation.id };
    const send = (text: string) => transport.sendInbound({ ...inbound, text });
    const killedLog = "gateway child exited unexpectedly (exitCode=null, signal=SIGKILL)";
    await transport.waitReady({ gateway });
    const prompt = "Code Mode restart wait QA check. Original prompt marker: KILL-RESTART-PROMPT.";
    const runId = randomUUID();
    if (recoverable) {
      // The bus asserts sender IDs. Use the authenticated Gateway client for the original
      // request and give it the real QA channel route, not the DM sender's identity.
      expect(
        await gateway.call("chat.send", {
          sessionKey: key,
          message: `${prompt} Also run sleep 30 in the foreground.`,
          idempotencyKey: runId,
          originatingChannel: "qa-channel",
          originatingAccountId: transport.accountId,
          originatingTo: `dm:${conversation.id}`,
          deliver: true,
        }),
      ).toMatchObject({ runId });
    } else {
      await send(prompt);
    }
    const pending = await poll(async () => {
      const listed = await gateway.call("sessions.list", { agentId: "qa", activeOnly: true });
      if (!isRecord(listed) || !Array.isArray(listed.sessions)) {
        throw new Error("sessions.list omitted its session rows");
      }
      const active = expect.objectContaining({ key, hasActiveRun: true, status: "running" });
      if (!listed.sessions.some((row) => active.asymmetricMatch(row))) {
        return undefined;
      }
      const entry = await readEntry();
      if (!entry) {
        return undefined;
      }
      const transcript = await readTranscript({ allowEmpty: true, includeCodeModeControl: true });
      return (transcript.assistantToolCallCounts.wait ?? 0) >
        (transcript.completedToolCallCounts.wait ?? 0)
        ? { entry, transcript }
        : undefined;
    });
    // Only the shell owner can record the original requester for an unmarked crash.
    await vi.waitFor(
      () => {
        const interrupted = readRestartSession(
          path.join(gateway.tempRoot, "state/agents/qa/agent"),
          key,
        );
        expect(interrupted?.sessionId).toBe(pending.entry.sessionId);
        expect(interrupted?.resumeAfterRestart).toBeUndefined();
        if (recoverable) {
          expect(interrupted?.lifecycleRunId).toBe(runId);
          expect(interrupted?.pendingShellCalls).toMatchObject({
            runId,
            calls: [expect.objectContaining({ callId: expect.any(String) })],
            notice: {
              channel: "qa-channel",
              to: `dm:${conversation.id}`,
              accountId: transport.accountId,
              operatorSource: {
                kind: "gateway",
                snapshot: { authPolicy: { authMethod: "token" } },
              },
            },
          });
        } else {
          expect(interrupted?.pendingShellCalls).toBeUndefined();
        }
      },
      { timeout: 10_000 },
    );
    const sinceIndex = state
      .getSnapshot()
      .messages.filter((message) => message.direction === "outbound").length;
    const pid = gateway.pid;
    expect(pid).not.toBeNull();
    expect(signalQaPosixProcessGroup(pid!, "SIGKILL")).toBeUndefined();
    await waitForQaTransportCondition(
      () =>
        !isQaPosixProcessGroupAlive(pid!) && gateway.logs().includes(killedLog) ? true : undefined,
      30_000,
      25,
    );
    const requestCursor = readQaMockRequestCursor(
      await fetchOkJson(`${mock.baseUrl}/debug/request-cursor`),
    );
    await gateway.restartAfterStateMutation(async () => {
      const entry = await readEntry();
      expect(entry).toMatchObject({
        sessionId: pending.entry.sessionId,
      });
    });
    expect(gateway.pid).not.toBe(pid);
    await transport.waitReady({ gateway });
    const requestsAfterCrash = () =>
      fetchOkJson<QaMockRequestSnapshot[]>(`${mock.baseUrl}/debug/requests?after=${requestCursor}`);
    if (!recoverable) {
      await poll(async () => {
        const history = await gateway.call("chat.history", { sessionKey: key });
        return isRecord(history) &&
          JSON.stringify(history.messages).includes(
            "The original requester's sign-in was not saved",
          )
          ? true
          : undefined;
      });
      expect(await requestsAfterCrash()).toEqual([]);
    } else {
      // Crash recovery sends one ordinary input; it does not replay the old prompt.
      await poll(async () => {
        const transcript = await readTranscript({
          afterEventCursor: pending.transcript.eventCursor,
          allowEmpty: true,
          includeCodeModeControl: true,
          pendingCodeModeExecNeedle: "CHECKPOINT-2",
        });
        return transcript.hasPendingCodeModeWait ? transcript : undefined;
      });
      expect((await readEntry())?.sessionId).toBe(pending.entry.sessionId);
      const requests = await requestsAfterCrash();
      const resumedInput = requests.at(-1)?.allInputText ?? "";
      expect([
        ...resumedInput.matchAll(new RegExp(QA_RESTART_RESUME_PROMPT_RE, "gu")),
      ]).toHaveLength(1);
      expect(resumedInput.match(/KILL-RESTART-PROMPT/g)).toHaveLength(1);
      await transport.waitForNoOutbound({ sinceIndex });
      // This fixture normally waits for three restarts; stop this test's resumed run.
      expect(await gateway.call("chat.abort", { sessionKey: key })).toMatchObject({
        ok: true,
        aborted: true,
      });
      await poll(async () => {
        const listed = await gateway.call("sessions.list", { agentId: "qa" });
        const idle = expect.objectContaining({ key, hasActiveRun: false });
        return isRecord(listed) &&
          Array.isArray(listed.sessions) &&
          listed.sessions.some((row) => idle.asymmetricMatch(row))
          ? true
          : undefined;
      }, 30_000);
      expect(
        (await readTranscript({ afterEventCursor: pending.transcript.eventCursor }))
          .userMessageCount,
      ).toBe(1);
    }
    const freshPrompt = "repeated request queued reply gateway qa check";
    const second = await send(freshPrompt);
    const reply = await transport.waitForOutbound({
      conversation,
      sinceIndex,
      textIncludes: QA_REPEATED_REQUEST_QUEUED_REPLY_MARKER,
      timeoutMs: 180_000,
    });
    expect(reply).toMatchObject({ replyToId: second.id, accountId: transport.accountId });
    const settled = await poll(async () => {
      const entry = await readEntry();
      return entry?.status === "done" ? entry : undefined;
    }, 30_000);
    expect(settled.sessionId).toBe(pending.entry.sessionId);
    if (!recoverable) {
      expect((await requestsAfterCrash()).map((request) => request.prompt)).toEqual([
        expect.stringContaining(freshPrompt),
      ]);
    }
  },
  240_000,
);
