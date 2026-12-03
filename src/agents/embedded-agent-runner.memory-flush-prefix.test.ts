import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { expect, it } from "vitest";
import { runMemoryFlushIfNeeded } from "../auto-reply/reply/agent-runner-memory.js";
import { createTestFollowupRun } from "../auto-reply/reply/agent-runner.test-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { writeTempPlugin } from "./test-helpers/temp-plugin-extension-fixtures.js";

it.each(["file", "write-only", "plugin", "overflow", "different-model"] as const)(
  "selects the cache-eligible prefix without widening the %s flush",
  { timeout: 180_000 },
  async (arm) => {
    const pluginPlan = arm === "plugin";
    const cold = arm === "overflow" || arm === "different-model";
    await withOpenClawTestState({ label: "flush-wire" }, async (state) => {
      await bindSessionMcpRuntimeTestScheduler();
      const model = "flush-wire-model";
      const provider = "openai";
      const api = "openai-completions";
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
      delete config.tools!.toolSearch; // Use the built-in profile, not the direct-schema opt-out.
      if (arm === "write-only") {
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
      const entry = { sessionId, updatedAt: 1 };
      await upsertSessionEntryCore(target, entry);
      const host = getAiTransportHost();
      const requests: Array<{
        tools: Array<{ function: { name: string } }>;
        messages: Array<{ role: string; content: unknown }>;
        prompt_cache_key?: string;
      }> = [];
      configureAiTransportHost({
        ...host,
        buildModelFetch: () => async (input, init) => {
          const payload = await new Request(input, init).json();
          requests.push(payload);
          const index = requests.length;
          const calls = [
            { name: "tool_search", args: { query: "read file" } },
            undefined,
            cold
              ? undefined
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
        thinkLevel: "off" as const,
        senderIsOwner: true,
        timeoutMs: 90000,
      };
      try {
        await runEmbeddedAgent({
          ...common,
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
        expect(requests).toHaveLength(2);
        const outcome = await runMemoryFlushIfNeeded({
          cfg: config,
          ...(arm === "overflow" ? { recoveryContextTokenBudget: 64_000 } : {}),
          defaultModel: provider + "/" + model,
          sessionEntry: entry,
          sessionStore: { [sessionKey]: entry },
          sessionKey,
          storePath: target.storePath,
          resolvedVerboseLevel: "off",
          followupRun: createTestFollowupRun({
            ...common,
            ...(arm === "different-model"
              ? { model: "other-flush-model", modelSelectionLocked: true }
              : {}),
            sessionFile: sessionKey,
            messageProvider: undefined,
          }),
        });
        expect(requests, outcome.outcome).toHaveLength(cold ? 3 : 5);
        const [, source, flush, refusal] = requests;
        expect(source!.messages.some((m) => m.role === "tool")).toBe(true);
        expect(source!.tools.map((t) => t.function.name)).toContain("dispatch_action");
        expect(source!.tools.map((t) => t.function.name)).not.toContain("note_save");
        if (cold) {
          expect(flush!.tools.map((t) => t.function.name)).toEqual(["read", "write"]);
          expect(flush!.messages[0]).not.toEqual(source!.messages[0]);
          expect(outcome.outcome).toBe("completed");
          return;
        }
        expect(source!.prompt_cache_key).toBe(sessionId + ":0");
        expect(flush!.prompt_cache_key).toBe(source!.prompt_cache_key);
        expect(JSON.stringify(flush!.tools)).toBe(JSON.stringify(source!.tools));
        expect(JSON.stringify(flush!.messages.slice(0, source!.messages.length))).toBe(
          JSON.stringify(source!.messages),
        );
        expect(JSON.stringify(flush!.messages.slice(source!.messages.length))).toContain(
          plan.systemPrompt,
        );
        expect(outcome.outcome).toBe("completed");
        expect(JSON.stringify(refusal!.messages.findLast((m) => m.role === "tool"))).toMatch(
          !pluginPlan ? /not available/ : /[Uu]nknown|not found|not available/,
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
