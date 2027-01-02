import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { runEmbeddedAgent } from "../../../agents/embedded-agent.js";
import { isMemorySearchEnabled } from "../../../agents/memory-search.js";
import type { OpenClawConfig } from "../../../config/config.js";
import { replaceTranscriptEvents } from "../../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import type { MemoryPluginCapability } from "../../../plugins/registry-contribution-types.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { setPluginRuntimeLoadContext } from "../../../plugins/runtime/load-context.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db-lifecycle.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import {
  createInternalHookEvent as createHookEvent,
  registerInternalHook,
  triggerInternalHook,
  unregisterInternalHook,
} from "../../internal-hooks.js";
import { captureSessionMemoryTranscript } from "./capture.js";
import handler, { flushSessionMemoryWritesForTest } from "./handler.js";

vi.mock("../../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn<typeof runEmbeddedAgent>().mockResolvedValue({
    payloads: [{ text: "simple-math" }],
    meta: { durationMs: 0 },
  }),
}));

const warn = vi.hoisted(() => vi.fn());

vi.mock("../../../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (...args: Parameters<typeof original.createSubsystemLogger>) =>
      Object.assign(original.createSubsystemLogger(...args), { warn }),
  };
});

vi.mock("./capture.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./capture.js")>();
  return {
    ...actual,
    captureSessionMemoryTranscript: vi.fn(actual.captureSessionMemoryTranscript),
  };
});

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await flushSessionMemoryWritesForTest();
    await closeOpenClawAgentDatabasesAsync();
    cleanup();
  }),
);
const createCaseWorkspace = () => tempDirs.make("openclaw-session-memory-");

type MessageTrust = { senderIsOwner?: boolean; turnTainted?: boolean };
function message(role: string, content: string, __openclaw?: MessageTrust) {
  return { type: "message", message: { role, content, __openclaw } };
}

const readMemory = (dir: string, file: string) =>
  fs.readFile(path.join(dir, "memory", file), "utf-8");

async function runNew(params: {
  tempDir?: string;
  sessionId?: string;
  events?: Array<Record<string, unknown>>;
  cfg?: OpenClawConfig;
  userTimezone?: string;
  workspaceDirOverride?: string;
  timestamp?: Date;
}) {
  const tempDir = params.tempDir ?? createCaseWorkspace();
  const sessionId = params.sessionId ?? "test-123";
  const baseConfig: OpenClawConfig = params.cfg ?? {
    agents: { defaults: { workspace: tempDir, userTimezone: params.userTimezone } },
  };
  const sessionKey = "agent:main:main";
  const storePath = path.join(tempDir, "sessions.json");
  if (params.events) {
    const events = params.events.map((event, index) => ({
      ...event,
      id: `fixture-${index + 1}`,
      parentId: index === 0 ? null : `fixture-${index}`,
    }));
    await replaceTranscriptEvents({ agentId: "main", sessionId, sessionKey, storePath }, events);
  }
  const event = createHookEvent("command", "new", sessionKey, {
    agentId: "main",
    cfg: { ...baseConfig, session: { store: storePath } } satisfies OpenClawConfig,
    previousSessionEntry: { sessionId },
    ...(params.workspaceDirOverride ? { workspaceDir: params.workspaceDirOverride } : {}),
  });
  if (params.timestamp) {
    event.timestamp = params.timestamp;
  }
  await handler(event);
  await flushSessionMemoryWritesForTest();
  const files = await fs.readdir(path.join(tempDir, "memory"));
  const memoryContent = files[0] ? await readMemory(tempDir, files[0]) : "";
  return { tempDir, files, memoryContent };
}

async function expectPathMissing(targetPath: string): Promise<void> {
  await expect(fs.access(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
}

describe("session-memory hook", () => {
  it.each([
    { tools: { allow: ["web_fetch"] }, saved: false },
    { tools: { deny: ["group:fs", "group:memory"] }, saved: false },
    { tools: { profile: "minimal" }, saved: false },
    { tools: { allow: ["write"] }, saved: true },
    { tools: { allow: ["group:memory"], deny: ["group:fs"] }, saved: true },
    { tools: { profile: "minimal", alsoAllow: ["memory_get"] }, saved: true },
    { tools: { deny: ["group:fs", "group:runtime"] }, memoryTools: [], saved: false },
    {
      tools: { allow: ["test_memory_remember"] },
      memoryTools: ["test_memory_remember"],
      saved: true,
    },
    {
      tools: { profile: "coding", deny: ["group:fs", "group:runtime"] },
      memoryTools: ["test_memory_remember"],
      saved: true,
    },
    { tools: { byProvider: { "test-provider": { allow: ["web_fetch"] } } }, saved: false },
    { tools: { allow: ["apply_patch"], exec: { applyPatch: { enabled: false } } }, saved: false },
    {
      tools: { allow: ["apply_patch"], exec: { applyPatch: { allowModels: ["other-model"] } } },
      saved: false,
    },
    {
      tools: {
        allow: ["apply_patch"],
        exec: { applyPatch: { enabled: true, allowModels: ["test-provider/test-model"] } },
      },
      saved: true,
    },
    {
      tools: { allow: ["intent"] },
      memoryTools: ["intent", "memory_get"],
      memoryFacts: ["memory_get"],
      saved: false,
    },
    {
      tools: { allow: ["memory_get"] },
      memoryFacts: ["memory_get"],
      memoryEnabled: false,
      saved: false,
    },
    {
      tools: { allow: ["knowledge_revision"] },
      pluginId: "knowledge",
      memoryTools: ["knowledge_history"],
      memoryFacts: ["knowledge_history"],
      memoryOperations: ["revision"],
      saved: true,
    },
    {
      tools: { allow: ["knowledge_revision"], deny: ["knowledge_revision"] },
      pluginId: "knowledge",
      memoryTools: ["knowledge_history"],
      memoryFacts: ["knowledge_history"],
      memoryOperations: ["revision"],
      saved: false,
    },
    { tools: { allow: ["write"] }, memoryFacts: ["memory_get"], factsThrow: true, saved: true },
  ] satisfies Array<{
    tools: NonNullable<OpenClawConfig["tools"]>;
    memoryTools?: string[];
    memoryFacts?: string[];
    memoryOperations?: string[];
    memoryEnabled?: boolean;
    pluginId?: string;
    factsThrow?: boolean;
    saved: boolean;
  }>)(
    "applies persistence policy $tools (saved: $saved) to manual and automatic resets",
    async (testCase) => {
      const { tools, saved } = testCase;
      const names = ("memoryTools" in testCase ? testCase.memoryTools : undefined) ?? [
        "memory_search",
        "memory_get",
      ];
      const registry = createEmptyPluginRegistry();
      const pluginId = ("pluginId" in testCase && testCase.pluginId) || "test-memory";
      const facts = "memoryFacts" in testCase ? testCase.memoryFacts : undefined;
      const operations = "memoryOperations" in testCase ? testCase.memoryOperations : undefined;
      const enabled = "memoryEnabled" in testCase ? testCase.memoryEnabled : undefined;
      const capability: MemoryPluginCapability = facts
        ? {
            toolNamesForAgent: ({ config, agentId }) => {
              if ("factsThrow" in testCase && testCase.factsThrow) {
                throw new Error("Memory backend unavailable");
              }
              return isMemorySearchEnabled(config, agentId) ? facts : [];
            },
          }
        : {};
      if (names.length > 0) {
        registry.memoryCapabilities.push({ pluginId, capability });
        registry.tools.push({
          pluginId,
          names,
          factory: () => [],
          source: "test-memory",
          optional: false,
        });
      }
      for (const boundary of [
        { type: "command", action: "new" },
        { type: "command", action: "reset" },
        { type: "session", action: "auto-reset" },
      ] as const) {
        const workspaceDir = createCaseWorkspace();
        const cfg: OpenClawConfig = {
          agents: {
            entries: {
              reader: {
                workspace: workspaceDir,
                tools,
                ...(enabled === undefined ? {} : { memory: { search: { enabled } } }),
              },
            },
          },
          session: { store: path.join(workspaceDir, "sessions.json") },
        };
        const metadataSnapshot = createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: pluginId,
              rootDir: path.join(workspaceDir, "plugin"),
              contracts: { tools: names },
              toolMetadata: Object.fromEntries(
                names.map(
                  (name) =>
                    [
                      name,
                      { profiles: ["coding" as const], policyOperations: operations },
                    ] as const,
                ),
              ),
            },
          ],
        });
        setPluginRuntimeLoadContext(registry, {
          rawConfig: cfg,
          config: cfg,
          activationSourceConfig: cfg,
          autoEnabledReasons: {},
          workspaceDir,
          env: {},
          logger: console,
          metadataSnapshot,
          manifestRegistry: metadataSnapshot.manifestRegistry,
        });
        const event = createHookEvent(boundary.type, boundary.action, "agent:reader:main", {
          agentId: "reader",
          cfg,
          workspaceDir,
          sessionEntry: {
            sessionId: "policy-session",
            modelProvider: "test-provider",
            model: "test-model",
          },
          previousSessionMemory: {
            status: "available",
            content: "user: Synthetic retained excerpt",
            originClass: "agent",
          },
          reason: "idle",
        });
        await withPluginRuntimeRegistryScope(registry, async () => {
          await handler(event);
          await flushSessionMemoryWritesForTest();
        });
        if (saved) {
          const files = await fs.readdir(path.join(workspaceDir, "memory"));
          await expect(
            Promise.all(files.map((file) => readMemory(workspaceDir, file))),
          ).resolves.toEqual([expect.stringContaining("user: Synthetic retained excerpt")]);
        } else {
          await expectPathMissing(path.join(workspaceDir, "memory"));
        }
      }
    },
  );

  it.each([
    { type: "command", action: "new", sessionKey: "agent:main:dashboard:incognito-new" },
    { type: "session", action: "auto-reset", sessionKey: "agent:main:dashboard:incognito-idle" },
    { type: "command", action: "reset", sessionKey: "agent:main:private", incognito: true },
  ] as const)("does not capture Incognito $type:$action memory ($sessionKey)", async (testCase) => {
    const workspaceDir = createCaseWorkspace();
    const event = createHookEvent(testCase.type, testCase.action, testCase.sessionKey, {
      agentId: "main",
      workspaceDir,
      sessionEntry: { sessionId: "private-session", incognito: "incognito" in testCase },
      previousSessionMemory: {
        status: "available",
        content: "SYNTHETIC_INCOGNITO_MEMORY_SENTINEL",
        originClass: "agent",
      },
      reason: "idle",
    });
    const eventKey = `${testCase.type}:${testCase.action}`;
    registerInternalHook(eventKey, handler);
    try {
      await triggerInternalHook(event);
      await flushSessionMemoryWritesForTest();
      await expectPathMissing(path.join(workspaceDir, "memory"));
    } finally {
      unregisterInternalHook(eventKey, handler);
    }
  });

  it("skips commands other than new", async () => {
    const tempDir = createCaseWorkspace();
    const event = createHookEvent("command", "help", "agent:main:main", {
      workspaceDir: tempDir,
    });
    await handler(event);
    await expectPathMissing(path.join(tempDir, "memory"));
  });

  it("records and warns when transcript loading fails after reset capture", async () => {
    const sessionKey = "agent:main:main";
    const reason = "projection unavailable";
    vi.mocked(captureSessionMemoryTranscript).mockResolvedValueOnce({
      status: "unavailable",
      reason,
    });
    warn.mockClear();
    const { memoryContent } = await runNew({ sessionId: "unavailable-transcript" });
    expect(warn).toHaveBeenCalledWith("Session transcript unavailable for memory capture", {
      sessionKey,
      error: reason,
    });
    expect(memoryContent).toContain(
      `## Conversation Summary\n\n> Transcript content was unavailable: ${JSON.stringify(reason)}`,
    );
  });

  it("fills the configured memory window past ineligible tail messages", async () => {
    const tempDir = createCaseWorkspace();
    const { memoryContent } = await runNew({
      tempDir,
      sessionId: "sqlite-filtered-tail",
      events: [
        message("user", "User context"),
        message("assistant", "Assistant context"),
        ...Array.from({ length: 20 }, (_, index) =>
          message("toolResult", `ignored tool result ${index}`),
        ),
        message("assistant", "NO_REPLY"),
      ],
      cfg: {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: { "session-memory": { enabled: true, messages: 2 } },
          },
        },
      },
    });
    expect(memoryContent).toContain('user: "User context"');
    expect(memoryContent).toContain('assistant: "Assistant context"');
    expect(memoryContent).not.toContain("ignored tool result");
    expect(memoryContent).not.toContain("NO_REPLY");
  });

  it("does not call the model provider for a filename slug by default", async () => {
    const events = [message("user", "Hello there"), message("assistant", "Hi! How can I help?")];
    const generateSlug = vi.mocked(runEmbeddedAgent);
    generateSlug.mockClear();
    await withEnvAsync(
      {
        NODE_ENV: "production",
        OPENCLAW_TEST_FAST: undefined,
        VITEST: undefined,
        VITEST_POOL_ID: undefined,
        VITEST_WORKER_ID: undefined,
      },
      async () => {
        const { files } = await runNew({ events });
        expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}-\d{4}\.md$/);
      },
    );
    expect(generateSlug).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "04", "2025-12-31", "2330", "23:30:15"],
    ["Asia/Jakarta", "18", "2026-01-02", "0130", "01:30:15"],
  ] as const)(
    "uses timezone %s (host fallback when unset) for filename and header",
    async (userTimezone, hour, date, slug, time) => {
      await withEnvAsync({ TZ: "America/New_York" }, async () => {
        const { files, memoryContent } = await runNew({
          userTimezone,
          timestamp: new Date(`2026-01-01T${hour}:30:15.000Z`),
        });
        expect(files).toEqual([`${date}-${slug}.md`]);
        expect(memoryContent).toMatch(
          new RegExp(`^# Session: ${date} ${time} ${userTimezone ?? "America/New_York"}`),
        );
        expect(memoryContent).not.toContain("# Session: 2026-01-01 04:30:15 UTC");
      });
    },
  );

  it("keeps same-minute fallback timestamp captures by adding a filename suffix", async () => {
    await withEnvAsync({ TZ: "UTC" }, async () => {
      const tempDir = createCaseWorkspace();
      const timestamp = new Date("2026-01-01T04:30:15.000Z");
      await runNew({ tempDir, timestamp, sessionId: "first-session" });
      const { files } = await runNew({ tempDir, timestamp, sessionId: "second-session" });
      expect(files.toSorted()).toEqual(["2026-01-01-0430-2.md", "2026-01-01-0430.md"]);
      await expect(readMemory(tempDir, "2026-01-01-0430.md")).resolves.toContain(
        "- **Session ID**: first-session",
      );
      await expect(readMemory(tempDir, "2026-01-01-0430-2.md")).resolves.toContain(
        "- **Session ID**: second-session",
      );
    });
  });

  it("prefers workspaceDir from hook context when sessionKey points at main", async () => {
    const mainWorkspace = createCaseWorkspace();
    const naviWorkspace = createCaseWorkspace();
    const { files, memoryContent } = await runNew({
      tempDir: naviWorkspace,
      cfg: {
        agents: {
          defaults: { workspace: mainWorkspace },
          entries: { navi: { workspace: naviWorkspace } },
        },
      } satisfies OpenClawConfig,
      workspaceDirOverride: naviWorkspace,
      sessionId: "navi-session",
      events: [message("user", "Navi request"), message("assistant", "Navi response")],
    });
    expect(files.length).toBe(1);
    expect(memoryContent).toContain('user: "Navi request"');
    expect(memoryContent).toContain('assistant: "Navi response"');
    expect(memoryContent).toContain("- **Session Key**: agent:navi:main");
    await expectPathMissing(path.join(mainWorkspace, "memory"));
  });
});
