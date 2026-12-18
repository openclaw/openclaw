import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readModelFallbackNotice } from "../../shared/model-fallback-notice.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { useNativeProcessFixture } from "../harness/acp-native-process.test-support.js";
import type { AgentCommandOpts } from "./types.js";

// Match the compiled plugin loader's host module realm so its private turn authority is shared.
const requireHost = createRequire(import.meta.url);
const { setActivePluginRegistry } = requireHost(
  "../../plugins/runtime.ts",
) as typeof import("../../plugins/runtime.js");
const { getAcpSessionManager } = requireHost(
  "../../acp/control-plane/manager.ts",
) as typeof import("../../acp/control-plane/manager.js");
const { setRuntimeConfigSnapshot } = requireHost(
  "../../config/runtime-snapshot.ts",
) as typeof import("../../config/runtime-snapshot.js");
const { getAgentEventLifecycleGeneration } = requireHost(
  "../../infra/agent-events.ts",
) as typeof import("../../infra/agent-events.js");
const { upsertSessionEntry } = requireHost(
  "../../plugin-sdk/session-store-runtime.ts",
) as typeof import("../../plugin-sdk/session-store-runtime.js");
const { readVisibleSessionTranscriptMessageEntries } = requireHost(
  "../../plugin-sdk/session-transcript-runtime.ts",
) as typeof import("../../plugin-sdk/session-transcript-runtime.js");
const { withSessionTurn } = requireHost(
  "../../sessions/session-controller.admission.ts",
) as typeof import("../../sessions/session-controller.admission.js");
const { prepareAgentCommandExecutionIdentity } = requireHost(
  "../agent-command-execution-identity.ts",
) as typeof import("../agent-command-execution-identity.js");
const { buildConfiguredModelCatalog } = requireHost(
  "../model-selection-shared.ts",
) as typeof import("../model-selection-shared.js");
const { acquireAgentRunPreparedModelRuntime, retirePreparedModelRuntimeAgent } = requireHost(
  "../prepared-model-runtime.ts",
) as typeof import("../prepared-model-runtime.js");
const { resolveEmbeddedModelSelection } = requireHost(
  "./model-selection.ts",
) as typeof import("./model-selection.js");
const { runEmbeddedAgentAttempt } = requireHost(
  "./run-embedded-attempt.ts",
) as typeof import("./run-embedded-attempt.js");

useNativeProcessFixture();

const geminiModel = "gemini-3.1-pro-preview";
const nativeGeminiId = "fixture-existing-gemini";
const caller = "Keep this caller instruction exactly once.";

async function runCommand(
  state: OpenClawTestState,
  cfg: OpenClawConfig,
  sessionStore: Record<string, SessionEntry>,
  opts: AgentCommandOpts,
) {
  const sessionKey = "agent:main:acpx-gemini-fallback";
  const sessionEntry = sessionStore[sessionKey];
  assert(sessionEntry);
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const prepared: Parameters<typeof runEmbeddedAgentAttempt>[0]["prepared"] = {
    opts,
    cfg,
    body: opts.message,
    transcriptBody: opts.message,
    configuredThinkingCatalog: buildConfiguredModelCatalog({ cfg, manifestPlugins: [] }),
    normalizedSpawned: {},
    agentCfg: undefined,
    thinkOverride: undefined,
    thinkOnce: undefined,
    verboseOverride: undefined,
    timeoutMs: 30_000,
    runTimeoutOverrideMs: undefined,
    sessionId: sessionEntry.sessionId,
    sessionKey,
    sessionEntry,
    sessionStore,
    storePath: path.join(state.sessionsDir(), "sessions.json"),
    isNewSession: false,
    previousSessionId: undefined,
    persistedThinking: undefined,
    persistedVerbose: undefined,
    sessionAgentId: "main",
    outboundSession: undefined,
    workspaceDir: state.workspaceDir,
    cwd: undefined,
    agentDir: state.agentDir(),
    pluginsEnabled: false,
    manifestMetadataSnapshot: undefined,
    modelManifestContext: { manifestPlugins: [] },
    isSubagentLane: false,
    acpManager: getAcpSessionManager(),
    acpResolution: null,
    runLease: undefined,
    releaseParticipation: undefined,
    runId: randomUUID(),
  };
  setRuntimeConfigSnapshot(cfg);
  const lease = await acquireAgentRunPreparedModelRuntime(
    {
      agentId: "main",
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      config: cfg,
      loadRuntimePlugins: true,
    },
    { catalogMode: "live" },
  );
  assert(lease.pluginGeneration.pluginRegistry);
  setActivePluginRegistry(lease.pluginGeneration.pluginRegistry);
  try {
    return await lease.run(async () => {
      prepared.pluginsEnabled = true;
      prepared.manifestMetadataSnapshot = lease.pluginGeneration.pluginMetadataSnapshot;
      prepared.modelManifestContext = {
        manifestPlugins: lease.pluginGeneration.pluginMetadataSnapshot,
      };
      prepared.configuredThinkingCatalog = buildConfiguredModelCatalog({
        cfg,
        ...prepared.modelManifestContext,
      });
      await lease.snapshot.loadNativeModelCatalog?.();
      const modelSelection = await resolveEmbeddedModelSelection({
        ...prepared,
        requestedThinkLevel: "low",
        suppressVisibleSessionEffects: false,
        runContext: {},
      });
      const selected = { ...prepared, sessionEntry: modelSelection.sessionEntry };
      const admission = prepareAgentCommandExecutionIdentity({
        opts,
        prepared: selected,
        ingress: { kind: "system", boundary: "acpx-gemini-fallback-test", state: "present" },
        lifecycleGeneration,
      });
      try {
        return await withSessionTurn(
          {
            sessionKey,
            sessionId: sessionEntry.sessionId,
            agentId: "main",
            storePath: prepared.storePath,
            abortSignal: opts.abortSignal,
          },
          async (replyOperation) => {
            const admittedOpts = {
              ...opts,
              replyOperation,
              abortSignal: replyOperation?.abortSignal ?? opts.abortSignal,
            };
            const attempt = await runEmbeddedAgentAttempt({
              preparedRunAdmission: admission,
              prepared: { ...selected, opts: admittedOpts },
              opts: admittedOpts,
              sessionEntry: selected.sessionEntry,
              lifecycleGeneration,
              onLifecycleGenerationChanged: () => {},
              suppressVisibleSessionEffects: false,
              preserveUserFacingSessionModelState: false,
              trackInternalModelRunTarget: () => {},
              embeddedSessionState: {
                sessionEntry: selected.sessionEntry,
                requestedThinkLevel: "low",
                resolvedVerboseLevel: undefined,
                skillsSnapshot: { prompt: "", skills: [] },
                runContext: {},
              },
              modelSelection,
            });
            try {
              await attempt.fallbackTrajectoryRecorder?.flush();
              return attempt;
            } finally {
              await attempt.deferredLifecycle.complete();
            }
          },
        );
      } finally {
        await admission.finish();
      }
    });
  } finally {
    await lease[Symbol.asyncDispose]();
  }
}

it("keeps current profile, native bindings and compaction separate across ACP to Gemini fallback", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { label: "acpx-gemini-fallback", env: { OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1" } },
    async (state) => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:acpx-gemini-fallback",
        sessionId: "acpx-gemini-fallback",
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      const entry: SessionEntry = { sessionId: target.sessionId, updatedAt: Date.now() };
      await upsertSessionEntry({ ...target, entry });
      const sessionStore = { [target.sessionKey]: entry };
      const cfg: OpenClawConfig = {
        agents: {
          entries: { main: {} },
          defaults: {
            workspace: state.workspaceDir,
            modelProfile: "openclaw/gpt-5",
            model: { primary: `google/${geminiModel}` },
            models: {
              [`google/${geminiModel}`]: { agentRuntime: { id: "google-gemini-cli" } },
              "acp-antigravity/selected": { agentRuntime: { id: "acp-antigravity" } },
            },
          },
        },
        plugins: {
          entries: {
            acpx: {
              enabled: true,
              config: {
                cwd: state.workspaceDir,
                stateDir: state.path("acpx-runtime"),
                agents: {
                  antigravity: {
                    command: process.execPath,
                    args: [
                      fileURLToPath(
                        new URL("../../../test/fixtures/acp/owner-agent.mjs", import.meta.url),
                      ),
                      state.path("peer"),
                      "--model-controls",
                      "--antigravity",
                      "--offer-compact",
                      "--forget-config-on-load",
                      "--backend-error=1:PERMISSION_DENIED:403",
                      "--backend-error-once-per-session",
                    ],
                  },
                },
              },
            },
          },
        },
        tools: { profile: "full" },
        session: { store: target.storePath },
      };
      const peerDirectory = state.path("peer");
      await fs.mkdir(path.join(peerDirectory, "effects"), { recursive: true });
      const capture = state.path("gemini-argv.jsonl");
      const executable = await state.writeText(
        "gemini-peer.cjs",
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");
for (const item of [
  { type: "init", session_id: "${nativeGeminiId}" },
  { type: "message", role: "assistant", content: "Accepted fixture reply." },
  { type: "result", status: "success" },
]) process.stdout.write(JSON.stringify(item) + "\\n");
`,
      );
      const bin = state.path("bin");
      await fs.mkdir(bin);
      if (process.platform === "win32") {
        await state.writeText("bin/gemini.cmd", `@"${process.execPath}" "${executable}" %*\r\n`);
      } else {
        await fs.copyFile(executable, path.join(bin, "gemini"));
        await fs.chmod(path.join(bin, "gemini"), 0o755);
      }
      const options = (message: string): AgentCommandOpts => ({
        message,
        extraSystemPrompt: caller,
        abortSignal: signal,
      });
      await withEnvAsync({ PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }, async () => {
        try {
          const initial = await runCommand(state, cfg, sessionStore, options("Establish Gemini."));
          expect(initial.terminal.outcome.status).toBe("ok");
          expect(
            sessionStore[target.sessionKey]?.cliSessionBindings?.["google-gemini-cli"]?.sessionId,
          ).toBe(nativeGeminiId);
          const automatic: OpenClawConfig = {
            ...cfg,
            agents: { ...cfg.agents, entries: { main: { modelProfile: "auto" } } },
          };
          const fallback = await runCommand(state, automatic, sessionStore, {
            ...options("Answer after the ACP failure."),
            provider: "acp-antigravity",
            model: "selected",
            allowModelOverride: true,
            modelFallbacksOverride: [`google/${geminiModel}`],
          });
          expect(fallback.fallbackExhausted).toBe(false);
          expect(fallback.fallbackProvider).toBe("google");
          expect(fallback.fallbackModel).toBe(geminiModel);
          expect(fallback.result.payloads).toEqual([{ text: "Accepted fixture reply." }]);
          expect(
            fallback.result.meta.agentMeta?.fallbackAttempts,
            JSON.stringify(fallback.result.meta.agentMeta?.fallbackAttempts),
          ).toMatchObject([
            { provider: "acp-antigravity", model: "selected", status: 403, reason: "auth" },
          ]);
          const captures: string[][] = (await fs.readFile(capture, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(captures).toHaveLength(2);
          expect(captures[0]).not.toContain("--resume");
          for (const [index, argv] of captures.entries()) {
            const flag = (name: string) => {
              expect(argv.filter((arg) => arg === name)).toHaveLength(1);
              return argv[argv.indexOf(name) + 1];
            };
            expect(flag("--model")).toBe(geminiModel);
            const prompt = flag("--prompt");
            assert(prompt);
            expect(prompt.split(caller)).toHaveLength(2);
            expect(
              prompt.split(index === 0 ? "Establish Gemini." : "Answer after the ACP failure."),
            ).toHaveLength(2);
            expect(prompt.split("<persona_latch>")).toHaveLength(index === 0 ? 2 : 1);
            expect(prompt).not.toContain("/compact");
            if (index === 1) expect(flag("--resume")).toBe(nativeGeminiId);
          }
          const transcript = await readVisibleSessionTranscriptMessageEntries(target);
          expect(
            transcript.map((row) => readModelFallbackNotice(row.message)).filter(Boolean),
          ).toEqual([
            {
              kind: "model-fallback",
              runId: expect.any(String),
              fromModel: "acp-antigravity/selected",
              toModel: `google/${geminiModel}`,
              reason: "auth",
            },
          ]);
          const replies = transcript.filter((row) => !readModelFallbackNotice(row.message));
          expect(replies.map((row) => row.role)).toEqual([
            "user",
            "assistant",
            "user",
            "assistant",
          ]);
          expect(
            replies.flatMap((row) =>
              row.message.role === "assistant" ? [row.message.content] : [],
            ),
          ).toEqual([
            [{ type: "text", text: "Accepted fixture reply." }],
            [{ type: "text", text: "Accepted fixture reply." }],
          ]);
          // Failed ACP usage is not accepted context: neither Gemini nor the resumed ACP turn compacts it.
          const resumed = await runCommand(state, cfg, sessionStore, {
            ...options("Resume the ACP candidate."),
            provider: "acp-antigravity",
            model: "selected",
            allowModelOverride: true,
            modelFallbacksOverride: [],
          });
          expect(resumed.terminal.outcome.status).toBe("ok");
          const names = (await fs.readdir(peerDirectory)).filter((name) => name.endsWith(".json"));
          const peers: {
            history: string[];
            currentModelId: string;
            effort: string;
            controlsAfterLoad?: string[];
            compactSettings?: { model: string };
          }[] = await Promise.all(
            names.map(async (name) =>
              JSON.parse(await fs.readFile(path.join(peerDirectory, name), "utf8")),
            ),
          );
          // Native catalog discovery creates unprompted sessions; only one owns these turns.
          const prompted = peers.filter((peer) => peer.history.length > 0);
          expect(prompted).toHaveLength(1);
          const peer = prompted[0]!;
          expect(peer.history).toHaveLength(2);
          expect(peer.history[0]?.split("<persona_latch>")).toHaveLength(1);
          expect(peer.history).not.toContain("/compact");
          expect(peer.compactSettings).toBeUndefined();
          expect(peer).toMatchObject({
            currentModelId: "selected",
            effort: "low",
            controlsAfterLoad: expect.arrayContaining(["model:selected", "thinking_level:low"]),
          });
          expect(peer.history[1]?.split("<persona_latch>")).toHaveLength(2);
          expect(peer.history[1]?.split(caller)).toHaveLength(2);
          expect(peer.history[1]?.split("Resume the ACP candidate.")).toHaveLength(2);
          expect((await fs.readFile(capture, "utf8")).trim().split("\n")).toHaveLength(2);
          const settled = await readVisibleSessionTranscriptMessageEntries(target);
          expect(
            settled.filter((row) => !readModelFallbackNotice(row.message)).map((row) => row.role),
          ).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
          expect(
            sessionStore[target.sessionKey]?.cliSessionBindings?.["google-gemini-cli"]?.sessionId,
          ).toBe(nativeGeminiId);
        } finally {
          await retirePreparedModelRuntimeAgent({ agentId: "main", agentDirs: [state.agentDir()] });
        }
      });
    },
  );
}, 60_000);
