import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import * as sessionReads from "../config/sessions/session-entry-read-runtime.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { waitForExecScope } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { completionConfig } from "./bash-tools.lifecycle.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";

// mock-isolation: Each test owns the supervisor; subprocesses and cleanup are real.
vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: () => supervisor }));
let supervisor: ReturnType<typeof createProcessSupervisor>;
let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
beforeAll(async () => {
  state = await createOpenClawTestState({ label: "process-tree-access" });
  const config = completionConfig(state.workspaceDir);
  setRuntimeConfigSnapshot(config);
  await state.writeConfig(config);
  openOpenClawStateDatabase();
});
afterAll(async () => {
  await state.cleanup();
});
beforeEach(() => {
  supervisor = createProcessSupervisor();
});

afterEach(async () => {
  await supervisor.shutdown();
  resetProcessRegistryForTests();
});

test.skipIf(process.platform === "win32")(
  "lets a child observe and stop an ancestor's exec without crossing trees or agents",
  async () => {
    const parent = "agent:main:process-parent";
    const child = "agent:main:subagent:process-child";
    const grandchild = "agent:main:subagent:process-grandchild";
    try {
      for (const [sessionKey, parentSessionKey] of [
        [parent, undefined],
        [child, parent],
        [grandchild, child],
        ["agent:main:unrelated", undefined],
        ["agent:other:subagent:cross-agent", parent],
      ] as const) {
        await replaceSessionEntry(
          { agentId: sessionKey.split(":")[1], sessionKey },
          { sessionId: sessionKey, updatedAt: 1, parentSessionKey },
        );
      }
      const exec = createExecTool({
        host: "gateway",
        security: "full",
        ask: "off",
        allowBackground: true,
        agentId: "main",
        scopeKey: parent,
        sessionKey: parent,
        notifyOnExit: false,
      });
      const started = await exec.execute("start", {
        command: "printf 'ANCESTOR_OUTPUT\\n'; sleep 60",
        background: true,
      });
      expect(started.details).toMatchObject({ status: "running" });
      const sessionId = (started.details as { sessionId: string }).sessionId;
      const tool = (sessionKey: string) =>
        createProcessTool({
          scopeKey: sessionKey,
          sessionKey,
          agentId: sessionKey.split(":")[1],
        });
      using reads = vi.spyOn(sessionReads, "withSessionEntryReadOnlyInWorker");
      await tool(parent).execute("ready", { action: "poll", sessionId, timeout: 5_000 });
      expect(reads).not.toHaveBeenCalled();
      expect(await tool(child).execute("poll", { action: "poll", sessionId })).toMatchObject({
        details: { status: "running", sessionId },
      });
      expect(
        getTextContent(await tool(grandchild).execute("log", { action: "log", sessionId })),
      ).toContain("ANCESTOR_OUTPUT");
      for (const stranger of ["agent:main:unrelated", "agent:other:subagent:cross-agent"]) {
        for (const action of ["poll", "log", "kill"] as const) {
          expect(
            (await tool(stranger).execute("denied", { action, sessionId })).details,
          ).toMatchObject({ status: "failed" });
        }
        expect((await tool(stranger).execute("list", { action: "list" })).details).toMatchObject({
          sessions: [],
        });
      }
      expect(
        (await tool(child).execute("kill", { action: "kill", sessionId })).details,
      ).toMatchObject({ cancellationRequested: true });
      await waitForExecScope(parent);
      expect(
        (await tool(child).execute("finished", { action: "poll", sessionId })).details,
      ).toMatchObject({ exitReason: "manual-cancel" });
    } finally {
      await supervisor.shutdown();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "keeps sandboxed ancestor process access inside the caller's runtime",
  async () => {
    const parent = "agent:main:placement-parent";
    const child = "agent:main:subagent:placement-child";
    for (const [sessionKey, parentSessionKey] of [
      [parent, undefined],
      [child, parent],
    ] as const) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey, updatedAt: 1, parentSessionKey },
      );
    }
    const session = (sessionKey: string) => ({ scopeKey: sessionKey, sessionKey, agentId: "main" });
    const tools = (sessionKey: string, containerName: string) =>
      createCoreCodingTools({
        codingRoot: state.workspaceDir,
        containmentRoot: state.workspaceDir,
        includeBaseCodingTools: false,
        shellTools: "full",
        workspaceOnly: false,
        readOnly: false,
        applyPatchEnabled: false,
        applyPatchWorkspaceOnly: true,
        sandbox: createSandboxTestContext({
          overrides: {
            containerName,
            workspaceDir: state.workspaceDir,
            agentWorkspaceDir: state.workspaceDir,
            fsBridge: createHostSandboxFsBridge(state.workspaceDir),
            backend: {
              id: "docker",
              runtimeId: containerName,
              runtimeLabel: containerName,
              workdir: "/workspace",
              buildExecSpec: async ({ env }) => ({
                argv: ["sleep", "60"],
                env,
                cwd: state.workspaceDir,
                stdinMode: "pipe-closed",
              }),
              runShellCommand: async () => ({
                code: 0,
                stdout: Buffer.alloc(0),
                stderr: Buffer.alloc(0),
              }),
            },
          },
        }),
        execDefaults: {
          ...session(sessionKey),
          host: "sandbox",
          security: "full",
          ask: "off",
          allowBackground: true,
          notifyOnExit: false,
        },
        processDefaults: session(sessionKey),
      });
    const tool = (set: AnyAgentTool[], name: string) => {
      const found = set.find((entry) => entry.name === name);
      if (!found) {
        throw new Error("Expected tool " + name);
      }
      return found;
    };
    const start = async (exec: AnyAgentTool) => {
      const result = await exec.execute("start", { command: "sleep 60", background: true });
      expect(result.details).toMatchObject({ status: "running" });
      return (result.details as { sessionId: string }).sessionId;
    };
    const host = await start(
      createExecTool({
        ...session(parent),
        host: "gateway",
        security: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
      }),
    );
    const sameRuntime = tools(child, "shared-runtime");
    const ancestor = await start(tool(tools(parent, "shared-runtime"), "exec"));
    const own = await start(tool(sameRuntime, "exec"));
    const process = tool(sameRuntime, "process");
    expect((await process.execute("list", { action: "list" })).details).toMatchObject({
      sessions: [{ sessionId: own }, { sessionId: ancestor }],
    });
    for (const action of [
      "poll",
      "log",
      "write",
      "send-keys",
      "submit",
      "paste",
      "kill",
      "clear",
      "remove",
    ]) {
      expect(
        (
          await process.execute("host", {
            action,
            sessionId: host,
            data: "safe\n",
            text: "safe",
            keys: ["Enter"],
          })
        ).details,
      ).toMatchObject({ status: "failed" });
    }
    expect(
      (await process.execute("poll", { action: "poll", sessionId: ancestor })).details,
    ).toMatchObject({ status: "running", sessionId: ancestor });
    expect(
      (await process.execute("own", { action: "poll", sessionId: own })).details,
    ).toMatchObject({ status: "running", sessionId: own });
    expect(
      (await tool(tools(child, "other-runtime"), "process").execute("list", { action: "list" }))
        .details,
    ).toMatchObject({ sessions: [{ sessionId: own }] });
  },
);

test("explains a pre-restart handle after the process registry is recreated", async () => {
  const exec = createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    notifyOnExit: false,
  });
  const started = await exec.execute("start", { command: "echo restart-proof", background: true });
  const sessionId = (started.details as { sessionId: string }).sessionId;
  expect(sessionId).toEqual(expect.any(String));
  await supervisor.shutdown();
  vi.resetModules();
  const restarted = await import("./bash-tools.process.js");
  const result = await restarted
    .createProcessTool()
    .execute("old-handle", { action: "poll", sessionId });
  expect(getTextContent(result)).toContain(
    "was started before the Gateway restarted and is no longer tracked",
  );
  expect(getTextContent(result)).toContain("rerun it if still needed");
  expect(result.details).toMatchObject({ status: "failed" });
});
