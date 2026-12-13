import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, test, vi } from "vitest";
import { resolveFastModeState } from "../agents/fast-mode.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { createSessionsSpawnTool } from "../agents/tools/sessions-spawn-tool.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { settleWorkspaceRuns } from "./server.sessions.create.projects.test-support.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";
import { dispatchInboundMessageMock, testState } from "./test-helpers.js";
import { getGatewayConfigModule } from "./test/server-sessions.test-helpers.js";

const execFileAsync = promisify(execFile);

async function initializeRepositorySeed(root: string, name: string): Promise<void> {
  await fs.mkdir(path.join(root, ".openclaw"), { recursive: true });
  await fs.writeFile(path.join(root, "README.md"), `${name}\n`);
  await fs.writeFile(
    path.join(root, ".openclaw", "worktree-setup.sh"),
    "#!/bin/sh\ntouch setup-marker.txt\n",
    { mode: 0o755 },
  );
  await execFileAsync("git", ["init", "-b", "main", root]);
  await execFileAsync("git", ["-C", root, "add", "."]);
  await execFileAsync("git", [
    "-C",
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Initialize fixture",
  ]);
  await execFileAsync("git", ["clone", "--bare", root, `${root}.git`]);
  await execFileAsync("git", ["-C", root, "remote", "add", "origin", `${root}.git`]);
  await execFileAsync("git", ["-C", root, "fetch", "origin"]);
  await execFileAsync("git", ["-C", root, "remote", "set-head", "origin", "main"]);
}

export function createWorktreeSpawnRepositoryFixture(seedRoot: string) {
  const repositorySeeds = new Set<string>();
  return async (caseRoot: string, name: string): Promise<string> => {
    const seed = path.join(seedRoot, name);
    if (!repositorySeeds.has(name)) {
      await initializeRepositorySeed(seed, name);
      repositorySeeds.add(name);
    }
    const root = path.join(caseRoot, name);
    // Preserve each source's distinct committed README, with private Git metadata per case.
    await fs.cp(seed, root, { recursive: true });
    await fs.cp(`${seed}.git`, `${root}.git`, { recursive: true });
    await execFileAsync("git", ["-C", root, "remote", "set-url", "origin", `${root}.git`]);
    return await fs.realpath(root);
  };
}

export async function createVisibleSpawnToolForParent(parentKey: string) {
  const { getRuntimeConfig } = await getGatewayConfigModule();
  const context = createDirectChatContext({
    getRuntimeConfig,
    trackExecution: async (run) => await run(),
  });
  const registerRun = vi.fn();
  const tool = createSessionsSpawnTool({
    agentSessionKey: parentKey,
    config: getRuntimeConfig(),
    registerRun,
    countActiveRuns: () => 0,
  });
  const spawn = (options: Record<string, unknown>) =>
    withPluginRuntimeGatewayContextResolver(
      () => context,
      () => tool.execute("select-project", { task: "Read README.md", visible: true, ...options }),
    );
  return { context, registerRun, spawn };
}

export function registerVisibleSpawnFastModeCases(
  parentKey: string,
  prepareParent: () => Promise<unknown>,
  readEntry: (sessionKey: string) => SessionEntry | undefined,
  getStorePath: () => string,
) {
  test.each([false, true, "auto", undefined] as const)(
    "visible project spawn applies fastMode=%s before its first dispatch",
    async (fastMode) => {
      testState.agentConfig = { ...testState.agentConfig, fastModeDefault: "ultrafast" };
      const config = loadGatewayTestConfig();
      setRuntimeConfigSnapshot({ ...config, tools: { ...config.tools, swarm: { enabled: true } } });
      await prepareParent();
      const { context, spawn } = await createVisibleSpawnToolForParent(parentKey);
      const storePath = getStorePath();
      const firstDispatch = vi.fn();
      dispatchInboundMessageMock.mockImplementationOnce(async ({ cfg, ctx }) => {
        const sessionEntry = readEntry(ctx.SessionKey!);
        const model = resolveDefaultModelForAgent({ cfg, agentId: "main" })!;
        const effective = resolveFastModeState({ cfg, ...model, agentId: "main", sessionEntry });
        firstDispatch(ctx.SessionKey, sessionEntry?.fastMode, effective.mode);
        return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
      });
      const result = await spawn({
        label: "Fast preference child",
        ...(fastMode !== undefined ? { fastMode } : {}),
      });
      expect(result.details).toMatchObject({ status: "accepted" });
      const childKey = isRecord(result.details) ? result.details.childSessionKey : undefined;
      if (typeof childKey !== "string") {
        throw new Error("Expected a visible child session");
      }
      try {
        await settleWorkspaceRuns(context, storePath, childKey);
        expect(firstDispatch).toHaveBeenCalledExactlyOnceWith(
          childKey,
          fastMode,
          fastMode ?? "ultrafast",
        );
      } finally {
        await settleWorkspaceRuns(context, storePath, childKey, true);
        dispatchInboundMessageMock.mockReset();
      }
    },
  );
}
