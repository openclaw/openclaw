import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import * as runtimeBackends from "../plugins/cli-backends.runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { wrapRunWithTestPreparedAdmission } from "./admitted-run-context.test-support.js";
import { runCliAgent } from "./cli-runner.js";
import { runWithAgentWorkspaceReadiness } from "./workspace-readiness.js";

afterEach(() => vi.restoreAllMocks());

it.each(["finished", "failed", "stopped"] as const)(
  "starts the CLI process only after its workspace is complete (%s)",
  (outcome) =>
    withOpenClawTestState({ label: "cli-workspace-readiness" }, async (state) => {
      const lateFile = path.join(state.workspaceDir, "late.txt");
      const startedFile = state.path("started.txt");
      const script = await state.writeText(
        "fixture-cli.mjs",
        `import fs from "node:fs";
fs.writeFileSync(process.argv[2], "started");
process.stdout.write(fs.existsSync("late.txt") ? "COMPLETE" : "INCOMPLETE");
`,
      );
      vi.spyOn(runtimeBackends, "resolveRuntimeCliBackends").mockReturnValue([
        {
          id: "fixture-cli",
          pluginId: "fixture",
          config: {
            command: process.execPath,
            args: [script, startedFile],
            output: "text",
            input: "arg",
            sessionMode: "none",
            systemPromptWhen: "never",
          },
        },
      ]);
      const target = {
        agentId: "main",
        sessionKey: "agent:main:cli-workspace",
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      };
      const entry = { sessionId: "cli-workspace-run", updatedAt: 1 };
      replaceSessionEntrySync(target, entry);
      const stop = new AbortController();
      const run = runWithAgentWorkspaceReadiness(
        {
          sessionKey: target.sessionKey,
          assertCurrent: () => {},
          waitUntilReady: async () => {
            if (outcome === "failed") {
              throw new Error("workspace checkout failed");
            }
            if (outcome === "stopped") {
              stop.abort(new Error("stopped"));
              return await new Promise<void>(() => {});
            }
            await fs.writeFile(lateFile, "late");
          },
        },
        () =>
          wrapRunWithTestPreparedAdmission(runCliAgent)({
            ...target,
            sessionId: entry.sessionId,
            sessionTarget: { ...target, sessionId: entry.sessionId },
            sessionEntry: entry,
            sessionFile: path.join(state.sessionsDir(), `${entry.sessionId}.jsonl`),
            workspaceDir: state.workspaceDir,
            prompt: "Check the workspace.",
            provider: "fixture-cli",
            model: "fixture-model",
            timeoutMs: 20_000,
            abortSignal: stop.signal,
            runId: `cli-workspace-${outcome}`,
            config: { agents: { defaults: { workspace: state.workspaceDir } } },
          }),
      );
      if (outcome !== "finished") {
        await expect(run).rejects.toThrow(
          outcome === "failed" ? "workspace checkout failed" : /stopped|aborted/u,
        );
        await expect(fs.access(startedFile)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect((await run).payloads).toEqual([{ text: "COMPLETE" }]);
      }
    }),
);
