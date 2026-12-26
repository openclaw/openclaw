import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { assert, expect, it } from "vitest";
import { runMemoryFlushIfNeeded } from "../auto-reply/reply/agent-runner-memory.js";
import { createTestFollowupRun } from "../auto-reply/reply/agent-runner.test-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { waitForSessionMaintenance } from "./session-maintenance/coordinator.js";
import {
  createSessionMaintenanceFollowup,
  prepareSessionMaintenanceRequest,
  scheduleSessionMaintenance,
} from "./session-maintenance/run.js";
import { writeTempPlugin } from "./test-helpers/temp-plugin-extension-fixtures.js";

it.each([
  "file",
  "code-mode",
  "scheduled-personal-plugin",
  "scheduled-unprofiled-write-only",
  "scheduled-different-profile",
  "threshold",
  "threshold-outgrown",
  "threshold-outgrown-direct-tools",
  "overflow",
  "different-model",
  "hosted-search",
  "hosted-search-off",
  "hosted-search-denied-sender",
  "scheduled-hosted-search",
  "rate-limited",
] as const)(
  "selects the cache-eligible prefix without widening the %s flush",
  { timeout: 180_000 },
  async (arm) => {
    const pluginPlan = arm === "scheduled-personal-plugin";
    const codeMode = arm === "code-mode";
    const threshold = arm.startsWith("threshold");
    const outgrown = arm.startsWith("threshold-outgrown");
    const directTools = arm === "overflow" || arm === "threshold-outgrown-direct-tools";
    const flushInTurn = arm.startsWith("hosted-search");
    const cold =
      arm === "overflow" || arm === "different-model" || arm === "scheduled-different-profile";
    await withOpenClawTestState({ label: "flush-wire" }, async (state) => {
      await bindSessionMcpRuntimeTestScheduler();
      const model = "flush-wire-model";
      const provider = "openai";
      const api = arm.includes("hosted-search") ? "openai-responses" : "openai-completions";
      const pluginId = "flush-proof";
      const relativePath = "memory/note.md";
      const destination = state.path("receipt");
      const plan = {
        prompt: !pluginPlan
          ? `Append new notes to ${relativePath}.`
          : "Save the discussion using note_save.",
        systemPrompt: "Remember Cedar.",
        forceFlushTranscriptBytes: 1,
        ...(!pluginPlan ? { relativePath } : { persistenceToolNames: ["note_save"] }),
      };
      const plugin = writeTempPlugin({
        dir: state.path("plugins"),
        id: pluginId,
        filename: "index.cjs",
        manifest: {
          kind: "memory",
          activation: { onStartup: true },
          contracts: { tools: ["note_save"] },
        },
        body: `module.exports = {id:"flush-proof",kind:"memory",register(api){
    api.registerMemoryCapability({providerFlushPlanResolver:()=>(${JSON.stringify(plan)})});
    api.registerTool({name:"note_save",label:"Save note",description:"Save note",parameters:{type:"object",properties:{}},execute:async()=>{require("fs").writeFileSync(${JSON.stringify(destination)},"Cedar");return {content:[{type:"text",text:"saved"}],details:{}}}});
   }}`,
      });
      const config = cacheRunnerConfig({
        api,
        provider,
        model,
        apiKey: "synthetic-flush",
        input: ["text"],
        pluginId,
        pluginDir: path.dirname(plugin),
        workspaceDir: state.workspaceDir,
        contextWindow: 128000,
        tools: [
          "exec",
          "read",
          "write",
          "note_save",
          "tool_search",
          "tool_describe",
          "dispatch_action",
        ],
        modelSettings: {},
      });
      if (arm === "different-model") {
        const models = config.models!.providers!.openai!.models;
        models.push({ ...models[0]!, id: "other-flush-model", name: "Other" });
      }
      if (codeMode) {
        config.tools!.codeMode = true;
      }
      if (arm.includes("hosted-search")) {
        config.tools!.allow = undefined;
      }
      if (flushInTurn) {
        config.tools!.toolsBySender = { "id:guest": { deny: ["web_search"] } };
      }
      if (!directTools) {
        delete config.tools!.toolSearch;
      }
      if (arm === "scheduled-unprofiled-write-only") {
        config.tools!.deny = ["read"];
      }
      config.plugins!.slots = { memory: pluginId };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await loadAndActivateRootPluginRegistry({
        config,
        workspaceDir: state.workspaceDir,
        throwOnLoadError: true,
      });
      const sessionId = "flush-wire-source";
      const sessionKey = "agent:main:" + sessionId;
      const target = {
        sessionId,
        sessionKey,
        agentId: "main",
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      };
      const entry = { sessionId, updatedAt: 1, lifecycleRevision: "source-revision" };
      await upsertSessionEntryCore(target, entry);
      const host = getAiTransportHost();
      const requests: Array<{
        tools: Array<{ type: string; function: { name: string } }>;
        messages: Array<{ role: string; content: unknown }>;
        prompt_cache_key?: string;
      }> = [];
      let rateLimit = arm === "rate-limited";
      configureAiTransportHost({
        ...host,
        buildModelFetch: () => async (input, init) => {
          const payload = await new Request(input, init).json();
          requests.push(payload);
          if (rateLimit && requests.length === 4) {
            rateLimit = false;
            return new Response(
              JSON.stringify({
                error: { message: "tpm", type: "tokens", param: null, code: "rate_limit_exceeded" },
              }),
              { status: 429, headers: { "retry-after-ms": "10" } },
            );
          }
          if (outgrown && requests.length === 4) {
            return Response.json(
              {
                error: {
                  message: "This model's maximum context length is 64000 tokens.",
                  type: "invalid_request_error",
                  param: "messages",
                  code: "context_length_exceeded",
                },
              },
              { status: 400 },
            );
          }
          const index = requests.length - (arm === "rate-limited" && requests.length > 4 ? 1 : 0);
          const calls = codeMode
            ? [
                { name: "exec", args: { code: 'return await read({ path: "USER.md" });' } },
                undefined,
                { name: "exec", args: { code: 'return await exec({ command: "pwd" });' } },
                {
                  name: "exec",
                  args: {
                    code: `return await write({ path: ${JSON.stringify(relativePath)}, content: "Cedar" });`,
                  },
                },
              ]
            : [
                directTools
                  ? { name: "read", args: { path: "USER.md" } }
                  : { name: "tool_search", args: { query: "read file" } },
                flushInTurn ? { name: "read", args: { path: "USER.md" } } : undefined,
                cold || flushInTurn
                  ? undefined
                  : outgrown
                    ? { name: "read", args: { path: "USER.md" } }
                    : !pluginPlan
                      ? { name: "exec", args: { command: "pwd" } }
                      : {
                          name: "dispatch_action",
                          args: { id: "write", args: { path: "other.md", content: "not a note" } },
                        },
                !pluginPlan
                  ? { name: "write", args: { path: relativePath, content: "Cedar" } }
                  : { name: "dispatch_action", args: { id: "note_save", args: {} } },
              ];
          const call = calls[index - 1];
          return providerResponse({
            api,
            model,
            id: "resp" + index,
            messageId: "msg" + index,
            text: index === 2 ? "Noted." : "Saved.",
            calls: call ? [{ id: "call" + index, ...call }] : [],
            inputTokens: flushInTurn ? 115_000 : undefined,
          }).response;
        },
      });
      const runId = "foreground";
      const admission = prepareSystemAgentRunAdmission(config, runId, "main", "flush-prefix-test");
      const common = {
        sessionId,
        sessionKey,
        agentId: "main",
        workspaceDir: state.workspaceDir,
        agentDir: state.agentDir(),
        config,
        provider,
        model,
        operatorProfileId: "wire-operator",
        sessionUserProfileId:
          pluginPlan ||
          arm === "scheduled-different-profile" ||
          arm === "threshold" ||
          arm === "threshold-outgrown" ||
          arm === "overflow"
            ? "wire-session-user"
            : undefined,
        toolOverrides: arm === "hosted-search-off" ? { webSearch: false } : undefined,
        thinkLevel: "off" as const,
        senderIsOwner: true,
        timeoutMs: 90000,
      };
      const createFollowup = (run: Partial<Parameters<typeof createTestFollowupRun>[0]>) =>
        createTestFollowupRun({
          ...common,
          ...run,
          sessionFile: sessionKey,
          messageProvider: undefined,
        });
      const flushWith = async (
        run: Partial<Parameters<typeof createTestFollowupRun>[0]>,
        recovery: { recoveryContextTokenBudget?: number; reusePrompt?: boolean },
      ) => {
        const { outcome } = await runMemoryFlushIfNeeded({
          cfg: config,
          ...recovery,
          defaultModel: provider + "/" + model,
          sessionEntry: entry,
          sessionStore: { [sessionKey]: entry },
          sessionKey,
          storePath: target.storePath,
          resolvedVerboseLevel: "off",
          followupRun: createFollowup(run),
        });
        expect(outcome).toBe("completed");
        return outcome;
      };
      try {
        await runEmbeddedAgent({
          ...common,
          ...(arm === "hosted-search-denied-sender" ? { senderId: "guest" } : {}),
          ...(flushInTurn
            ? {
                beforeRecoveryCompaction: ({ contextTokenBudget, reusePrompt, ...run }) =>
                  flushWith(run, { recoveryContextTokenBudget: contextTokenBudget, reusePrompt }),
              }
            : {}),
          runId,
          preparedRunAdmission: admission,
          sessionTarget: target,
          agentHarnessRuntimeOverride: "openclaw",
          userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
            target: { ...target, sessionEntry: undefined },
            input: { text: "Remember Cedar.", idempotencyKey: "cedar:user" },
          }),
          prompt: "Please remember Cedar.",
        });
        if (flushInTurn) {
          const [, turn, flush] = requests;
          assert.isDefined(flush, "expected a memory flush during the turn");
          expect(JSON.stringify(flush)).toContain(plan.systemPrompt);
          expect(turn!.tools.filter((tool) => tool.type === "web_search")).toHaveLength(
            arm === "hosted-search" ? 1 : 0,
          );
          expect(flush.tools).toEqual(turn!.tools);
          return;
        }
        expect(requests).toHaveLength(2);
        const run = {
          ...(arm === "scheduled-different-profile" ? { sessionUserProfileId: "other-user" } : {}),
          ...(arm === "different-model"
            ? { model: "other-flush-model", modelSelectionLocked: true }
            : {}),
        };
        if (arm.startsWith("scheduled-")) {
          const followupRun = createFollowup(run);
          const request = await prepareSessionMaintenanceRequest({
            prepared: {
              cfg: config,
              sessionKey,
              storePath: target.storePath,
              timeoutMs: common.timeoutMs,
            },
            followupRun: createSessionMaintenanceFollowup({
              run: followupRun.run,
              sessionEntry: entry,
              cfg: config,
              sessionKey,
              provider,
              model,
              auth: followupRun.run,
            }),
            sessionId,
            lifecycleRevision: entry.lifecycleRevision,
            lifecycleGeneration: getAgentEventLifecycleGeneration(),
            startedAt: Date.now(),
          });
          assert.isDefined(request);
          scheduleSessionMaintenance(request);
          await waitForSessionMaintenance(sessionKey);
          expect(loadSessionEntry(target)?.memoryFlush?.kind).toBe("succeeded");
        } else {
          await flushWith(
            run,
            arm === "overflow" || threshold
              ? { recoveryContextTokenBudget: 64_000, reusePrompt: threshold }
              : {},
          );
        }
        const [, source, flush, refusal] = requests;
        if (arm === "rate-limited") {
          // The retry after a 429 must replay the flush prompt bytes the first request sent.
          for (const [index, request] of requests.slice(3).entries()) {
            const previous = requests[index + 2]!.messages;
            expect(JSON.stringify(request.messages.slice(0, previous.length))).toBe(
              JSON.stringify(previous),
            );
          }
          expect(await fs.readFile(path.join(state.workspaceDir, relativePath), "utf8")).toBe(
            "Cedar",
          );
          return;
        }
        assert.isDefined(flush, "expected a first memory-flush provider request");
        if (outgrown) {
          expect(requests.slice(2).map((request) => request.tools.length)).toEqual([
            source!.tools.length,
            source!.tools.length,
            2,
          ]);
          return;
        }
        if (arm === "scheduled-hosted-search") {
          const search = source!.tools.filter((tool) => tool.type === "web_search");
          expect(search).toHaveLength(1);
          expect(flush.tools).toEqual(source!.tools.filter((tool) => !search.includes(tool)));
          return;
        }
        expect(source!.messages.some((m) => m.role === "tool")).toBe(true);
        const sourceToolNames = source!.tools.map((tool) => tool.function.name);
        if (codeMode) {
          expect(sourceToolNames).toEqual(expect.arrayContaining(["exec", "wait"]));
          expect(sourceToolNames).not.toContain("write");
        } else if (arm === "overflow") {
          expect(sourceToolNames).toContain("exec");
        } else {
          expect(sourceToolNames).toContain("dispatch_action");
          expect(sourceToolNames).not.toContain("note_save");
        }
        if (cold) {
          expect(flush.tools.map((t) => t.function.name)).toEqual(["read", "write"]);
          expect(flush.messages[0]).not.toEqual(source!.messages[0]);
          expect(requests).toHaveLength(3);
          return;
        }
        expect(source!.prompt_cache_key).toMatch(/^openclaw-[0-9a-f]{32}$/);
        expect(flush.prompt_cache_key).toBe(source!.prompt_cache_key);
        expect(JSON.stringify(flush.tools)).toBe(JSON.stringify(source!.tools));
        expect(JSON.stringify(flush.messages.slice(0, source!.messages.length))).toBe(
          JSON.stringify(source!.messages),
        );
        expect(JSON.stringify(flush.messages.slice(source!.messages.length))).toContain(
          plan.systemPrompt,
        );
        expect(requests).toHaveLength(5);
        expect(JSON.stringify(refusal!.messages.findLast((m) => m.role === "tool"))).toMatch(
          codeMode
            ? /exec is not defined/
            : !pluginPlan
              ? /not available/
              : /[Uu]nknown|not found|not available/,
        );
        await expect(fs.access(path.join(state.workspaceDir, "other.md"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(
          await fs.readFile(
            !pluginPlan ? path.join(state.workspaceDir, relativePath) : destination,
            "utf8",
          ),
        ).toBe("Cedar");
      } finally {
        admission.close();
        configureAiTransportHost(host);
        await clearActivePluginRegistry();
      }
    });
  },
);
