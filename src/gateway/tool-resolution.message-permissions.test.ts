import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import * as factories from "../agents/openclaw-tools.js";
import * as pluginContext from "../agents/openclaw-tools.plugin-context.js";
import { createAgentToolsSandboxContext } from "../agents/test-helpers/agent-tools-sandbox-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { resolveSkillDispatchTools } from "../skills/runtime/tool-dispatch.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { resolveMcpLoopbackScopedTools } from "./mcp-http.runtime.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn<(message: string) => void>() }));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: warn,
}));
vi.mock("../globals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../globals.js")>()),
  logVerbose: warn,
}));

const dirs = useSessionStoreTempDirs(afterAll, "message-permission-capture-");
afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
});

it.each(["http", "loopback", "skill"] as const)(
  "does not turn route omission into a child or cron denial on %s",
  async (surface) => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      session: { store: path.join(dirs.make(), "sessions.json") },
      tools: {
        allow: ["message", "sessions_spawn", "automations"],
        codeMode: false,
        toolSearch: false,
      },
      gateway: { tools: { allow: ["sessions_spawn", "automations"] } },
    };
    setRuntimeConfigSnapshot(cfg);
    setActivePluginRegistry(createTestRegistry());
    const createTools = factories.createOpenClawToolsAsync;
    const spy = vi.spyOn(factories, "createOpenClawToolsAsync").mockImplementation(createTools);
    const sessionKey = "agent:main:route-less-permission";
    const tools =
      surface === "skill"
        ? await resolveSkillDispatchTools({
            message: {},
            cfg,
            agentId: "main",
            sessionKey,
            workspaceDir: dirs.make(),
            provider: "openai",
            model: "synthetic",
            senderIsOwner: true,
          })
        : (surface === "http"
            ? await resolveGatewayScopedTools({ cfg, sessionKey, surface })
            : await resolveMcpLoopbackScopedTools({
                cfg,
                context: { sessionKey, senderIsOwner: true },
              })
          ).tools;
    expect(tools.some((tool) => tool.name === "message")).toBe(false);
    const options = spy.mock.calls.at(-1)?.[0];
    expect(options?.inheritedToolAllowlist).toContain("message");
    expect(options?.cronCreatorToolAllowlist).toContainEqual(
      expect.objectContaining({ name: "message" }),
    );
    if (surface === "loopback") {
      expect(options?.cronCreatorToolAllowlistCaptureRef?.value?.source).toBe(
        "final-executable-surface",
      );
    }
  },
);

it.each([
  ["http", "rw", true],
  ["http", undefined, false],
  ["loopback", "rw", true],
  ["loopback", "ro", false],
  ["loopback", undefined, false],
  ["skill", "rw", true],
  ["skill", "required", false],
  ["skill", undefined, false],
] as const)(
  "preserves plugin workspace authority on %s with %s sandbox",
  async (surface, access, writable) => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "rw" } } },
      session: { store: path.join(dirs.make(), "sessions.json") },
    };
    setRuntimeConfigSnapshot(cfg);
    setActivePluginRegistry(createTestRegistry());
    const inputs = vi.spyOn(pluginContext, "resolveOpenClawPluginToolInputs");
    const sessionKey = "agent:main:workspace-permission";
    const workspaceDir = dirs.make();
    if (surface === "http") {
      await resolveGatewayScopedTools({
        cfg,
        sessionKey,
        surface,
        sessionId: access ? "existing" : undefined,
      });
    } else if (surface === "skill") {
      await resolveSkillDispatchTools({
        message: {},
        cfg,
        agentId: "main",
        sessionKey,
        workspaceDir,
        provider: "openai",
        model: "synthetic",
        senderIsOwner: true,
        sessionEntry: access
          ? {
              sessionId: "skill",
              updatedAt: 1,
              sandbox: access === "required" ? "required" : undefined,
            }
          : undefined,
      });
    } else {
      await resolveMcpLoopbackScopedTools({
        cfg,
        context: { sessionKey, sessionId: "existing", workspaceDir, senderIsOwner: true },
        preparedSandbox: access
          ? createAgentToolsSandboxContext({ sessionKey, workspaceDir, workspaceAccess: access })
          : undefined,
      });
    }
    expect(inputs.mock.results.at(-1)?.value).toMatchObject({
      context: { sandboxed: true, sandboxWorkspaceWritable: writable },
    });
  },
);

it.each([
  ["http", "telegram:direct:1", true, undefined],
  ["http", "cron:job:run:1", false, undefined],
  ["http", "cron:job:run:1", false, "node"],
  ["loopback", "telegram:direct:1", true, undefined],
  ["loopback", "cron:job:run:1", false, undefined],
  ["skill", "telegram:direct:1", true, undefined],
  ["skill", "cron:job:run:1", false, undefined],
] as const)(
  "reports show_widget implied by canvas only when the provider excludes it on %s for %s, listed %s, provider %s",
  async (surface, run, listed, messageProvider) => {
    warn.mockClear();
    const marker = `marker_${surface}_${listed}_${messageProvider}`;
    const cfg: OpenClawConfig = {
      session: { store: path.join(dirs.make(), "sessions.json") },
      tools: { allow: ["canvas", marker] },
    };
    setRuntimeConfigSnapshot(cfg);
    setActivePluginRegistry(createTestRegistry());
    const sessionKey = `agent:main:${run}`;
    const tools =
      surface === "skill"
        ? await resolveSkillDispatchTools({
            message: {},
            cfg,
            agentId: "main",
            sessionKey,
            workspaceDir: dirs.make(),
            provider: "openai",
            model: "synthetic",
            senderIsOwner: true,
          })
        : (
            await resolveGatewayScopedTools({
              cfg,
              sessionKey,
              surface,
              messageProvider,
              senderIsOwner: true,
            })
          ).tools;
    expect(tools.some((tool) => tool.name === "show_widget")).toBe(listed);
    const warnings = warn.mock.calls
      .map(([message]) => message)
      .filter((message) => message.includes(marker));
    const unknown = messageProvider ? "canvas, show_widget" : "canvas";
    expect(warnings).toEqual([expect.stringContaining(`(${unknown}, ${marker})`)]);
  },
);
