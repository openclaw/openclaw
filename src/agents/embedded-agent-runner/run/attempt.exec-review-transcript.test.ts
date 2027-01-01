import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../../../packages/agent-core/src/internal-hooks.js";
import { resolveInternalSessionEffectsIdentity } from "../../../config/sessions/internal-session-key.js";
import * as diagnostics from "../../../logging/code-mode-diagnostic.js";
import { readNestedToolActivity } from "../../../sessions/nested-tool-activity.js";
import { createFixtureSkillEntry } from "../../../skills/test-support/test-helpers.js";
import { wrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.js";
import { Agent, type AgentEvent } from "../../runtime/index.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createQueuedAssistantStream } from "../../test-helpers/assistant-event-stream.test-support.js";
import { formatToolExecutionGatedMessage } from "../../tool-policy-shared.js";
import { isToolResultError } from "../../tool-result-error.js";
import { createToolSearchTools } from "../../tool-search.js";
import { createAgentsWaitTool } from "../../tools/agents-wait-tool.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { createInstalledSkillTools } from "../../tools/installed-skill-tools.js";
import { createSessionsSpawnTool } from "../../tools/sessions-spawn-tool.js";
import { createAgentBackedAttemptSession } from "./attempt-agent.test-support.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";

const { hoisted, runAttempt, tempPaths } = useContextEngineAttemptHarness(
  "agent:main:exec-review-transcript",
);

const skillsPrompt =
  "<available_skills><skill><name>demo</name><description>demo</description><location>/skills/demo/SKILL.md</location></skill></available_skills>";
function enableSkills() {
  hoisted.prepareWorkspaceSkillsMock.mockResolvedValue([createFixtureSkillEntry("demo")]);
  hoisted.resolveSkillsPromptForRunMock.mockReturnValue(skillsPrompt);
}
function createTool(name: string, execute: AnyAgentTool["execute"]): AnyAgentTool {
  return { name, label: name, description: name, execute, parameters: Type.Object({}) };
}
const ok = () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined });
const fulfilledText = (text: unknown) => ({ status: "fulfilled", value: { content: [{ text }] } });
async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skills-policy-"));
  tempPaths.push(dir);
  return dir;
}
function sessionTool(name: string) {
  return expectDefined(
    (
      (hoisted.createAgentSessionMock.mock.calls.at(-1)?.[0].customTools ?? []) as AnyAgentTool[]
    ).find((tool) => tool.name === name),
    "expected tool",
  );
}
function run({
  sessionKey = "agent:main:main",
  sessionPrompt,
  ...attemptOverrides
}: NonNullable<NonNullable<Parameters<typeof runAttempt>[0]>["attemptOverrides"]> &
  Pick<NonNullable<Parameters<typeof runAttempt>[0]>, "sessionPrompt"> & { sessionKey?: string }) {
  return runAttempt({ sessionKey, sessionPrompt, attemptOverrides });
}
it("keeps draft-review skill reads gated without changing source bytes", async () => {
  const sessionRoot = await tempDir();
  const transcriptFile = path.join(sessionRoot, "transcript.jsonl"),
    storeFile = path.join(sessionRoot, "sessions.json");
  const transcript = '{"type":"message","message":{"role":"user","content":"seed"}}\n',
    store = '{"agent:main:main":{"sessionId":"embedded-session"}}\n';
  await fs.writeFile(transcriptFile, transcript);
  await fs.writeFile(storeFile, store);
  const execute = vi.fn(async () => ok());
  enableSkills();
  hoisted.createOpenClawCodingToolsMock.mockReturnValue(
    ["skill_workshop", "message", "read"].map((name) => createTool(name, execute)),
  );
  const session = resolveInternalSessionEffectsIdentity({
    agentId: "main",
    runId: "skill-workshop-review:read-only",
  });
  let result: unknown;
  await run({
    sessionKey: session.sessionKey,
    sessionPrompt: async () => {
      result = await sessionTool("read").execute("denied-read", {});
    },
    disableTools: false,
    disableToolSearch: true,
    disableMessageTool: false,
    reasoningLevel: "on",
    sessionId: session.sessionId,
    sandboxSessionKey: "agent:main:main",
    promptCacheKey: "foreground-cache-prefix",
    sessionFile: transcriptFile,
    sessionTarget: { agentId: "main", ...session, storePath: storeFile },
    sessionPersistence: "detached",
    toolExecutionAllow: ["skill_workshop"],
    inputProvenance: {
      kind: "internal_system",
      sourceTool: "session_fork",
      sourceSessionKey: "agent:main:main",
    },
    disableTrajectory: true,
    verboseLevel: "off",
    trigger: "user",
  });
  expect(result).toMatchObject({
    content: [{ text: formatToolExecutionGatedMessage("read", ["skill_workshop"]) }],
  });
  expect(execute).not.toHaveBeenCalled();
  expect(await fs.readFile(transcriptFile, "utf8")).toBe(transcript);
  expect(await fs.readFile(storeFile, "utf8")).toBe(store);
});
it.each(["read", "skill_workshop"])("gates skills.list with only %s", async (allowed) => {
  using failure = vi.spyOn(diagnostics, "logCodeModeFailure");
  enableSkills();
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) =>
    createInstalledSkillTools(options?.installedSkills ?? []),
  );
  let result: unknown;
  await run({
    sessionKey: "agent:main:skill-read-denied",
    sessionPrompt: async () => {
      result = await sessionTool("exec").execute("denied-skills", {
        title: "Check installed skill access",
        code: "return await skills.list();",
      });
    },
    disableTools: false,
    toolExecutionAllow: [allowed],
    config: { tools: { codeMode: true } },
  });
  expect(result).toMatchObject({
    details: {
      status: "completed",
      value: {
        gated: true,
        message: formatToolExecutionGatedMessage("skills_search", [allowed]),
      },
    },
  });
  expect(failure).not.toHaveBeenCalled();
});
it("returns gated guidance for Code Mode skill search and read outside the execution allowlist", async () => {
  enableSkills();
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) =>
    createInstalledSkillTools(options?.installedSkills ?? []),
  );
  let result: unknown;
  await run({
    sessionKey: "agent:main:skill-read-gated",
    sessionPrompt: async () => {
      result = await sessionTool("exec").execute("gated-skills", {
        title: "Check gated skill search and read",
        code: 'return { read: await skills.read("demo"), search: await skills.search("demo", 1) };',
      });
    },
    disableTools: false,
    toolExecutionAllow: ["read"],
    config: { tools: { codeMode: true } },
  });
  expect(result).toMatchObject({
    details: {
      status: "completed",
      value: {
        read: {
          gated: true,
          message: formatToolExecutionGatedMessage("skills_read", ["read"]),
        },
        search: {
          gated: true,
          message: formatToolExecutionGatedMessage("skills_search", ["read"]),
        },
      },
    },
  });
});
it("returns gated guidance for Code Mode skill search and read when review omits skill bindings", async () => {
  enableSkills();
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) =>
    createInstalledSkillTools(options?.installedSkills ?? []),
  );
  let result: unknown;
  await run({
    sessionKey: "agent:main:skill-read-unbound-gated",
    sessionPrompt: async () => {
      result = await sessionTool("exec").execute("unbound-gated-skills", {
        title: "Check unbound gated skill search and read",
        code: 'return { read: await skills.read("demo"), search: await skills.search("demo", 1) };',
      });
    },
    disableTools: false,
    toolExecutionAllow: ["skill_workshop"],
    config: { tools: { codeMode: true } },
  });
  expect(result).toMatchObject({
    details: {
      status: "completed",
      value: {
        read: {
          gated: true,
          message: formatToolExecutionGatedMessage("skills_read", ["skill_workshop"]),
        },
        search: {
          gated: true,
          message: formatToolExecutionGatedMessage("skills_search", ["skill_workshop"]),
        },
      },
    },
  });
});
it("gates catalog-hidden tools during review while skill_workshop stays callable", async () => {
  const sessionManager = SessionManager.inMemory();
  const executed: string[] = [];
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    return [
      ...createToolSearchTools({
        config: options?.config,
        runtimeConfig: options?.config,
        catalogRef: options?.toolSearchCatalogRef,
        executeTool: options?.toolSearchCatalogExecutor,
      }),
      ...["skill_workshop", "read"].map((name) =>
        createTool(name, async () => {
          executed.push(name);
          return ok();
        }),
      ),
    ];
  });
  let outcomes: PromiseSettledResult<unknown>[] = [];
  await run({
    sessionPrompt: async () => {
      const toolCall = sessionTool("dispatch_action");
      outcomes = await Promise.allSettled([
        toolCall.execute("call-read", { id: "read" }),
        toolCall.execute("call-workshop", { id: "skill_workshop" }),
      ]);
    },
    config: { tools: { toolSearch: { enabled: true, mode: "tools" } } },
    disableTools: false,
    sessionManager,
    sessionPersistence: "detached",
    toolExecutionAllow: ["skill_workshop"],
  });
  expect(executed).toEqual(["skill_workshop"]);
  const denial = formatToolExecutionGatedMessage("read", ["skill_workshop"]);
  expect(outcomes).toMatchObject([
    fulfilledText(expect.stringContaining(denial)),
    { status: "fulfilled" },
  ]);
});

function runDeniedAttempt({
  sessionKey = "agent:main:main",
  createSession,
  ...attemptOverrides
}: NonNullable<NonNullable<Parameters<typeof runAttempt>[0]>["attemptOverrides"]> &
  Pick<NonNullable<Parameters<typeof runAttempt>[0]>, "createSession"> & { sessionKey?: string }) {
  return runAttempt({
    sessionKey,
    createSession,
    attemptOverrides: { disableTools: false, ...attemptOverrides },
  });
}
it.each([
  ["direct spawn", "sessions_spawn", undefined],
  ["raw catalog wait", "agents_wait", 'return await agents_wait({ ids: ["child"] });'],
] as const)(
  "does not enter the original preparer or action through denied %s",
  async (_mode, toolName, code) => {
    const sessionManager = SessionManager.inMemory();
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    const prepare = vi.fn(async (args: unknown) => args);
    const native =
      toolName === "sessions_spawn"
        ? createSessionsSpawnTool({ agentSessionKey: "agent:main:main", config: {} })
        : createAgentsWaitTool({ agentSessionKey: "agent:main:main" });
    native.execute = execute;
    native.prepareBeforeToolCallParams = prepare;
    const source = wrapToolWithBeforeToolCallHook(native);
    expect(getInternalToolExecutionPreparer(source)).toBeDefined();
    hoisted.createOpenClawCodingToolsMock.mockReturnValue([source]);
    const outcomes: Extract<AgentEvent, { type: "tool_execution_end" }>[] = [];
    const call = {
      type: "toolCall" as const,
      id: "denied",
      name: code ? "exec" : toolName,
      arguments: code
        ? { title: "Inspect denied action", code }
        : toolName === "sessions_spawn"
          ? { task: "inspect" }
          : { ids: ["child"] },
    };
    await runDeniedAttempt({
      contextTokenBudget: 8_192,
      toolExecutionAllow: ["read"],
      sessionManager,
      config: { tools: { codeMode: Boolean(code), toolSearch: false } },
      createSession: () =>
        createAgentBackedAttemptSession((model, allTools) => {
          expect(allTools.map((tool) => tool.name)).toContain(code ? "exec" : toolName);
          let turn = 0;
          const agent = new Agent({
            initialState: { model, tools: allTools },
            afterToolCall: async ({ result, isError }) => ({
              isError: isError || isToolResultError(result),
            }),
            streamFn: () => {
              const first = turn++ === 0;
              const message = makeAgentAssistantMessage({
                content: first ? [call] : [{ type: "text", text: "Denied as expected." }],
                api: model.api,
                provider: model.provider,
                model: model.id,
                stopReason: first ? "toolUse" : "stop",
              });
              return createQueuedAssistantStream((push) => {
                push({ type: "done", reason: first ? "toolUse" : "stop", message });
              });
            },
          });
          agent.subscribe((event) => {
            if (event.type === "tool_execution_end") {
              outcomes.push(event);
            }
          });
          return agent;
        }),
    });
    const outcome = outcomes.find((event) => event.toolName === (code ? "exec" : toolName));
    const denial = formatToolExecutionGatedMessage(toolName, ["read"]);
    const activities = sessionManager.getEntries().flatMap((entry) => {
      const activity = entry.type === "message" && readNestedToolActivity(entry.message);
      return activity ? [activity.details] : [];
    });
    if (code) {
      expect(activities).toEqual([expect.objectContaining({ toolName })]);
    } else {
      expect(outcome).toMatchObject({
        isError: false,
        result: { content: [expect.objectContaining({ text: denial })] },
      });
      expect(activities).toEqual([]);
    }
    expect(prepare).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  },
);
