import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../../../test/helpers/fixture-receipts.js";
import { waitForFixtureFile } from "../../../test/helpers/process-wait.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { requireAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import type { ModelCompatConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { projectInFlightRunSnapshot } from "../../gateway/chat-inflight-snapshot.js";
import { createAgentEventTestHarness } from "../../gateway/server-chat.agent-events.test-harness.js";
import { subscribeAgentEvents } from "../../gateway/server-chat.agent-events.test-helpers.js";
import {
  consumeSubagentCompletionToolHandoff,
  registerSubagentCompletionToolHandoff,
} from "../../gateway/subagent-completion-tool-handoff.js";
import type { AgentEventPayload } from "../../infra/agent-events.js";
import { upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import {
  appendSessionTranscriptMessageByIdentityStrict,
  readVisibleSessionTranscriptMessageEntries,
} from "../../plugin-sdk/session-transcript-runtime.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptRunId,
} from "../../sessions/transcript-events.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import {
  abortEmbeddedAgentRun,
  isEmbeddedAgentRunHandleActive,
} from "../embedded-agent-runner/runs.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { buildAgentRuntimePlan } from "../runtime-plan/build.js";
import {
  attemptFor,
  nativeFixtureAgents,
  registerNative,
  useNativeProcessFixture,
} from "./acp-native-process.test-support.js";
import { AgentHarnessPreflightError } from "./errors.js";
import {
  describeAgentHarnessToolPolicyBlock,
  prepareAgentHarnessNativeToolPolicies,
  preparePluginHarnessToolPolicies,
} from "./execution-environment.js";
import * as loopback from "./host-tool-loopback.js";
import { getRegisteredAgentHarness } from "./registry.js";
import { runAgentHarnessAttempt } from "./selection.js";
import { assertPluginHarnessConversationToolPolicySupport } from "./support.js";

useNativeProcessFixture();

let receipts: FixtureReceiptChannel;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await receipts.close();
});

async function withNativeAttempt(
  body: (fixture: {
    state: OpenClawTestState;
    config: OpenClawConfig;
    native: Awaited<ReturnType<typeof registerNative>>;
    attempt: Awaited<ReturnType<typeof attemptFor>>;
  }) => Promise<void>,
  overrides: OpenClawConfig = {},
  peer: Parameters<typeof registerNative>[3] = {},
  agent = "opencode",
) {
  const env = { OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1" };
  await withOpenClawTestState({ label: "acp-native-execution", env }, async (state) => {
    const config = {
      ...overrides,
      session: { store: path.join(state.sessionsDir(), "sessions.json") },
    };
    const native = await registerNative(state, config, "owner-agent.mjs", peer);
    const attempt = await attemptFor(state, config, agent, "full");
    try {
      await body({ state, config, native, attempt });
    } finally {
      attempt.close();
      await native.service.stop?.(native.context);
    }
  });
}

async function fixtureEnteredBeforeSettlement(
  directory: string,
  control: string,
  completion: Promise<unknown>,
  signal: AbortSignal,
  expected = "",
): Promise<void> {
  const filename = path.join(directory, `${control}-entered`);
  const checkSettlement = (status: "exited" | "failed", cause?: unknown) => {
    const value = existsSync(filename) ? readFileSync(filename, "utf8") : "";
    if (!value || (expected && value !== expected)) {
      throw new Error(`Child ${status} before writing ${filename}`, { cause });
    }
  };
  await withinTest(
    Promise.race([
      receipts.waitFor(filename, expected),
      completion.then(
        () => checkSettlement("exited"),
        (error: unknown) => checkSettlement("failed", error),
      ),
    ]),
    signal,
  );
}

type PeerState = { history: string[]; currentModelId: string; modelChanges: string[] };
async function peerStates(directory: string): Promise<PeerState[]> {
  const names = (await fs.readdir(directory)).filter((name) => name.endsWith(".json"));
  return Promise.all(
    names.map(async (name) => JSON.parse(await fs.readFile(path.join(directory, name), "utf8"))),
  );
}

it.each(["automations", "group:automation"])(
  "checks owner and owner-spawned ACP turns against native capabilities for %s",
  async (deny) => {
    await withNativeAttempt(
      async ({ attempt }) => {
        const child = "agent:main:dashboard:owner-spawn";
        await upsertSessionEntry({
          storePath: attempt.target.storePath,
          sessionKey: child,
          entry: {
            sessionId: "owner-spawn",
            updatedAt: Date.now(),
            createdVia: "spawn",
            spawnedBy: attempt.target.sessionKey,
            spawnDepth: 1,
            inheritedToolPolicyVersion: 1,
          },
        });
        for (const provider of ["acp-opencode", "acp-qoder"]) {
          const harness = getRegisteredAgentHarness(provider)?.harness;
          assert(harness);
          for (const sessionKey of [attempt.target.sessionKey, child]) {
            const policies = await prepareAgentHarnessNativeToolPolicies(
              {
                ...attempt.input,
                provider,
                senderIsOwner: true,
                sessionKey,
                sessionId: sessionKey === child ? "owner-spawn" : attempt.target.sessionId,
              },
              harness,
            );
            expect(policies.requesterIsSubagent).toBe(sessionKey === child);
            const preflight = () =>
              assertPluginHarnessConversationToolPolicySupport(
                harness,
                policies.toolPolicyRestricted,
                () => describeAgentHarnessToolPolicyBlock(policies, harness),
              );
            if (provider === "acp-opencode") {
              expect(preflight).not.toThrow();
              expect(policies.safeDeniedToolNames).toContain("automations");
            } else {
              expect(preflight).toThrow("cannot block `automations`");
              expect(policies.safeDeniedToolNames).not.toContain("automations");
            }
          }
        }
      },
      { tools: { deny: [deny] } },
    );
  },
  60000,
);

it("names the first unsafe denial after hosted tools with an unspecified sender", async () => {
  await withNativeAttempt(
    async ({ attempt }) => {
      const harness = getRegisteredAgentHarness("acp-opencode")?.harness;
      assert(harness);
      const policies = await prepareAgentHarnessNativeToolPolicies(
        {
          ...attempt.input,
          conversationToolPolicy: { deny: [" Cron ", "dashboard"] },
        },
        harness,
      );
      expect(() =>
        assertPluginHarnessConversationToolPolicySupport(
          harness,
          policies.toolPolicyRestricted,
          () => describeAgentHarnessToolPolicyBlock(policies, harness),
        ),
      ).toThrow("cannot block `unknown_tool`");
      expect(policies.safeDeniedToolNames).toEqual(["automations", "dashboard"]);
    },
    { tools: { deny: ["unknown_tool"] } },
  );
});

it("rejects an explicitly safe alias that collides with a native tool", async () => {
  await withNativeAttempt(
    async ({ attempt }) => {
      const harness = getRegisteredAgentHarness("acp-qoder")?.harness;
      assert(harness);
      const policies = await preparePluginHarnessToolPolicies(
        attempt.input,
        [" Cron "],
        harness.conversationToolPolicyNativeTools,
      );
      expect(() =>
        assertPluginHarnessConversationToolPolicySupport(
          harness,
          policies.toolPolicyRestricted,
          () => describeAgentHarnessToolPolicyBlock(policies, harness),
        ),
      ).toThrow("cannot block `automations`");
      expect(policies.safeDeniedToolNames).toEqual([]);
    },
    { tools: { deny: ["automations"] } },
    {},
    "qoder",
  );
});

it.each(["opencode", "qoder"])(
  "enforces a non-owner announce's automations deny on %s",
  async (agent) => {
    await withNativeAttempt(
      async ({ attempt, native }) => {
        const { input, target } = attempt;
        const sourceSessionKey = "agent:main:subagent:completed";
        await upsertSessionEntry({
          storePath: target.storePath,
          sessionKey: sourceSessionKey,
          entry: {
            sessionId: "completed",
            updatedAt: Date.now(),
            spawnedBy: target.sessionKey,
            spawnDepth: 1,
            inheritedToolPolicyVersion: 1,
            inheritedToolDeny: ["automations"],
          },
        });
        const handoff = {
          sourceSessionKey,
          targetSessionKey: target.sessionKey,
          targetSessionId: target.sessionId,
          idempotencyKey: input.runId,
          sourceTool: "subagent_announce",
        };
        const opened = vi.spyOn(loopback, "openHarnessToolLoopback");
        const run = runAgentHarnessAttempt({
          ...input,
          senderIsOwner: false,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey,
            sourceTool: handoff.sourceTool,
          },
          trustedInternalHandoff: consumeSubagentCompletionToolHandoff({
            ...handoff,
            handoffId: registerSubagentCompletionToolHandoff(handoff),
            provider: input.provider,
            model: input.modelId,
          }),
        });
        if (agent === "qoder") {
          await expect(run).rejects.toBeInstanceOf(AgentHarnessPreflightError);
          await expect(run).rejects.toThrow("Qoder cannot block `automations`");
          expect(await peerStates(native.peerDirectory)).toEqual([]);
          return;
        }
        expect((await run).terminal.kind).toBe("ok");
        const bridge = await opened.mock.results[0]?.value;
        expect(bridge?.toolNames).not.toContain("automations");
        expect(bridge?.toolNames).toContain("dashboard");
      },
      { tools: { toolSearch: false } },
      { httpMcp: true },
      agent,
    );
  },
  60000,
);

it.each([
  ["opencode", "OpenCode", "ls", { tools: { profile: "messaging" } }],
  ["grok-build", "Grok Build", "pdf", { tools: { profile: "coding" } }],
  [
    "qoder",
    "Qoder",
    "automations",
    {
      tools: {
        profile: "messaging",
        alsoAllow: ["group:fs", "group:runtime", "group:web", "group:media"],
      },
    },
  ],
] satisfies Array<[string, string, string, OpenClawConfig]>)(
  "rejects %s's restricted native capabilities before effects",
  async (agent, label, tool, config) => {
    await withNativeAttempt(
      async ({ native, attempt }) => {
        const run = runAgentHarnessAttempt(attempt.input);
        const text = `${label} cannot block \`${tool}\`, which this chat's tool policy denies. Use the embedded runtime or allow \`${tool}\`.`;
        await expect(run).rejects.toBeInstanceOf(AgentHarnessPreflightError);
        await expect(run).rejects.toMatchObject({ message: text, userMessage: text });
        expect(await peerStates(native.peerDirectory)).toEqual([]);
        expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toEqual([]);
      },
      config,
      {},
      agent,
    );
  },
  60000,
);

it.each([
  ["a coding profile", { tools: { profile: "coding" } }],
  ...[
    "ls",
    "read",
    "write",
    "edit",
    "exec",
    "process",
    "browser",
    "web_fetch",
    "web_search",
    "sessions_spawn",
    "sessions_send",
    "sessions_list",
    "subagents",
    "skills_read",
    "view_image",
    "ask_user",
    "automations",
    "image_generate",
  ].map((tool): [string, OpenClawConfig] => [`a deny of ${tool}`, { tools: { deny: [tool] } }]),
] satisfies Array<[string, OpenClawConfig]>)(
  "admits Antigravity under %s only in a contained session",
  async (_label, config) => {
    await withNativeAttempt(
      async ({ native, attempt }) => {
        const outcome = await runAgentHarnessAttempt(attempt.input);
        assert(outcome.terminal.kind === "failed");
        expect(outcome.terminal.error).toMatchObject({
          userMessage: expect.stringContaining(
            "Google Antigravity could not start a contained session for this restricted turn",
          ),
        });
        expect(await peerStates(native.peerDirectory)).toEqual([]);
        expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toEqual([]);
      },
      config,
      {},
      "antigravity",
    );
  },
  60000,
);

it.each([
  ["kilocode", { tools: { profile: "coding", alsoAllow: ["message"] } }],
  ["grok-build", { tools: { profile: "coding", alsoAllow: ["pdf"] } }],
  ["qoder", { tools: { profile: "full" } }],
  ["antigravity", { tools: { profile: "full" } }],
] satisfies Array<[string, OpenClawConfig]>)(
  "admits %s's allowed native capabilities and commits its transcript",
  async (agent, config) => {
    await withNativeAttempt(
      async ({ native, attempt }) => {
        await appendSessionTranscriptMessageByIdentityStrict({
          ...attempt.target,
          message: { role: "user", content: "Earlier conversation", timestamp: Date.now() },
        });
        attempt.input.currentInboundContext = { text: "Channel context", promptJoiner: "\n" };
        attempt.input.extraSystemPrompt = "Fixture developer overlay.";
        const cwd = await fs.mkdtemp(path.join(attempt.input.workspaceDir, "task-"));
        attempt.input.cwd = cwd;
        const outcome = await runAgentHarnessAttempt(attempt.input);
        expect(outcome.terminal).toMatchObject({ kind: "ok" });
        const records = await peerStates(native.peerDirectory);
        expect(records).toMatchObject([
          { cwd, currentModelId: "selected", history: [expect.any(String)] },
        ]);
        const prompt = records[0]?.history[0];
        assert(prompt);
        expect(
          prompt.split(/\n\n(?=Conversation context before this turn:\n|Current turn:\n)/u),
        ).toEqual([
          expect.stringMatching(/^Conversation instructions:\n.*Fixture developer overlay\.$/su),
          expect.stringMatching(
            /^Conversation context before this turn:\n.*Earlier conversation.*$/u,
          ),
          "Current turn:\nChannel context\nRecord the requested native effect.",
        ]);
        expect(outcome.assistantTexts).toEqual([
          expect.stringContaining("Record the requested native effect."),
        ]);
        const transcript = await readVisibleSessionTranscriptMessageEntries(attempt.target);
        expect(transcript.map((row) => row.role)).toEqual(["user", "user", "assistant"]);
        const assistant = transcript.find((row) => row.role === "assistant");
        expect(assistant?.message).toEqual(outcome.currentAttemptAssistant);
        expect(assistant?.idempotencyKey).toBe(outcome.assistantTranscriptIdempotencyKey);
        expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toHaveLength(1);
      },
      config,
      {},
      agent,
    );
  },
  60000,
);

it("restores Antigravity's catalog effort after clearing an explicit level", async () => {
  await withNativeAttempt(
    async ({ state, config, attempt }) => {
      const compat: ModelCompatConfig = {
        thinkingLevels: ["low", "high"],
        defaultThinkingLevel: "high",
      };
      const model = { ...attempt.input.model, reasoning: true, compat };
      const first = await runAgentHarnessAttempt({
        ...attempt.input,
        model,
        thinkLevel: "low",
        requestedThinkLevel: "low",
      });
      expect(first.terminal.kind).toBe("ok");
      const firstReply: { sessionId: string } = JSON.parse(first.assistantTexts.join(""));
      expect(firstReply).toMatchObject({ sessionId: expect.any(String), effort: "low" });

      const next = await attemptFor(state, config, "antigravity", "full");
      try {
        const second = await runAgentHarnessAttempt({ ...next.input, model });
        expect(second.terminal.kind).toBe("ok");
        expect(JSON.parse(second.assistantTexts.join(""))).toMatchObject({
          sessionId: firstReply.sessionId,
          effort: "high",
        });
      } finally {
        next.close();
      }
    },
    { tools: { profile: "full" } },
    {},
    "antigravity",
  );
}, 60000);

it.each(
  nativeFixtureAgents.flatMap((agent) => [false, true].map((automatic) => ({ agent, automatic }))),
)(
  "delivers the selected common profile through the fake $agent ACP peer (main auto=$automatic)",
  async ({ agent, automatic }) => {
    await withNativeAttempt(
      async ({ state, config, native, attempt }) => {
        const selected = prepareCandidateModelProfile({
          config,
          agentId: attempt.input.agentId,
          provider: attempt.input.provider,
          modelId: attempt.input.modelId,
          wireModelId: attempt.input.model.id,
          runtime: `acp-${agent}`,
        });
        expect(attempt.input.agentId).toBe("main");
        expect(selected.modelProfile.resolved.profileId).toBe(
          automatic ? "openclaw/base" : "openclaw/gpt-5",
        );
        attempt.input.runtimePlan = buildAgentRuntimePlan({
          config,
          agentId: attempt.input.agentId,
          provider: attempt.input.provider,
          modelId: attempt.input.modelId,
          model: attempt.input.model,
          harnessRuntime: `acp-${agent}`,
          workspaceDir: state.workspaceDir,
          preparedModelProfile: selected,
        });
        expect(attempt.input.runtimePlan.modelProfile).toBe(selected.modelProfile);
        await appendSessionTranscriptMessageByIdentityStrict({
          ...attempt.target,
          message: { role: "user", content: "Earlier conversation", timestamp: Date.now() },
        });
        attempt.input.currentInboundContext = { text: "Channel context", promptJoiner: "\n" };
        attempt.input.extraSystemPrompt = "Caller instructions stay.";
        const outcome = await runAgentHarnessAttempt(attempt.input);
        expect(outcome.terminal).toMatchObject({ kind: "ok" });
        const records = await peerStates(native.peerDirectory);
        expect(records).toMatchObject([
          { currentModelId: "selected", history: [expect.any(String)] },
        ]);
        const prompt = records[0]?.history[0];
        assert(prompt);
        const sections = prompt.split(
          /\n\n(?=Conversation context before this turn:\n|Current turn:\n)/u,
        );
        expect(sections).toHaveLength(3);
        expect(sections[0]?.split("Caller instructions stay.")).toHaveLength(2);
        if (automatic) {
          expect(sections[0]).not.toContain("<persona_latch>");
          expect(sections[0]).not.toContain("Warm, collaborative, quietly supportive teammate.");
        } else {
          expect(sections[0]?.split("<persona_latch>")).toHaveLength(2);
          expect(
            sections[0]?.split("Warm, collaborative, quietly supportive teammate."),
          ).toHaveLength(2);
        }
        expect(sections[1]).toMatch(
          /^Conversation context before this turn:\n.*Earlier conversation.*$/u,
        );
        expect(sections[2]).toBe(
          "Current turn:\nChannel context\nRecord the requested native effect.",
        );
        expect(outcome.assistantTexts).toEqual([
          expect.stringContaining("Record the requested native effect."),
        ]);
        const transcript = await readVisibleSessionTranscriptMessageEntries(attempt.target);
        expect(transcript.map((row) => row.role)).toEqual(["user", "user", "assistant"]);
        const assistant = transcript.find((row) => row.role === "assistant");
        expect(assistant?.message).toEqual(outcome.currentAttemptAssistant);
        expect(assistant?.idempotencyKey).toBe(outcome.assistantTranscriptIdempotencyKey);
        expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toHaveLength(1);

        // A second admitted turn reuses the native session, not its previous prompt envelope.
        const second = await attemptFor(state, config, agent, "full");
        try {
          second.input.runtimePlan = attempt.input.runtimePlan;
          second.input.extraSystemPrompt = "Caller instructions stay.";
          expect(second.input.provider).toBe(attempt.input.provider);
          expect(second.input.modelId).toBe(attempt.input.modelId);
          expect((await runAgentHarnessAttempt(second.input)).terminal).toMatchObject({
            kind: "ok",
          });
          const reused = await peerStates(native.peerDirectory);
          expect(reused).toHaveLength(1);
          expect(reused[0]?.currentModelId).toBe("selected");
          expect(reused[0]?.modelChanges).toEqual(records[0]?.modelChanges);
          expect(reused[0]?.history).toHaveLength(2);
          const followup = reused[0]?.history[1];
          assert(followup);
          expect(followup.split("Caller instructions stay.")).toHaveLength(2);
          expect(followup.split("<persona_latch>")).toHaveLength(automatic ? 1 : 2);
          expect(followup.indexOf("Caller instructions stay.")).toBeLessThan(
            followup.indexOf("Current turn:\n"),
          );
          expect(followup.split("Record the requested native effect.")).toHaveLength(2);
          expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toHaveLength(1);
        } finally {
          second.close();
        }
      },
      {
        agents: {
          defaults: { modelProfile: "openclaw/gpt-5" },
          entries: { main: { modelProfile: automatic ? "auto" : undefined } },
        },
        // Vibe is opt-in. Exercise the same Models setting as an enabled installation.
        plugins: { entries: { acpx: { config: { nativeAgents: { vibe: true } } } } },
        tools: { profile: "full" },
      },
      {},
      agent,
    );
  },
  60000,
);

it.for(["complete", "revoke"] as const)(
  "publishes native assistant progress before final response and fences late output: %s",
  { timeout: 60000 },
  async (completion, { signal }) => {
    await withNativeAttempt(
      async ({ native, attempt }) => {
        const updates: AgentEventPayload[] = [];
        const gateway = createAgentEventTestHarness();
        gateway.register(attempt.input.runId, attempt.target.sessionKey, attempt.input.runId);
        const snapshot = () => {
          gateway.chatRunState.flushPendingText(attempt.input.runId);
          return projectInFlightRunSnapshot({
            chatRunState: gateway.chatRunState,
            runId: attempt.input.runId,
          }).text;
        };
        const committedSnapshots: string[] = [];
        const unsubscribeTranscript = onInternalSessionTranscriptUpdate((event) => {
          if (readSessionTranscriptRunId(event.message) === attempt.input.runId) {
            gateway.handler.retireTranscript(event);
            committedSnapshots.push(snapshot());
          }
        });
        const unsubscribe = subscribeAgentEvents(async (event) => {
          if (event.runId === attempt.input.runId) {
            await gateway.handler(event);
            if (event.stream === "assistant") {
              updates.push(event);
            }
          }
        });
        let finished = false;
        const run = runAgentHarnessAttempt(attempt.input).finally(() => {
          finished = true;
        });
        void run.catch(() => {});
        try {
          await fixtureEnteredBeforeSettlement(native.peerDirectory, "prompt-reply", run, signal);
          await expect.poll(() => updates.at(-1)?.data.text).toBe("First chunk");
          expect(finished).toBe(false);
          expect(updates[0]?.sessionKey).toBe(attempt.target.sessionKey);
          expect(snapshot()).toBe("First chunk");
          if (completion === "revoke") {
            attempt.close();
          }
          await fs.writeFile(path.join(native.peerDirectory, "prompt-reply-release"), "release");
          const result = await run;
          await unsubscribe.drain();
          expect(result.terminal.kind).toBe(completion === "complete" ? "ok" : "failed");
          expect(updates.map((event) => event.data.delta)).toEqual(
            completion === "complete" ? ["First chunk", " second chunk"] : ["First chunk"],
          );
          if (completion === "complete") {
            const transcript = await readVisibleSessionTranscriptMessageEntries(attempt.target);
            const assistant = transcript.find((row) => row.role === "assistant");
            expect(assistant?.idempotencyKey).toBe(result.assistantTranscriptIdempotencyKey);
            expect(updates.map((event) => event.data.itemId)).toEqual([
              assistant?.idempotencyKey,
              assistant?.idempotencyKey,
            ]);
            expect(committedSnapshots).toEqual([""]);
          } else {
            expect(committedSnapshots).toEqual([]);
          }
        } finally {
          await fs.writeFile(path.join(native.peerDirectory, "prompt-reply-release"), "release");
          await Promise.allSettled([run]);
          await unsubscribe();
          unsubscribeTranscript();
          await gateway.handler.dispose();
          gateway.chatRunState.clear();
        }
      },
      {},
      { holdPromptReply: true, receiptEndpoint: receipts.endpoint },
    );
  },
);

it.for(["stop", "timeout"] as const)(
  "releases a stopped native prompt that never answers after streaming: %s",
  { timeout: 60000 },
  async (cause, { signal }) => {
    await withNativeAttempt(
      async ({ state, config, native, attempt }) => {
        const release = path.join(native.peerDirectory, "prompt-reply-release");
        const output = createDeferred();
        attempt.input.onPartialReply = async ({ text }) => {
          if (text === "First chunk") {
            output.resolve();
          }
        };
        attempt.input.timeoutMs = 123_456;
        const timers = vi.spyOn(globalThis, "setTimeout");
        const run = runAgentHarnessAttempt(attempt.input);
        try {
          await withinTest(
            awaitGateBeforeSettlement(output.promise, run, "missing child output"),
            signal,
          );
          expect(isEmbeddedAgentRunHandleActive(attempt.input.sessionId)).toBe(true);
          const cancelReceipt = path.join(native.peerDirectory, "cancelled");
          const beforeAbort = timers.mock.calls.length;
          if (cause === "stop") {
            expect(abortEmbeddedAgentRun(attempt.input.sessionId)).toBe(true);
          } else {
            const expire = timers.mock.calls.find(([, ms]) => ms === attempt.input.timeoutMs)?.[0];
            assert(typeof expire === "function", "Attempt deadline was not armed");
            expire();
          }
          await withinTest(receipts.waitFor(cancelReceipt, "received"), signal);
          const deadline = timers.mock.calls
            .slice(beforeAbort)
            .find(([, ms]) => ms === 10_000)?.[0];
          assert(typeof deadline === "function", "Native cancellation deadline was not armed");
          deadline();
          const result = await withinTest(run, signal);
          expect(result.terminal.kind).toBe(cause === "stop" ? "aborted" : "timeout");
          expect(isEmbeddedAgentRunHandleActive(attempt.input.sessionId)).toBe(false);
          await withinTest(receipts.waitForExit(cancelReceipt), signal);
        } finally {
          timers.mockRestore();
          await fs.writeFile(release, "release");
          await Promise.allSettled([run]);
        }
        const next = await attemptFor(state, config, "opencode", "full");
        try {
          const result = await runAgentHarnessAttempt(next.input);
          expect(result.terminal.kind).toBe("ok");
          expect(result.assistantTexts).toEqual(["First chunk second chunk"]);
          expect(await peerStates(native.peerDirectory)).toMatchObject([
            { history: [expect.any(String), expect.any(String)] },
          ]);
        } finally {
          next.close();
        }
      },
      {},
      { holdPromptReply: true, receiptEndpoint: receipts.endpoint },
    );
  },
);

it.for([
  { operation: "model", kind: "revoke" },
  { operation: "model", kind: "active" },
  { operation: "prompt", kind: "revoke" },
] as const)(
  "preserves native $operation authority while a real control is queued: $kind",
  { timeout: 60000 },
  async ({ operation, kind }, { signal }) => {
    await withNativeAttempt(
      async ({ state, native, attempt }) => {
        let holdingControl: Promise<void> | undefined;
        let run: ReturnType<typeof runAgentHarnessAttempt> | undefined;
        try {
          await native.service.start(native.context);
          const runtime = requireAcpRuntimeBackend("acpx").runtime;
          assert(typeof runtime.getStatus === "function", "ACPX status control missing");
          assert(typeof runtime.setMode === "function", "ACPX mode control missing");
          const nativeTarget = {
            agentId: "main",
            sessionKey: `agent:main:harness:acp-opencode:${attempt.input.sessionId}`,
            agent: "opencode",
            cwd: state.workspaceDir,
            mode: "persistent" as const,
            bridgeSession: {
              agentId: "main",
              sessionKey: attempt.target.sessionKey,
              native: true,
            },
            model: operation === "model" ? "initial" : "selected",
            modelExplicit: true,
          };
          const handle = await runtime.ensureSession(nativeTarget);
          const getStatus = runtime.getStatus.bind(runtime);
          expect(await getStatus({ handle })).toMatchObject({
            models: { currentModelId: nativeTarget.model },
          });
          const before = await peerStates(native.peerDirectory);
          holdingControl = runtime.setMode({ handle, mode: "review" });
          void holdingControl.catch(() => {});
          await fixtureEnteredBeforeSettlement(
            native.peerDirectory,
            "mode-control",
            holdingControl,
            signal,
            "review",
          );
          const require = createRequire(
            new URL("../../../extensions/acpx/package.json", import.meta.url),
          );
          const upstream: typeof import("acpx/runtime") = await import(
            pathToFileURL(require.resolve("acpx/runtime")).href
          );
          const upstreamEntered = createDeferred();
          const method = operation === "model" ? "setModel" : "startTurn";
          const originalOperation = upstream.AcpxRuntime.prototype[method];
          const upstreamOperation = vi
            .spyOn(upstream.AcpxRuntime.prototype, method)
            .mockImplementation(
              new Proxy(originalOperation, {
                apply(target, receiver, args) {
                  upstreamEntered.resolve();
                  return Reflect.apply(target, receiver, args);
                },
              }),
            );
          run = runAgentHarnessAttempt(attempt.input);
          void run.catch(() => {});
          await withinTest(
            awaitGateBeforeSettlement(
              upstreamEntered.promise,
              run,
              `Attempt ended before native ${operation} boundary`,
            ),
            signal,
          );
          expect(upstreamOperation).toHaveBeenCalledOnce();
          if (kind === "revoke") {
            attempt.close();
          }
          await fs.writeFile(path.join(native.peerDirectory, "mode-control-release"), "release");
          await holdingControl;
          const outcome = await run;
          const records = await peerStates(native.peerDirectory);
          const effects = await fs.readdir(path.join(native.peerDirectory, "effects"));
          const persisted = await getStatus({ handle });
          const active = kind === "active";
          const model = active ? "selected" : nativeTarget.model;
          expect.soft(outcome?.terminal.kind).toBe(active ? "ok" : "failed");
          expect.soft(persisted).toMatchObject({ models: { currentModelId: model } });
          expect.soft(records[0]).toMatchObject({
            currentModelId: model,
            modelChanges: active ? ["selected"] : before[0]?.modelChanges,
            history: active ? [expect.any(String)] : before[0]?.history,
          });
          expect.soft(effects).toEqual(active ? [expect.any(String)] : []);
        } finally {
          await fs.writeFile(path.join(native.peerDirectory, "mode-control-release"), "release");
          await Promise.allSettled([run, holdingControl]);
        }
      },
      {},
      { holdModeControl: true, receiptEndpoint: receipts.endpoint },
    );
  },
);

it.each(["cancel", "timeout", "revoke"] as const)(
  "preserves model authority during cold session initialization: %s",
  async (kind) => {
    await withNativeAttempt(
      async ({ native, attempt }) => {
        const controller = new AbortController();
        attempt.input.abortSignal = controller.signal;
        const timedOut = createDeferred();
        if (kind === "timeout") {
          attempt.input.timeoutMs = 3000;
          attempt.input.onAttemptTimeout = () => timedOut.resolve();
        }
        const run = runAgentHarnessAttempt(attempt.input);
        void run.catch(() => {});
        try {
          await waitForFixtureFile(path.join(native.peerDirectory, "session-new-entered"), run);
          const transcriptBeforeRelease = await readVisibleSessionTranscriptMessageEntries(
            attempt.target,
          );
          if (kind === "cancel") {
            controller.abort();
          } else if (kind === "revoke") {
            attempt.close();
          } else if (kind === "timeout") {
            await timedOut.promise;
          }
          await fs.writeFile(path.join(native.peerDirectory, "session-new-release"), "release");
          const outcome = await run;
          const records = await peerStates(native.peerDirectory);
          const effects = await fs.readdir(path.join(native.peerDirectory, "effects"));
          expect(records).toHaveLength(1);
          expect.soft(outcome?.terminal).toMatchObject({
            kind: kind === "cancel" ? "aborted" : kind === "revoke" ? "failed" : "timeout",
          });
          expect
            .soft(records[0])
            .toMatchObject({ currentModelId: "initial", modelChanges: [], history: [] });
          expect.soft(effects).toEqual([]);
          expect
            .soft(await readVisibleSessionTranscriptMessageEntries(attempt.target))
            .toEqual(transcriptBeforeRelease);
        } finally {
          await fs.writeFile(path.join(native.peerDirectory, "session-new-release"), "release");
          await Promise.allSettled([run]);
        }
      },
      {},
      { holdNewSession: true },
    );
  },
  60000,
);

it.each([
  {
    label: "sandbox with unrestricted tool names",
    config: {
      agents: { defaults: { sandbox: { mode: "all" as const } } },
      tools: { profile: "full" as const, sandbox: { tools: { allow: ["*"], deny: [] } } },
    },
    reason: "outside the sandbox",
  },
  {
    label: "configured node execution",
    config: { tools: { profile: "full" as const, exec: { host: "node" as const } } },
    reason: "remote execution",
  },
  {
    label: "workspace-only files",
    config: { tools: { profile: "full" as const, fs: { workspaceOnly: true } } },
    reason: "workspace-only",
  },
])(
  "rejects host-only ACP before native effects: $label",
  async ({ config: restrictions, reason }) => {
    await withNativeAttempt(async ({ native, attempt }) => {
      await expect(runAgentHarnessAttempt(attempt.input)).rejects.toThrow(reason);
      expect(await peerStates(native.peerDirectory)).toEqual([]);
      expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toEqual([]);
    }, restrictions);
  },
  60000,
);

it.each([
  { consent: "acp-opencode", mandatorySandbox: undefined, permitted: true },
  { consent: "acp-kilocode", mandatorySandbox: undefined, permitted: false },
  { consent: "acp-opencode", mandatorySandbox: "session", permitted: false },
  { consent: "acp-opencode", mandatorySandbox: "exec", permitted: false },
])(
  "uses exact native consent=$consent with mandatorySandbox=$mandatorySandbox",
  async ({ consent, mandatorySandbox, permitted }) => {
    await withNativeAttempt(
      async ({ config, native, attempt }) => {
        await upsertSessionEntry({
          ...attempt.target,
          entry: {
            sessionId: attempt.target.sessionId,
            updatedAt: Date.now(),
            agentRuntimeOverride: "acp-opencode",
            nativeRuntimeConsent: consent,
            permissionMode: "full",
            sandboxMode: "off",
            ...(mandatorySandbox === "session" ? { sandbox: "required" as const } : {}),
          },
        });
        if (permitted) {
          const result = await runAgentHarnessAttempt(attempt.input);
          expect(result.terminal.kind).toBe("ok");
          const effects = await fs.readdir(path.join(native.peerDirectory, "effects"));
          expect(effects).toHaveLength(1);
          expect(
            await fs.readFile(path.join(native.peerDirectory, "effects", effects[0]!), "utf8"),
          ).toContain("Record the requested native effect.");
          expect(config.tools?.deny).toEqual(["browser"]);
        } else {
          await expect(runAgentHarnessAttempt(attempt.input)).rejects.toThrow(
            mandatorySandbox ? "requires a sandbox" : "OpenCode cannot block `browser`",
          );
          expect(await fs.readdir(path.join(native.peerDirectory, "effects"))).toEqual([]);
        }
      },
      {
        tools: {
          profile: "full",
          deny: ["browser"],
          ...(mandatorySandbox === "exec" ? { exec: { host: "sandbox" as const } } : {}),
        },
      },
    );
  },
  60000,
);
