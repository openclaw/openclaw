import fs from "node:fs/promises";
import path from "node:path";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "./client.js";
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

it.for([
  { profileId: "openclaw/gpt-5", nativeFile: false },
  { profileId: "openclaw/gpt-5", nativeFile: true },
  { profileId: "openclaw/base", nativeFile: false },
])(
  "assembles $profileId with native file=$nativeFile through start and cold resume",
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
    const captures: { body: JsonObject; authorization: string | undefined }[] = [];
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
        captures.push({ body, authorization: request.headers.authorization });
        sendNativeResponse(response, `profile-response-${captures.length}`, {
          type: "message",
          role: "assistant",
          id: `profile-answer-${captures.length}`,
          content: [{ type: "output_text", text: "Synthetic profile answer." }],
        });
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
    for (const phase of ["start", "resume"] as const) {
      const client = await CodexAppServerClient.start(appServer.start);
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
          preparedRuntimePrompt: prepared,
          developerInstructions,
        };
        const openClawBase = resolveCodexOpenClawBaseInstructions(params, options);
        expect(openClawBase).toContain("## Codex Runtime");
        if (phase === "start") {
          originalBase = openClawBase;
        } else {
          expect(openClawBase).toBe(originalBase);
        }
        if (hasGptProfile) {
          expect(openClawBase).toContain(profileInstructions);
          expect(openClawBase).toContain("Warm, collaborative, quietly supportive teammate.");
        } else {
          expect(openClawBase).not.toContain("<persona_latch>");
          expect(openClawBase).not.toContain("Warm, collaborative, quietly supportive teammate.");
        }
        const request =
          phase === "start"
            ? await buildThreadStartParams(params, options)
            : await buildThreadResumeParams(params, {
                ...options,
                threadId: threadId!,
                preserveNativeModel: true,
              });
        expect(request.baseInstructions).toBe(nativeFile ? undefined : openClawBase);
        expect(request.developerInstructions).toContain(developerInstructions);
        if (nativeFile) {
          expect(request.developerInstructions).toContain(openClawBase);
        }
        expect(request).not.toHaveProperty("modelProfile");
        expect(request.config).not.toHaveProperty("modelProfile");
        expect(JSON.stringify(request)).not.toContain(profileId);
        if (phase === "resume") {
          expect(request).not.toHaveProperty("model");
          expect(request).not.toHaveProperty("modelProvider");
        }
        const result =
          phase === "start"
            ? await client.request("thread/start", { ...request, cwd: native.cwd })
            : await client.request("thread/resume", { ...request, threadId: threadId! });
        expect(result).toMatchObject({ model: modelId, modelProvider: provider });
        if (phase === "resume") {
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
        await expect(
          runNativeTurn(client, threadId, `Synthetic ${phase} profile turn.`, {
            timeoutMs: 10_000,
            completionTimeoutMs: 15_000,
          }),
        ).resolves.toMatchObject({ status: "completed" });
        expect(captures).toHaveLength(phase === "start" ? 1 : 2);
        const capture = captures.at(-1)!;
        expect(capture.authorization).toBeUndefined();
        expect(capture.body.model).toBe(modelId);
        expect(capture.body).not.toHaveProperty("instructions");
        expect(Array.isArray(capture.body.input)).toBe(true);
        const developerTexts = Array.isArray(capture.body.input)
          ? capture.body.input.flatMap((item) =>
              isJsonObject(item) && item.role === "developer" && Array.isArray(item.content)
                ? item.content.flatMap((part) =>
                    isJsonObject(part) &&
                    part.type === "input_text" &&
                    typeof part.text === "string"
                      ? [part.text]
                      : [],
                  )
                : [],
            )
          : [];
        expect(developerTexts).toContain(nativeFile ? fileInstructions : openClawBase);
        const policies = developerTexts.filter((text) => text.includes(developerInstructions));
        expect(policies).toHaveLength(1);
        const [currentPolicy] = policies;
        expect(
          currentPolicy?.includes("The following thread_policy block replaces earlier OpenClaw"),
        ).toBe(phase === "resume");
        expect(currentPolicy).toContain(request.developerInstructions);
        expect(currentPolicy?.includes("## Codex Runtime")).toBe(nativeFile);
        expect(currentPolicy?.includes("<persona_latch>")).toBe(nativeFile && hasGptProfile);
        expect(developerTexts.some((text) => text.includes("<persona_latch>"))).toBe(hasGptProfile);
        expect(developerTexts.some((text) => text.includes(lowerInstructions))).toBe(false);
        expect(JSON.stringify(capture.body)).not.toContain(profileId);
        expect(prepared.modelProfile?.resolved).toEqual(originalProfile);
      } finally {
        expect(await client.closeAndWait()).toMatchObject({ exited: true });
      }
    }
  },
);
