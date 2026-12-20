import fs from "node:fs/promises";
import path from "node:path";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "./client.js";
import { watchCodexNativeCompactionCompletion } from "./compact-lifecycle.js";
import { readCodexThreadContextSnapshot } from "./event-projector-usage.js";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import {
  createParams,
  resetThreadLifecycleTestFixtures,
} from "./thread-lifecycle.test-fixtures.js";
import {
  listenForNativeResponses,
  nativeAppServerOptions,
  nativeProviderConfig,
  runNativeTurn,
  sendNativeResponse,
} from "./thread-native.test-support.js";
import { refreshCodexThreadPolicy } from "./thread-policy.js";
import { prepareCodexThreadPrompt, resolveCodexOpenClawBaseInstructions } from "./thread-prompt.js";
import { buildThreadResumeParams, buildThreadStartParams } from "./thread-requests.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

vi.unmock("node:child_process");

afterEach(() => {
  resetThreadLifecycleTestFixtures();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const compactPrompt = "Summarize the synthetic profile conversation.";
const compactSummary = "Synthetic profile summary.";

function inputTexts(body: JsonObject, role: "developer" | "user"): string[] {
  return Array.isArray(body.input)
    ? body.input.flatMap((item) =>
        isJsonObject(item) && item.role === role && Array.isArray(item.content)
          ? item.content.flatMap((part) =>
              isJsonObject(part) && part.type === "input_text" && typeof part.text === "string"
                ? [part.text]
                : [],
            )
          : [],
      )
    : [];
}

async function compactProfileThread(client: CodexAppServerClient, threadId: string) {
  const watch = watchCodexNativeCompactionCompletion({
    client,
    threadId,
    timeoutMs: 15_000,
    interruptGraceMs: 2_000,
    retireUnconfirmed: async () => client.close(),
  });
  watch.beginRequest();
  try {
    await client.request("thread/compact/start", { threadId }, { timeoutMs: 10_000 });
  } catch (error) {
    await watch.retireUnconfirmedRequest("Unconfirmed native profile compaction");
    throw error;
  }
  const result = await watch.completion;
  if (!result.completed) {
    throw new Error(result.reason);
  }
  if (!result.turnId || !result.itemId) {
    throw new Error("Missing native compaction identity");
  }
  return result.turnId;
}

it.for([
  { profileId: "openclaw/gpt-5", nativeFile: false },
  { profileId: "openclaw/gpt-5", nativeFile: true },
  { profileId: "openclaw/base", nativeFile: false },
])(
  "assembles $profileId with native file=$nativeFile through start, cold resume and compaction",
  { timeout: 75_000 },
  async ({ profileId, nativeFile }, context) => {
    const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
      context.onTestFinished(async () => {
        await closeOpenClawStateDatabaseAsync();
        cleanup();
      }),
    );
    const root = await fs.realpath(tempDirs.make("codex-profile-assembly-native-"));
    const native = await createCodexNativeTestState(root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", native.env.HOME);
    vi.stubEnv("CODEX_HOME", native.codexHome);
    const captures: { body: JsonObject; hasAuthorization: boolean }[] = [];
    const cacheReads = nativeFile ? [0, 6, 4, 3, 1] : [0, 6, 3, 1];
    const port = await listenForNativeResponses(context, (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!isJsonObject(body)) {
          response.writeHead(400).end();
          return;
        }
        const isCompact = inputTexts(body, "user").includes(compactPrompt);
        const cached = cacheReads[captures.length];
        if (cached === undefined) {
          response.writeHead(409).end();
          return;
        }
        captures.push({ body, hasAuthorization: request.headers.authorization !== undefined });
        sendNativeResponse(
          response,
          `profile-response-${captures.length}`,
          {
            type: "message",
            role: "assistant",
            id: `profile-answer-${captures.length}`,
            content: [
              {
                type: "output_text",
                text: isCompact ? compactSummary : "Synthetic profile answer.",
              },
            ],
          },
          cached,
        );
      });
    });
    const provider = "profile-assembly-fixture";
    const modelId = "gpt-5.6-luna";
    const fileInstructions = "Synthetic native file instructions take precedence.";
    const lowerInstructions = "Synthetic lower-priority native instructions.";
    const instructionFile = path.join(native.cwd, "model-instructions.md");
    if (nativeFile) {
      await fs.writeFile(instructionFile, fileInstructions);
    }
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      nativeProviderConfig(
        provider,
        port,
        [
          'sandbox_mode="read-only"',
          "allow_login_shell=false",
          "thread_unload_delay_secs=0",
          `compact_prompt=${JSON.stringify(compactPrompt)}`,
          ...(nativeFile
            ? [
                `model_instructions_file=${JSON.stringify(instructionFile)}`,
                `instructions=${JSON.stringify(lowerInstructions)}`,
              ]
            : []),
        ],
        ["shell_snapshot=false", "code_mode=false"],
      ),
    );
    const appServer = { ...nativeAppServerOptions(native), sandbox: "read-only" as const };
    const params = {
      ...createParams(path.join(root, "session.jsonl"), native.cwd, {
        agents: {
          defaults: { modelProfile: "openclaw/base" },
          entries: { main: { modelProfile: profileId } },
        },
      }),
      agentId: "main",
      agentDir: path.join(root, "agent"),
      provider,
      modelId,
      disableTools: true,
    };
    const prepared = prepareCodexThreadPrompt(params, { provider, modelId });
    expect(prepared.modelProfile?.resolved).toMatchObject({
      profileId,
      selection: { source: "agent-explicit" },
      context: { providerId: provider, canonicalModelId: modelId, runtime: "codex" },
    });
    const originalProfile = structuredClone(prepared.modelProfile?.resolved);
    const profileInstructions =
      prepared.modelProfile?.resolved.common?.behavior?.chat?.prompt?.instructions?.text;
    const hasGptProfile = profileId === "openclaw/gpt-5";
    if (hasGptProfile) {
      expect(profileInstructions).toContain("<persona_latch>");
    } else {
      expect(profileInstructions).toBeUndefined();
    }
    let threadId: string | undefined;
    let originalBase: string | undefined;
    let previousPolicy: string | undefined;
    const phases: ("start" | "resume" | "switch")[] = ["start", "resume"];
    if (nativeFile) {
      phases.push("switch");
    }
    const turnOptions = { timeoutMs: 10_000, completionTimeoutMs: 15_000 };
    for (const phase of phases) {
      const active =
        phase === "switch"
          ? {
              ...params,
              modelId: "gpt-4.1",
              config: { agents: { entries: { main: { modelProfile: "openclaw/base" } } } },
            }
          : params;
      const activeGpt = hasGptProfile && phase !== "switch";
      const activePrompt =
        phase === "switch"
          ? prepareCodexThreadPrompt(active, { provider, modelId: active.modelId })
          : prepared;
      if (phase === "switch") {
        expect(activePrompt.modelProfile?.resolved).toMatchObject({
          profileId: "openclaw/base",
          selection: { source: "agent-explicit" },
          context: { providerId: provider, canonicalModelId: active.modelId, runtime: "codex" },
        });
      }
      const client = await CodexAppServerClient.start(appServer.start);
      // Cold resume can repeat the previous usage. Compaction emits its own
      // response usage before estimating the rebuilt context with zero reads.
      const usage: {
        threadId: string;
        turnId: string;
        snapshot: ReturnType<typeof readCodexThreadContextSnapshot>;
      }[] = [];
      const removeUsage = client.addNotificationHandler(({ method, params: payload }) => {
        if (
          method === "thread/tokenUsage/updated" &&
          isJsonObject(payload) &&
          typeof payload.threadId === "string" &&
          typeof payload.turnId === "string"
        ) {
          usage.push({
            threadId: payload.threadId,
            turnId: payload.turnId,
            snapshot: readCodexThreadContextSnapshot(payload),
          });
        }
      });
      function expectReportedUsage(turnId: string, cachedInputTokens: number) {
        expect(usage).toContainEqual({
          threadId,
          turnId,
          snapshot: expect.objectContaining({
            inputTokens: 10,
            activeContextTokens: 12,
            cachedInputTokens,
          }),
        });
      }
      try {
        await client.initialize();
        expect(client.getRuntimeIdentity()?.serverVersion).toBe(CODEX_APP_SERVER_VERSION);
        const nativeConfig = await client.request("config/read", {
          includeLayers: true,
          cwd: native.cwd,
        });
        if (nativeFile) {
          expect(nativeConfig.config.model_instructions_file).toBe(instructionFile);
          expect(nativeConfig.config.instructions).toBe(lowerInstructions);
        }
        const developerInstructions = `Synthetic ${phase} developer policy.`;
        const options = {
          appServer,
          cwd: native.cwd,
          dynamicTools: [],
          nativeConfig,
          modelProvider: provider,
          hostSystemAgentActive: false,
          nativeCodeModeEnabled: false,
          preparedRuntimePrompt: activePrompt,
          developerInstructions,
          refreshableInstructions: `Refreshable guidance for ${phase}.`,
        };
        const openClawBase = resolveCodexOpenClawBaseInstructions(active, options);
        expect(openClawBase).toContain("## Codex Runtime");
        if (phase === "start") {
          originalBase = openClawBase;
        } else if (phase === "switch") {
          expect(openClawBase).not.toBe(originalBase);
        } else {
          expect(openClawBase).toBe(originalBase);
        }
        if (activeGpt) {
          expect(openClawBase).toContain(profileInstructions);
          expect(openClawBase).toContain("Warm, collaborative, quietly supportive teammate.");
        } else {
          expect(openClawBase).not.toContain("<persona_latch>");
          expect(openClawBase).not.toContain("Warm, collaborative, quietly supportive teammate.");
        }
        const request =
          phase === "start"
            ? await buildThreadStartParams(params, options)
            : await buildThreadResumeParams(active, {
                ...options,
                threadId: threadId!,
                preserveNativeModel: phase !== "switch",
              });
        expect(request.baseInstructions).toBe(nativeFile ? undefined : openClawBase);
        expect(request.developerInstructions).toContain(developerInstructions);
        expect(request.developerInstructions).toContain(options.refreshableInstructions);
        if (nativeFile) {
          expect(request.developerInstructions).toContain(openClawBase);
        }
        expect(request).not.toHaveProperty("modelProfile");
        expect(request.config).not.toHaveProperty("modelProfile");
        expect(JSON.stringify(request)).not.toContain(profileId);
        if (phase === "switch") {
          expect(request).toMatchObject({ model: active.modelId, modelProvider: provider });
          expect(JSON.stringify(request)).not.toContain("openclaw/base");
        } else if (phase === "resume") {
          expect(request).not.toHaveProperty("model");
          expect(request).not.toHaveProperty("modelProvider");
        }
        const result =
          phase === "start"
            ? await client.request("thread/start", { ...request, cwd: native.cwd })
            : await client.request("thread/resume", { ...request, threadId: threadId! });
        expect(result).toMatchObject({ model: active.modelId, modelProvider: provider });
        if (phase !== "start") {
          expect(result.thread.id).toBe(threadId);
          await refreshCodexThreadPolicy({
            client,
            threadId: result.thread.id,
            developerInstructions: request.developerInstructions,
            managedCollaboration: true,
            timeoutMs: appServer.requestTimeoutMs,
          });
        }
        threadId = result.thread.id;
        const turn = await runNativeTurn(
          client,
          threadId,
          `Synthetic ${phase} profile turn.`,
          turnOptions,
        );
        expect(turn).toMatchObject({ status: "completed" });
        if (!isJsonObject(turn) || typeof turn.id !== "string") {
          throw new Error("Missing native profile turn identity");
        }
        expectReportedUsage(turn.id, { start: 0, resume: 6, switch: 4 }[phase]);
        expect(captures).toHaveLength(phases.indexOf(phase) + 1);
        const capture = captures.at(-1)!;
        expect(capture.hasAuthorization).toBe(false);
        expect(inputTexts(capture.body, "user")).not.toContain(compactPrompt);
        expect(capture.body.model).toBe(active.modelId);
        expect(capture.body).not.toHaveProperty("instructions");
        expect(Array.isArray(capture.body.input)).toBe(true);
        const developerTexts = inputTexts(capture.body, "developer");
        expect(developerTexts).toContain(nativeFile ? fileInstructions : openClawBase);
        const policies = developerTexts.filter((text) => text.includes(developerInstructions));
        expect(policies).toHaveLength(1);
        const [currentPolicy] = policies;
        expect(
          currentPolicy?.includes("The following thread_policy block replaces earlier OpenClaw"),
        ).toBe(phase !== "start");
        expect(currentPolicy).toContain(request.developerInstructions);
        expect(currentPolicy?.includes("## Codex Runtime")).toBe(nativeFile);
        expect(currentPolicy?.includes("<persona_latch>")).toBe(nativeFile && activeGpt);
        if (phase === "switch") {
          expect(previousPolicy).toContain("<persona_latch>");
          expect(developerTexts).toContain(previousPolicy);
          expect(developerTexts.indexOf(previousPolicy!)).toBeLessThan(
            developerTexts.indexOf(currentPolicy!),
          );
          expect(JSON.stringify(capture.body)).not.toContain("openclaw/base");
        }
        previousPolicy = currentPolicy;
        expect(developerTexts.some((text) => text.includes("<persona_latch>"))).toBe(hasGptProfile);
        expect(developerTexts.some((text) => text.includes(lowerInstructions))).toBe(false);
        expect(JSON.stringify(capture.body)).not.toContain(profileId);
        expect(prepared.modelProfile?.resolved).toEqual(originalProfile);
        if (phase === phases.at(-1)) {
          const compactTurnId = await compactProfileThread(client, threadId);
          expect(compactTurnId).not.toBe(turn.id);
          expectReportedUsage(compactTurnId, 3);
          expect(captures).toHaveLength(phases.length + 1);
          const compact = captures.at(-1)!;
          expect(compact.hasAuthorization).toBe(false);
          expect(compact.body.model).toBe(active.modelId);
          expect(inputTexts(compact.body, "user").at(-1)).toBe(compactPrompt);
          expect(inputTexts(compact.body, "developer")).toContain(currentPolicy);

          const after = await runNativeTurn(
            client,
            threadId,
            "Synthetic continuation.",
            turnOptions,
          );
          expect(after).toMatchObject({ status: "completed" });
          if (!isJsonObject(after) || typeof after.id !== "string") {
            throw new Error("Missing post-compaction turn identity");
          }
          expect(after.id).not.toBe(compactTurnId);
          expectReportedUsage(after.id, 1);
          expect(captures).toHaveLength(phases.length + 2);
          const continuation = captures.at(-1)!;
          expect(continuation.hasAuthorization).toBe(false);
          expect(continuation.body.model).toBe(active.modelId);
          expect(continuation.body).not.toHaveProperty("instructions");
          const users = inputTexts(continuation.body, "user");
          expect(users.some((text) => text.includes(compactSummary))).toBe(true);
          expect(users).toContain("Synthetic continuation.");
          expect(users).not.toContain(compactPrompt);
          // Compaction rebuilds the active policy. Historical replacements
          // may disappear along with the persona they withdrew.
          const rebuilt = inputTexts(continuation.body, "developer");
          expect(rebuilt).toContain(nativeFile ? fileInstructions : openClawBase);
          const current = rebuilt.filter((text) => text.includes(developerInstructions));
          expect(current).toHaveLength(1);
          expect(current[0]).toContain(request.developerInstructions);
          expect(rebuilt.some((text) => text.includes(lowerInstructions))).toBe(false);
          expect(rebuilt.some((text) => text.includes("<persona_latch>"))).toBe(activeGpt);
          expect(JSON.stringify(continuation.body)).not.toContain(profileId);
          expect(JSON.stringify(continuation.body)).not.toContain("openclaw/base");
        }
      } finally {
        removeUsage();
        expect(await client.closeAndWait()).toMatchObject({ exited: true });
      }
    }
  },
);
