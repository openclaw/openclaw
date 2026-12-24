import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it as baseIt } from "vitest";
import { readAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { shouldCompact } from "../../plugin-sdk/agent-core.js";
import { readModelFallbackNotice } from "../../shared/model-fallback-notice.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { useNativeProcessFixture } from "../harness/acp-native-process.test-support.js";
import { acpxGeminiFallbackEntrypoints } from "./acpx-gemini-fallback-runtime.test-support.js";
import type { AgentCommandOpts } from "./types.js";

const {
  acquireAgentRunPreparedModelRuntime,
  agentCommandFromSystem,
  getSessionEntryAsync,
  readVisibleSessionTranscriptMessageEntries,
  retirePreparedModelRuntimeAgent,
  setRuntimeConfigSnapshot,
  upsertSessionEntry,
} = createRequire(import.meta.url)(
  fileURLToPath(resolveRuntimeWorkerUrl(acpxGeminiFallbackEntrypoints.host)),
) as typeof import("./acpx-gemini-fallback-host.test-support.js");

const fixture = useNativeProcessFixture();

const geminiModel = "gemini-3.1-pro-preview";
const nativeGeminiId = "fixture-existing-gemini";
const contextBudget = 100_000;
const caller = "Keep this caller instruction exactly once.";

async function runCommand(cfg: OpenClawConfig, opts: AgentCommandOpts) {
  setRuntimeConfigSnapshot(cfg);
  const result = await agentCommandFromSystem(
    {
      ...opts,
      runId: randomUUID(),
      agentId: "main",
      sessionKey: "agent:main:acpx-gemini-fallback",
      thinking: "low",
      timeout: "30",
      deliver: false,
    },
    {
      log() {},
      error() {},
      exit(code) {
        throw new Error(`Agent command exited ${code}`);
      },
    },
  );
  assert(result);
  return result;
}

type ModelProfile = "auto" | "openclaw/gpt-5";
const it = baseIt.extend<{
  scenario: {
    prepare: () => Promise<void>;
    seed: () => Promise<void>;
    fallback: (modelProfile: ModelProfile) => Promise<void>;
  };
}>({
  scenario: async ({ signal }, use) => {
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
          models: {
            providers: {
              "acp-antigravity": {
                baseUrl: "",
                models: [
                  {
                    id: "selected",
                    name: "Selected",
                    reasoning: true,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: contextBudget,
                    maxTokens: 8_192,
                  },
                ],
              },
            },
          },
          plugins: {
            allow: ["acpx", "google"],
            slots: { memory: "none" },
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
const reply = process.argv.includes("--resume") ? "Accepted resumed reply." : "Accepted seed reply.";
for (const item of [
  { type: "init", session_id: "${nativeGeminiId}" },
  { type: "message", role: "assistant", content: reply },
  { type: "result", status: "success" },
]) process.stdout.write(JSON.stringify(item) + "\\n");
`,
        );
        const packageRoot = state.path("package");
        const pluginsRoot = path.join(packageRoot, "extensions");
        const compiledModules = {
          pluginRuntime: path.join(packageRoot, "dist/plugins/runtime/index.js"),
          acpx: path.join(pluginsRoot, "acpx/index.js"),
          google: path.join(pluginsRoot, "google/index.js"),
        } as const;
        for (const [name, file] of Object.entries(compiledModules) as [
          keyof typeof compiledModules,
          string,
        ][]) {
          const compiled = JSON.stringify(
            resolveRuntimeWorkerUrl(acpxGeminiFallbackEntrypoints[name]).href,
          );
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(
            file,
            name === "pluginRuntime"
              ? `export * from ${compiled};\n`
              : `export { default } from ${compiled};\n`,
          );
        }
        for (const pluginId of ["acpx", "google"]) {
          await fs.copyFile(
            new URL(`../../../extensions/${pluginId}/openclaw.plugin.json`, import.meta.url),
            path.join(pluginsRoot, pluginId, "openclaw.plugin.json"),
          );
        }
        await fs.mkdir(path.join(packageRoot, "src"));
        await fs.writeFile(
          path.join(packageRoot, "package.json"),
          JSON.stringify({ name: "openclaw", type: "module" }),
        );
        const bin = state.path("bin");
        await fs.mkdir(bin);
        if (process.platform === "win32") {
          await fs.writeFile(
            path.join(bin, "gemini.cmd"),
            `@"${process.execPath}" "${executable}" %*\r\n`,
          );
        } else {
          await fs.copyFile(executable, path.join(bin, "gemini"));
          await fs.chmod(path.join(bin, "gemini"), 0o755);
        }
        const options = (message: string): AgentCommandOpts => ({
          message,
          extraSystemPrompt: caller,
          abortSignal: signal,
        });
        await withEnvAsync(
          {
            OPENCLAW_BUNDLED_PLUGINS_DIR: pluginsRoot,
            OPENCLAW_DEV_SOURCE_ROOT: packageRoot,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          },
          async () => {
            const prepare = async () => {
              setRuntimeConfigSnapshot(cfg);
              const lease = await acquireAgentRunPreparedModelRuntime(
                {
                  config: cfg,
                  agentId: target.agentId,
                  agentDir: state.agentDir(),
                  workspaceDir: state.workspaceDir,
                },
                { abortSignal: signal },
              );
              await lease[Symbol.asyncDispose]();
            };
            const seed = async () => {
              const initial = await runCommand(cfg, options("Establish Gemini."));
              expect(readAgentRunTerminalOutcome(initial)).toBe("completed");
              expect(
                (await getSessionEntryAsync(target))?.cliSessionBindings?.["google-gemini-cli"]
                  ?.sessionId,
              ).toBe(nativeGeminiId);
            };
            const checkFallback = async (modelProfile: ModelProfile) => {
              const selected: OpenClawConfig = {
                ...cfg,
                agents: { ...cfg.agents, entries: { main: { modelProfile } } },
              };
              const fallback = await runCommand(selected, {
                ...options("Answer after the ACP failure."),
                provider: "acp-antigravity",
                model: "selected",
                allowModelOverride: true,
                modelFallbacksOverride: [`google/${geminiModel}`],
              });
              expect(readAgentRunTerminalOutcome(fallback)).toBe("completed");
              expect(fallback.meta.agentMeta).toMatchObject({
                provider: "google",
                model: geminiModel,
              });
              expect(fallback.payloads.map((payload) => payload.text)).toEqual([
                "Accepted resumed reply.",
              ]);
              expect(
                fallback.meta.agentMeta?.fallbackAttempts,
                JSON.stringify(fallback.meta.agentMeta?.fallbackAttempts),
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
                // Auto selects the instruction-free base profile; explicit selection must arrive exactly once.
                expect(prompt.split("<persona_latch>")).toHaveLength(
                  index === 0 || modelProfile === "openclaw/gpt-5" ? 2 : 1,
                );
                expect(prompt).not.toContain("/compact");
                if (index === 1) {
                  expect(flag("--resume")).toBe(nativeGeminiId);
                }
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
                [{ type: "text", text: "Accepted seed reply." }],
                [{ type: "text", text: "Accepted resumed reply." }],
              ]);
              // Failed ACP usage is not accepted context: neither Gemini nor the resumed ACP turn compacts it.
              const resumed = await runCommand(cfg, {
                ...options("Resume the ACP candidate."),
                provider: "acp-antigravity",
                model: "selected",
                allowModelOverride: true,
                modelFallbacksOverride: [],
              });
              expect(readAgentRunTerminalOutcome(resumed)).toBe("completed");
              const names = (await fs.readdir(peerDirectory)).filter((name) =>
                name.endsWith(".json"),
              );
              const peers: {
                history: string[];
                currentModelId: string;
                effort: string;
                controlsAfterLoad?: string[];
                compactSettings?: { model: string };
                reportedUsage?: { used: number; size: number };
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
              expect(peer.reportedUsage).toMatchObject({ used: 90_000, size: contextBudget });
              expect((await getSessionEntryAsync(target))?.contextTokens).toBe(contextBudget);
              expect(
                shouldCompact(peer.reportedUsage!.used, contextBudget, {
                  enabled: true,
                  reserveTokens: 20_000,
                  keepRecentTokens: 0,
                }),
              ).toBe(true);
              expect(peer.history[0]?.split("<persona_latch>")).toHaveLength(
                modelProfile === "openclaw/gpt-5" ? 2 : 1,
              );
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
                settled
                  .filter((row) => !readModelFallbackNotice(row.message))
                  .map((row) => row.role),
              ).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
              expect(
                (await getSessionEntryAsync(target))?.cliSessionBindings?.["google-gemini-cli"]
                  ?.sessionId,
              ).toBe(nativeGeminiId);
            };
            try {
              await use({ prepare, seed, fallback: checkFallback });
            } finally {
              await retirePreparedModelRuntimeAgent({
                agentId: "main",
                agentDirs: [state.agentDir()],
              });
            }
          },
        );
      },
    );
  },
});

// Prepare the same runtime as the local command before timing the real Gemini
// seed. Release the lease so each turn still acquires its own runtime.
it.beforeEach(async ({ scenario }) => {
  await fixture.track(scenario.prepare());
}, 60_000);

it.beforeEach(async ({ scenario }) => {
  await fixture.track(scenario.seed());
}, 60_000);

it.for(["auto", "openclaw/gpt-5"] as const)(
  "keeps %s, native bindings and compaction separate across ACP to Gemini fallback",
  { timeout: 60_000 },
  async (modelProfile, { scenario }) => {
    await fixture.track(scenario.fallback(modelProfile));
  },
);
