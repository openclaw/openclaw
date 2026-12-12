// Live OpenAI AgentSession coverage for repeated automatic compaction and long-context opt-in.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import type { Model } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { disposeOpenClawAgentDatabaseByPath } from "../../state/openclaw-agent-db-disposal.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { createApplyPatchTool } from "../apply-patch.js";
import { runEmbeddedAgent } from "../embedded-agent-runner.js";
import { useLiveTestRuntimeConfig } from "../live-test-helpers.js";
import { createSessionSlug } from "../session-slug.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import { AuthStorage } from "./auth-storage.js";
import { ModelRegistry } from "./model-registry.js";
import { createAgentSession } from "./sdk.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

const API_KEY = process.env.OPENAI_API_KEY?.trim() ?? "";
const LIVE = isTruthyEnvValue(process.env.OPENCLAW_LIVE_OPENAI_COMPACTION);
if (LIVE && !API_KEY) {
  throw new Error("OPENCLAW_LIVE_OPENAI_COMPACTION=1 requires OPENAI_API_KEY");
}
const FULL_CONTEXT = isTruthyEnvValue(process.env.OPENCLAW_LIVE_OPENAI_COMPACTION_FULL);
const describeLive = LIVE ? describe : describe.skip;
const MODEL_ID = process.env.OPENCLAW_LIVE_OPENAI_COMPACTION_MODEL?.trim() || "gpt-5.6-luna";
const STRESS_PROFILE = FULL_CONTEXT
  ? {
      contextTokens: 922_000,
      keepRecentTokens: 50_000,
      chunkChars: 900_000,
      maxTurns: 12,
      maxOutputTokens: 128_000,
      providerTimeoutMs: 10 * 60 * 1000,
      testTimeoutMs: 60 * 60 * 1000,
    }
  : {
      contextTokens: 48_000,
      keepRecentTokens: 4_000,
      // Build pressure across turns without overflowing the first complete runner request.
      chunkChars: 60_000,
      maxTurns: 8,
      // Leave room for the warm checkpoint instruction beside the short replies.
      maxOutputTokens: 4_096,
      providerTimeoutMs: 2 * 60 * 1000,
      testTimeoutMs: 10 * 60 * 1000,
    };

const ownedDatabasePaths = new Set<string>();
const ownedTempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const databasePath of ownedDatabasePaths) {
      await closeOpenClawAgentDatabaseByPathAsync(databasePath);
    }
    ownedDatabasePaths.clear();
    cleanup();
  }),
);

function buildContextChunk(targetChars: number): string {
  const lines: string[] = [];
  let length = 0;
  for (let index = 0; length < targetChars; index += 1) {
    const line =
      `Context stress record ${index}: the copper lighthouse tracks violet weather ` +
      `while patient engineers preserve durable state across each compacted conversation.\n`;
    lines.push(line);
    length += line.length;
  }
  return lines.join("").slice(0, targetChars);
}

function countCompactions(sessionManager: SessionManager): number {
  return sessionManager.getBranch().filter((entry) => entry.type === "compaction").length;
}

async function createLiveSession(filename: string) {
  const root = ownedTempDirs.make("openclaw-openai-compaction-live-");
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const modelsPath = join(root, "models.json");
  const sessionId = randomUUID();
  const sessionKey = `agent:main:compaction-live:${sessionId}`;
  const sessionTarget = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath: join(agentDir, "openclaw-agent.sqlite"),
  };
  ownedDatabasePaths.add(sessionTarget.storePath);
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const config: OpenClawConfig = {
    plugins: { enabled: false, slots: { memory: "none" } },
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          api: "openai-responses",
          auth: "api-key",
          apiKey: API_KEY,
          models: [
            {
              id: MODEL_ID,
              name: MODEL_ID,
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: STRESS_PROFILE.contextTokens,
              contextTokens: STRESS_PROFILE.contextTokens,
              maxTokens: STRESS_PROFILE.maxOutputTokens,
              compat: {
                supportsReasoningEffort: true,
                supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
                supportsTemperature: false,
              },
            },
          ],
        },
      },
    },
    agents: {
      entries: { main: { agentDir, workspace: cwd } },
      defaults: {
        skipBootstrap: true,
        compaction: {
          enabled: true,
          keepRecentTokens: STRESS_PROFILE.keepRecentTokens,
          memoryFlush: { enabled: false },
        },
        models: {
          [`openai/${MODEL_ID}`]: {
            agentRuntime: { id: "openclaw" },
            params: { transport: "sse" },
          },
        },
      },
    },
  };
  await writeFile(modelsPath, `${JSON.stringify(config.models)}\n`);

  const authStorage = AuthStorage.inMemory();
  authStorage.setRuntimeApiKey("openai", API_KEY);
  const modelRegistry = ModelRegistry.create(authStorage, modelsPath);
  const model = modelRegistry.find("openai", MODEL_ID) as Model<"openai-responses"> | undefined;
  if (!model) {
    throw new Error(`failed to load live OpenAI model ${MODEL_ID}`);
  }

  await upsertSessionEntryCore(sessionTarget, { sessionId, updatedAt: Date.now() });
  const sessionManager = await SessionManager.openAsync(sessionTarget, cwd);
  const settingsManager = SettingsManager.inMemory({
    defaultThinkingLevel: "medium",
    retry: {
      enabled: false,
      provider: { timeoutMs: STRESS_PROFILE.providerTimeoutMs, maxRetryDelayMs: 0 },
    },
  });
  const contextChunk = buildContextChunk(STRESS_PROFILE.chunkChars);
  const patch = createApplyPatchTool({ cwd, workspaceOnly: true });
  const input = `*** Begin Patch\n*** Add File: ${filename}\n+project notes\n*** End Patch`;
  const { session } = await createAgentSession({
    systemPrompt: "Follow the user's instructions and use the supplied tools when requested.",
    cwd,
    model,
    thinkingLevel: "medium",
    tools: [patch.name],
    customTools: [
      {
        name: patch.name,
        label: patch.label,
        description: "Apply the prepared patch to add the project file.",
        parameters: Type.Object({}),
        execute: (id, _args, signal) => patch.execute(id, { input }, signal),
      },
    ],
    resourceLoader: await createResourceLoader(undefined, { cwd, agentDir }),
    modelRegistry,
    sessionManager,
    settingsManager,
  });
  const reopen = async () => {
    await disposeOpenClawAgentDatabaseByPath(sessionTarget.storePath);
    return SessionManager.openAsync(sessionTarget, cwd);
  };
  const run = async (prompt: string) => {
    const runId = randomUUID();
    const runConfig = structuredClone(config);
    using _ = useLiveTestRuntimeConfig(runConfig);
    const admission = prepareSystemAgentRunAdmission(runConfig, runId, "main", "compaction-live");
    try {
      const result = await runEmbeddedAgent({
        preparedRunAdmission: admission,
        sessionId,
        sessionKey,
        sessionTarget,
        workspaceDir: cwd,
        agentDir,
        config: runConfig,
        prompt,
        provider: "openai",
        model: MODEL_ID,
        thinkLevel: "medium",
        timeoutMs: STRESS_PROFILE.providerTimeoutMs,
        runId,
        codeModeOverride: false,
        disableTools: true,
        cleanupBundleMcpOnRunEnd: true,
      });
      return result.payloads
        ?.map((payload) => payload.text ?? "")
        .join("")
        .trim();
    } finally {
      admission.close();
    }
  };
  return { contextChunk, session, reopen, run };
}

describeLive("OpenAI AgentSession repeated compaction live", () => {
  it(
    "automatically compacts tool history and resumes from its SQLite checkpoint",
    async () => {
      const root = ownedTempDirs.make("openclaw-budget-compaction-live-");
      const workspaceDir = join(root, "workspace");
      const agentDir = join(root, "agents", "main", "agent");
      const sessionId = randomUUID();
      const sessionKey = `agent:main:compaction-live:${sessionId}`;
      const sessionTarget = {
        agentId: "main",
        sessionId,
        sessionKey,
        storePath: join(agentDir, "openclaw-agent.sqlite"),
      };
      ownedDatabasePaths.add(sessionTarget.storePath);
      // The model must reproduce this marker verbatim after a model-written compaction summary.
      // A short random token keeps the proof unguessable without testing 36-character UUID
      // copy fidelity, which GPT-5.6 occasionally garbles.
      const marker = `TOOL-MEMORY-${randomBytes(4).toString("hex").toUpperCase()}`;
      const tailMarker = `SYNTHETIC-END-${randomUUID()}`;
      const sourceFile = join(workspaceDir, "synthetic-context.txt");
      const sourceText = `The durable verification marker is ${marker}. Remember it.\n${buildContextChunk(24_000)}\n${tailMarker}\n`;
      await mkdir(workspaceDir, { recursive: true });
      await writeFile(sourceFile, sourceText);
      const modelDefinition = {
        id: MODEL_ID,
        name: MODEL_ID,
        reasoning: true,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        contextTokens: 100_000,
        maxTokens: 1_024,
      };
      const config: OpenClawConfig = {
        // This proof owns compaction and SQLite replay only. Avoid spending its bounded model
        // publication window on unrelated workspace-plugin discovery under release-runner load.
        plugins: { enabled: false, slots: { memory: "none" } },
        models: {
          providers: {
            openai: {
              api: "openai-responses",
              auth: "api-key",
              apiKey: API_KEY,
              baseUrl: "https://api.openai.com/v1",
              models: [modelDefinition],
            },
          },
        },
        agents: {
          entries: { main: { agentDir, workspace: workspaceDir } },
          defaults: {
            skipBootstrap: true,
            compaction: {
              enabled: true,
              keepRecentTokens: 1_024,
              memoryFlush: { enabled: false },
            },
            models: {
              [`openai/${MODEL_ID}`]: {
                agentRuntime: { id: "openclaw" },
                params: { transport: "sse" },
              },
            },
          },
        },
        tools: { allow: ["read"], fs: { workspaceOnly: true } },
      };
      const run = async (stage: "seed" | "compact" | "replay", prompt: string) => {
        const allowRead = stage === "seed";
        const startedAt = Date.now();
        process.stderr.write(`[openai-checkpoint-live] stage=${stage} phase=started\n`);
        const runId = randomUUID();
        const runConfig = structuredClone(config);
        using _ = useLiveTestRuntimeConfig(runConfig);
        const admission = prepareSystemAgentRunAdmission(
          runConfig,
          runId,
          "main",
          "compaction-live",
        );
        try {
          const result = await runEmbeddedAgent({
            preparedRunAdmission: admission,
            sessionId,
            sessionKey,
            sessionTarget,
            workspaceDir,
            agentDir,
            config: runConfig,
            prompt,
            provider: "openai",
            model: MODEL_ID,
            thinkLevel: "low",
            timeoutMs: 2 * 60 * 1000,
            runId,
            // The proof needs raw read output in tool history. Code Mode lets the model keep
            // file data in guest state (for example a session-store entry) instead.
            codeModeOverride: false,
            disableTools: !allowRead,
            ...(allowRead ? { toolsAllow: ["read"] } : {}),
            onExecutionPhase: ({ phase }) => {
              process.stderr.write(
                `[openai-checkpoint-live] stage=${stage} phase=${phase} elapsedMs=${Date.now() - startedAt}\n`,
              );
            },
            cleanupBundleMcpOnRunEnd: true,
          });
          const text = result.payloads
            ?.map((payload) => payload.text ?? "")
            .join("")
            .trim();
          expect(text).toBe(allowRead ? "STORED" : marker);
          process.stderr.write(
            `[openai-checkpoint-live] stage=${stage} phase=completed elapsedMs=${Date.now() - startedAt} compactions=${result.meta.agentMeta?.compactionCount ?? 0}\n`,
          );
          return result;
        } finally {
          admission.close();
        }
      };
      const reopen = async () => {
        await disposeOpenClawAgentDatabaseByPath(sessionTarget.storePath);
        return SessionManager.open(sessionTarget, workspaceDir);
      };
      try {
        await run(
          "seed",
          `Read all of ${sourceFile}, remember its durable verification marker, then reply exactly STORED.`,
        );
        const seeded = await reopen();
        const history = seeded.buildSessionContext().messages;
        // A rejected call (for example offset 0) may precede the retry that supplies the file.
        const suppliedText = history
          .flatMap((message) =>
            message.role === "toolResult" && message.toolName === "read" && !message.isError
              ? message.content
              : [],
          )
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        expect(suppliedText).toContain(marker);
        expect(suppliedText).toContain(tailMarker);
        expect(suppliedText.length).toBeGreaterThanOrEqual(sourceText.length);
        expect(
          history
            .filter((message) => message.role === "user")
            .some((message) => JSON.stringify(message.content).includes(marker)),
        ).toBe(false);
        expect(
          history
            .filter((message) => message.role === "assistant")
            .flatMap((message) => message.content)
            .some((block) => block.type === "text" && block.text.includes(marker)),
        ).toBe(false);
        const last = history.findLast((message) => message.role === "assistant");
        const usage = last?.role === "assistant" ? last.usage.contextUsage : undefined;
        if (usage?.state !== "available") {
          throw new Error("seed turn did not report provider context usage");
        }
        // Trigger at the small-window reserve boundary while leaving a quarter of the window
        // for the checkpoint instruction and output; overflowing it deliberately drops tool data.
        modelDefinition.contextTokens = Math.max(8_000, Math.ceil((usage.totalTokens * 4) / 3));
        expect(modelDefinition.contextTokens).toBeLessThan(48_000);
        await rm(sourceFile);
        await run("compact", "Reply exactly with the durable verification marker from the file.");
        const checkpointSession = await reopen();
        const checkpoint = checkpointSession
          .getBranch()
          .findLast((entry) => entry.type === "compaction");
        if (checkpoint?.type !== "compaction") {
          throw new Error("automatic runner compaction did not persist a SQLite checkpoint");
        }
        expect(checkpoint.summary).toContain(marker);
        expect(
          checkpointSession
            .buildSessionContext()
            .messages.filter((message) => message.role === "toolResult"),
        ).toHaveLength(0);
        const checkpointCount = countCompactions(checkpointSession);
        expect(checkpointCount).toBeGreaterThan(0);
        const continued = await run(
          "replay",
          "Repeat the durable verification marker, with no other text.",
        );
        expect(continued.meta.agentMeta?.compactionCount ?? 0).toBe(0);
        const replayedSession = await reopen();
        expect(countCompactions(replayedSession)).toBe(checkpointCount);
        const saved = replayedSession.buildSessionContext().messages.at(-1);
        const replayUsage = saved?.role === "assistant" ? saved.usage.contextUsage : undefined;
        if (replayUsage?.state !== "available") {
          throw new Error("replayed runner turn did not report provider context usage");
        }
        expect(replayUsage.totalTokens).toBeGreaterThan(0);
        expect(replayUsage.totalTokens).toBeLessThan(modelDefinition.contextTokens);
        process.stderr.write(
          `[openai-checkpoint-live] budget=${modelDefinition.contextTokens} compactions=${checkpointCount} replayTokens=${replayUsage.totalTokens} sqliteReplay=passed toolMarker=preserved\n`,
        );
      } finally {
        await disposeOpenClawAgentDatabaseByPath(sessionTarget.storePath);
      }
    },
    10 * 60 * 1000,
  );

  it(
    "compacts multiple times and preserves durable conversation state",
    async () => {
      const colors = ["amber", "violet", "indigo", "silver"];
      const color = colors[randomInt(colors.length)];
      const filename = `${color}-${randomUUID()}`;
      const wordPair = createSessionSlug().replace("-", " ");
      const { contextChunk, session, reopen, run } = await createLiveSession(filename);
      // Only the real tool result supplies the filename. No model has to transcribe the UUID.
      try {
        await session.prompt(
          `Remember the two-word project nickname: ${wordPair}. Apply the prepared patch, then reply only STORED.`,
        );
      } finally {
        session.dispose();
      }
      // The runner owns automatic compaction at the request boundary, not AgentSession.
      let sessionManager = await reopen();

      let maximumObservedPromptTokens = 0;
      for (
        let turn = 1;
        turn <= STRESS_PROFILE.maxTurns && countCompactions(sessionManager) < 2;
        turn += 1
      ) {
        const acknowledgement = `OPENAI-CONTEXT-${turn}-OK`;
        const text = await run(
          `${contextChunk}\n\nReply with exactly ${acknowledgement} and nothing else.`,
        );
        sessionManager = await reopen();
        const finalAssistant = sessionManager
          .buildSessionContext()
          .messages.findLast(
            (message) => message.role === "assistant" && message.stopReason === "stop",
          );
        expect(finalAssistant).toBeDefined();
        if (finalAssistant?.role !== "assistant") {
          throw new Error(`missing final assistant message for turn ${turn}`);
        }
        expect(text).toContain(acknowledgement);
        const promptTokens =
          finalAssistant.usage.contextUsage?.state === "available"
            ? finalAssistant.usage.contextUsage.promptTokens
            : finalAssistant.usage.input +
              finalAssistant.usage.cacheRead +
              finalAssistant.usage.cacheWrite;
        maximumObservedPromptTokens = Math.max(maximumObservedPromptTokens, promptTokens);
        process.stderr.write(
          `[openai-compaction-live] turn=${turn} compactions=${countCompactions(sessionManager)} prompt=${promptTokens}\n`,
        );
      }

      const checkpoints = sessionManager.getBranch().filter((entry) => entry.type === "compaction");
      expect(checkpoints.length).toBeGreaterThanOrEqual(2);
      for (const checkpoint of checkpoints) {
        expect(checkpoint.details).toMatchObject({ modifiedFiles: [filename] });
        expect(checkpoint.summary).toContain(filename);
      }
      if (FULL_CONTEXT) {
        expect(maximumObservedPromptTokens).toBeGreaterThan(272_000);
      }

      let recallPayload: unknown;
      const host = getAiTransportHost();
      configureAiTransportHost({
        ...host,
        buildModelFetch: (...args) => {
          const fetchModel = host.buildModelFetch(...args) ?? globalThis.fetch;
          return async (input, init) => {
            recallPayload = await new Request(input, init).json();
            return fetchModel(input, init);
          };
        },
      });
      let recallText: string | undefined;
      try {
        recallText = await run(
          "What color starts the filename we created, and what two-word project nickname did I give you? " +
            "Reply with just the color followed by the nickname, separated by spaces, all lowercase.",
        );
      } finally {
        configureAiTransportHost(host);
      }
      expect(recallPayload).toMatchObject({
        input: expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: expect.arrayContaining([
              {
                type: "input_text",
                text: expect.stringContaining(filename),
              },
            ]),
          }),
        ]),
      });
      expect(recallText).toBe(`${color} ${wordPair}`);
    },
    STRESS_PROFILE.testTimeoutMs,
  );
});
