import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getCliLiveSessionGeneration, restartCliLiveSession } from "./cli-live-session-registry.js";
import { executePluginOwnedProcess } from "./execute-plugin.js";
import { closePluginTestAdmissions, createExecution } from "./execute-plugin.test-support.js";

const PEER = `import { createInterface } from "node:readline";
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const record = JSON.parse(line);
  if (record.type === "control_request") {
    console.log(JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: record.request_id, response: {} },
    }));
  } else if (record.type === "user") {
    console.log(JSON.stringify({
      type: "result", subtype: "success", is_error: false,
      result: JSON.stringify({ pid: process.pid, parentPid: process.ppid, count: ++count }),
    }));
  }
}
`;

type Observation = { pid: number; parentPid: number; count: number };

it.runIf(process.platform === "win32")(
  "retains the native Windows CLI process after successful turn cleanup",
  async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
        buildAnthropicCliBackend: () => CliBackendPlugin;
      }>({ pluginId: "anthropic", artifactBasename: "api.js" });
      const backend = buildAnthropicCliBackend();
      const root = state.workspaceDir;
      const peerPath = path.join(root, "warm-process-peer.mjs");
      await writeFile(peerPath, PEER);
      const config: OpenClawConfig = {
        agents: { defaults: { cliLiveSessionMinFreeMiB: 0 } },
      };
      const env: Record<string, string> = {
        HOME: root,
        USERPROFILE: root,
        TEMP: root,
        TMP: root,
        TMPDIR: root,
        CLAUDE_CONFIG_DIR: root,
      };
      for (const name of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR"]) {
        const value = process.env[name];
        if (value) {
          env[name] = value;
        }
      }
      const owner = {
        backendId: "claude-cli",
        agentId: "main",
        sessionId: "sdk-session",
        sessionKey: "agent:main:main",
      };
      const observations: Observation[] = [];
      let launcherCommand = "";
      let firstGeneration: string | undefined;
      let lastContext: Awaited<ReturnType<typeof createExecution>>["context"] | undefined;
      const run = async (turn: number, requiredGeneration?: string) => {
        const { context } = await createExecution({
          config,
          runId: `windows-warm-${turn}`,
          timeoutMs: 30_000,
        });
        lastContext = context;
        context.cwd = context.workspaceDir = root;
        context.params.cwd = context.params.workspaceDir = root;
        const prepared = await backend.prepareExecution?.({
          workspaceDir: root,
          provider: "claude-cli",
          modelId: "claude-sonnet-4-6",
          executionMode: "agent",
          config,
        });
        if (!prepared?.execute) {
          throw new Error("Claude native transport unavailable");
        }
        Object.assign(context.backendResolved, backend, { pluginId: "anthropic" });
        context.preparedBackend = { backend: backend.config, ...prepared };
        context.executionTarget = { kind: "plugin", execute: prepared.execute };
        return await executePluginOwnedProcess({
          context,
          execute: prepared.execute,
          executionCommand: process.execPath,
          executionArgs: [peerPath],
          env,
          prompt: `turn ${turn}`,
          sessionId: owner.sessionId,
          useResume: turn === 2,
          liveSession: { requiredGeneration },
          noOutputTimeoutMs: 20_000,
          consumeStdout(chunk) {
            const frame = JSON.parse(chunk) as { type: string; result?: string };
            if (frame.type !== "result" || !frame.result) {
              return;
            }
            const observed = JSON.parse(frame.result) as Observation;
            observations.push(observed);
            if (turn === 1) {
              firstGeneration = getCliLiveSessionGeneration(owner);
              launcherCommand = execFileSync(
                "powershell.exe",
                [
                  "-NoProfile",
                  "-NonInteractive",
                  "-Command",
                  `(Get-CimInstance Win32_Process -Filter "ProcessId=${observed.parentPid}").CommandLine`,
                ],
                { encoding: "utf8", timeout: 10_000 },
              );
            }
          },
        });
      };
      try {
        expect(await run(1)).toMatchObject({ reason: "exit", exitCode: 0 });
        expect(launcherCommand).toContain("managed-windows-job-launcher");
        expect(observations).toHaveLength(1);
        expect(observations[0]?.count).toBe(1);
        expect(firstGeneration).toEqual(expect.any(String));
        expect(getCliLiveSessionGeneration(owner)).toBe(firstGeneration);
        expect(await run(2, firstGeneration)).toMatchObject({ reason: "exit", exitCode: 0 });
        expect(observations).toHaveLength(2);
        expect(observations[1]).toMatchObject({ pid: observations[0]?.pid, count: 2 });
        expect(getCliLiveSessionGeneration(owner)).toBe(firstGeneration);
      } finally {
        try {
          if (lastContext) {
            await restartCliLiveSession(lastContext);
          }
        } finally {
          closePluginTestAdmissions();
        }
      }
    });
  },
  60_000,
);
