import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  onAgentEvent,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveAllowedModelRef } from "openclaw/plugin-sdk/agent-runtime";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import {
  createAgentHarnessHostCapabilitiesForTest,
  loadUserTurnTranscriptRecorderFactoryForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/sandbox";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAntigravityAccountHarness } from "./account-harness.js";
import type { AgySessionBinding } from "./bound-turn.js";
import { createAgyEnrollmentOwner } from "./managed-enrollment.js";
import { prepareManagedAgyPlacement } from "./managed-placement.js";
import { managedNativeAgent } from "./native-policy.js";

vi.mock("./managed-placement.js", async (original) => ({
  ...(await original<typeof import("./managed-placement.js")>()),
  prepareManagedAgyPlacement: vi.fn(),
}));

it.for([
  { context: "an ordinary webchat input", privateCompletion: false },
  { context: "a visible continuation", privateCompletion: false, continuation: true },
  { context: "a private continuation", privateCompletion: true, continuation: true },
  { context: "a child run", privateCompletion: false, spawnedBy: "agent:main:parent" },
  { context: "a Matrix follow-up on a persistent child", privateCompletion: false, matrix: true },
])(
  "streams $context and stores one authoritative reply",
  async ({ privateCompletion, spawnedBy, matrix, continuation }) => {
    vi.mocked(prepareManagedAgyPlacement).mockClear();
    const provider = "antigravity-native";
    const modelId = "fixture-model-high";
    const lowEffortModel = "fixture-model-low";
    const conversationId = "8c3857ae-d629-42c3-896c-b1254237101e";
    const workspace = await mkdtemp(join(resolvePreferredOpenClawTmpDir(), "openclaw-agy-reply-"));
    const target = {
      agentId: "main",
      sessionId: randomUUID(),
      sessionKey: matrix ? "agent:main:subagent:matrix-child" : "agent:main:antigravity-reply",
      storePath: join(workspace, "sessions.sqlite"),
    };
    const prompt = "Check the test result.";
    const runId = randomUUID();
    const stop = new AbortController();
    const authStorage = AuthStorage.inMemory();
    await upsertSessionEntry({
      ...target,
      entry: { sessionId: target.sessionId, updatedAt: Date.now() },
    });
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const recorder = createRecorder({
      input: { text: prompt, idempotencyKey: runId },
      target: { ...target, sessionEntry: undefined },
    });
    await recorder.persistApproved();
    const attempt = {
      ...target,
      runId,
      sessionTarget: target,
      workspaceDir: workspace,
      agentDir: workspace,
      sessionFile: join(workspace, "transcript.jsonl"),
      prompt,
      timeoutMs: 5000,
      thinkLevel: "low",
      provider,
      modelId,
      model: {
        id: modelId,
        name: "Fixture model",
        provider,
        api: "openai-responses",
        baseUrl: "http://127.0.0.1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 10_000,
        maxTokens: 1000,
      },
      authStorage,
      modelRegistry: ModelRegistry.inMemory(authStorage),
      authProfileStore: { version: 1, profiles: {} },
      userTurnTranscriptRecorder: recorder,
      ...(matrix
        ? { messageChannel: "matrix" }
        : spawnedBy
          ? { spawnedBy }
          : continuation
            ? { inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" } }
            : { messageChannel: "webchat" }),
      privateCompletion,
      abortSignal: stop.signal,
      disableTools: true,
      observeToolTerminal() {
        throw new Error("The deny-all fixture must not execute tools.");
      },
    } satisfies Omit<AgentHarnessAttemptParamsV2, "hostCapabilities">;
    const host = await createAgentHarnessHostCapabilitiesForTest({ attempt, pluginId: provider });
    const enrollment = createAgyEnrollmentOwner(() => ({
      lookup: async () => ({
        generation: randomUUID(),
        agentDir: workspace,
        models: [
          { id: modelId, label: "Fixture (High)" },
          { id: lowEffortModel, label: "Fixture (Low)" },
        ],
      }),
      observe: async () => {
        throw new Error("Unexpected enrollment observation");
      },
      compareAndApply: async () => {
        throw new Error("Unexpected enrollment write");
      },
    }));
    let binding: AgySessionBinding | undefined;
    const harness = createAntigravityAccountHarness(
      () => ({
        lookup: async () => binding,
        observe: async () => ({ value: binding, comparison: "fixture" }),
        compareAndApply: async (_key, _comparison, intent) => {
          if (intent.action !== "set") {
            throw new Error("Expected a new binding");
          }
          binding = intent.value;
          return { status: "applied" as const };
        },
        delete: async () => {
          binding = undefined;
          return true;
        },
      }),
      enrollment,
      resolveAllowedModelRef,
    );
    const socket = new Readable({ read() {} });
    const send = (frame: unknown) => socket.push(Buffer.from(JSON.stringify(frame) + "\n"));
    const step = (text_delta: string, state = "ACTIVE", step_type = "agent_response") =>
      send({
        event: "step_update",
        step_update: { conversation_id: conversationId, state, step_type, text_delta },
      });
    const sentPrompt = Promise.withResolvers<{ prompt: string; grant: string }>();
    vi.mocked(prepareManagedAgyPlacement).mockImplementationOnce((request) => {
      expect(request.model).toBe(lowEffortModel);
      const grant = request.bridge?.authorization.slice("Bearer ".length);
      if (!grant) {
        throw new Error("Expected the account turn bridge");
      }
      send({
        event: "init",
        conversation_id: conversationId,
        init: { model: lowEffortModel, agent: managedNativeAgent },
      });
      return {
        async open() {
          return {
            async consumeStdout(consume) {
              for await (const chunk of socket) {
                await consume(chunk);
              }
            },
            async writePrompt(promptText) {
              sentPrompt.resolve({ prompt: promptText, grant });
            },
            waitForSuccess: async () => true,
            cancel: () => socket.destroy(),
            async close() {
              socket.destroy();
            },
          };
        },
        async [Symbol.asyncDispose]() {},
      };
    });
    const events: Record<string, unknown>[] = [];
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const unsubscribe = onAgentEvent((event) => {
      if (event.runId === runId && event.stream === "assistant") {
        events.push(event.data);
        if (events.length === 1) {
          first.resolve();
        }
        if (events.length === 2) {
          second.resolve();
        }
      }
    });
    const admittedAttempt = { ...attempt, hostCapabilities: host.capabilities };
    await expect(
      harness.runAttempt({
        ...admittedAttempt,
        config: { agents: { defaults: { modelPolicy: { allow: [provider + "/" + modelId] } } } },
      }),
    ).rejects.toThrow(/effort is unavailable under this agent's model policy/);
    expect(prepareManagedAgyPlacement).not.toHaveBeenCalled();
    const run = harness.runAttempt(admittedAttempt);
    const earlyExit = run.then(() => {
      throw new Error("The held native turn settled unexpectedly");
    });
    void earlyExit.catch(() => {});
    onTestFinished(async () => {
      unsubscribe();
      stop.abort();
      await run.catch(() => {});
      host.close();
      await rm(workspace, { recursive: true, force: true });
    });
    const sent = await Promise.race([sentPrompt.promise, earlyExit]);
    expect(JSON.parse(sent.prompt)).toEqual({ event: "user", message: { content: prompt } });
    step("This tool metadata is not assistant text", "ACTIVE", "tool");
    step("Checking " + sent.grant.slice(0, 17));
    await Promise.race([first.promise, earlyExit]);
    const itemId = events[0]?.itemId;
    expect(itemId).toEqual(expect.any(String));
    expect(events[0]?.replaceable).toBe(true);
    expect(events[0]?.delta === "Checking ", "preview must withhold the grant prefix").toBe(true);
    step(sent.grant.slice(17, 42));
    step(sent.grant.slice(42) + ". Still working.", "DONE");
    await Promise.race([second.promise, earlyExit]);
    expect(events[1]?.itemId).toBe(itemId);
    expect(events[1]?.replaceable).toBe(true);
    expect(
      events[1]?.delta === "[redacted]. Still working.",
      "preview must mask the full grant",
    ).toBe(true);

    const final = "The check passed.";
    send({
      event: "result",
      result: { conversation_id: conversationId, status: "SUCCESS", response: final },
    });
    socket.push(null);
    await expect(run).resolves.toMatchObject({
      terminal: { kind: "ok" },
      assistantTexts: [final],
      assistantTranscriptOwned: true,
    });
    expect(events.slice(2)).toEqual([{ itemId, text: final, delta: "", replace: true }]);
    const transcript = await readSessionTranscriptEvents(target);
    expect(JSON.stringify(transcript).split(final)).toHaveLength(2);
    expect(transcript.at(-1)).toMatchObject({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: final }],
        ...(privateCompletion ? { display: false } : {}),
      },
    });
    if (!privateCompletion) {
      expect(transcript.at(-1)).not.toMatchObject({ message: { display: false } });
    }
  },
);
