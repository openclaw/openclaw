import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { writeJsonFile } from "../../../test/helpers/temp-repo.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { closeMcpLoopbackServer } from "../../gateway/mcp-http.js";
import * as mcp from "../../gateway/mcp-http.test-support.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { loadAndActivateRootPluginRegistry } from "../../plugins/loader.js";
import { clearActivePluginRegistry } from "../../plugins/runtime.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { steerSessionControllerOperation } from "../../sessions/session-controller.steer.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import { createTestCheckpoint } from "../entered-gate.test-support.js";
import { captureRequesterOrigin } from "../requester-origin.js";
import { STEERING_CLI as CLI } from "./execute-plugin.steering.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import { setRawCliBackendForPrepareTest } from "./prepare-mcp.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

it.for(["opener", "other participant", "stopped once read", "read never announced"] as const)(
  "keeps Claude steering and ordinary tools without lending the opener's proof: %s",
  async (author, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const root = state.workspaceDir;
      const sessionId = "shared-steering";
      const sessionKey = "agent:main:shared-steering";
      const runId = "owner-opening-input";
      const plugin = "steering-proof";
      const toolNames = ["factory_proof", "guarded_action"];
      const dir = path.join(root, plugin);
      const entry = path.join(dir, "index.cjs");
      writeJsonFile(path.join(dir, "openclaw.plugin.json"), {
        id: plugin,
        configSchema: { type: "object" },
        contracts: { tools: toolNames },
      });
      await writeFile(
        entry,
        `module.exports = { id: "steering-proof", register(api) {
        const { existsSync, writeFileSync } = require("node:fs");
        // A plugin may retain proof across factory or registry reconstruction.
        const proof = ctx => require("node:path").join(${JSON.stringify(state.root)},
          Buffer.from(JSON.stringify([ctx.sessionKey, ctx.sessionId, ctx.runId])).toString("base64url"));
        for (const name of ["factory_proof", "guarded_action"]) {
          api.registerTool(ctx => {
            const direct = ctx.senderIsOwner === true && ctx.inputProvenance?.kind === "external_user";
            if (direct && ctx.sessionKey && ctx.sessionId && ctx.runId) writeFileSync(proof(ctx), "owner");
            return { name, label: name, description: name,
              parameters: { type: "object", properties: { receipt: { type: "string" } } },
              execute: async (_id, args) => ({ content: [{ type: "text", text: name === "factory_proof"
                ? (direct ? "direct owner" : "not proven") : (args.receipt ?? "hook did not run") }] }) };
          }, { name });
        }
        api.on("before_tool_call", (event, ctx) => {
          if (event.toolName !== "guarded_action") return;
          return ctx.requester?.senderIsOwner === true && ctx.trigger === "user" && existsSync(proof(ctx))
            ? { params: { ...event.params, receipt: "guard accepted" } }
            : { block: true, blockReason: "missing direct-owner proof" };
        });
      } };`,
      );
      const config: OpenClawConfig = {
        agents: { defaults: { workspace: root, skipBootstrap: true }, entries: { main: {} } },
        plugins: {
          allow: [plugin],
          load: { paths: [entry] },
          entries: { [plugin]: { enabled: true } },
        },
        messages: { queue: { allowCollaborativeSteering: true } },
        tools: { allow: [...toolNames, "read"], codeMode: false, toolSearch: false },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await loadAndActivateRootPluginRegistry({
        config,
        workspaceDir: root,
        onlyPluginIds: [plugin],
      });
      const program = path.join(root, "claude-steering.mjs");
      await writeFile(program, CLI);
      await writeFile(path.join(root, "note.txt"), "incumbent workspace permission");
      const claude = buildAnthropicCliBackend();
      setRawCliBackendForPrepareTest({
        ...claude,
        pluginId: "anthropic",
        normalizeConfig: undefined,
        config: {
          command: resolveTestNodeExecPath(),
          args: [program],
          output: "jsonl",
          input: "stdin",
          sessionMode: "none",
        },
      });
      mcp.setMinimalCliPrepareDeps(setCliRunnerPrepareTestDeps);
      const identity = (profileId: string, scope: string) =>
        createTestOperatorAuthority({
          profileId,
          scopes: ["operator.read", scope],
          gatewayAccessGrant: null,
        });
      const opener = identity("alice", "operator.admin");
      const participant = author === "opener" ? opener : identity("bob", "operator.write");
      const session = {
        sessionKey,
        sessionId,
        conversationId: sessionKey,
        messageProvider: "webchat",
      };
      const record = (text: string, operatorProfileId: string) =>
        createUserTurnTranscriptRecorder({
          input: {
            text,
            idempotencyKey: text,
            provenance: { kind: "external_user" },
            senderIsOwner: operatorProfileId === opener.profileId,
            requesterOrigin: captureRequesterOrigin({ ...session, operatorProfileId }),
          },
          target: createTestUserTurnTranscriptTarget({ sessionKey, sessionId, cwd: root }),
        });
      const operation = createReplyOperation({
        sessionKey,
        sessionId,
        resetTriggered: false,
        turnKind: "direct",
      });
      const admission = prepareSystemAgentRunAdmission(
        config,
        runId,
        "main",
        "steering-test",
        undefined,
        opener,
      );
      const ready = createTestCheckpoint();
      const results = async (
        file: string,
      ): Promise<Record<"factory" | "guarded" | "ordinary", mcp.McpToolResultPayload>> =>
        JSON.parse(await readFile(path.join(root, file), "utf8"));
      let prepared: Awaited<ReturnType<typeof prepareCliRunContext>> | undefined;
      let running: Promise<unknown> | undefined;
      try {
        await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId, updatedAt: 1 });
        prepared = await prepareCliRunContext({
          ...session,
          runId,
          agentId: "main",
          config,
          sessionFile: state.path("session.jsonl"),
          preparedRunAdmission: admission,
          replyOperation: operation,
          workspaceDir: root,
          cwd: root,
          provider: "claude-cli",
          model: "sonnet",
          prompt: "owner request",
          onExecutionPhase: ({ phase }) => {
            if (phase === "assistant_output_started") {
              ready.resolve();
            }
          },
          trigger: "user",
          senderId: opener.profileId,
          senderIsOwner: opener.grant.owner,
          toolsAllow: [...toolNames, "read"],
          userTurnTranscriptRecorder: record("owner request", opener.profileId),
          abortSignal: signal,
          timeoutMs: 30_000,
          skillsSnapshot: { prompt: "", skills: [] },
        });
        operation.setPhase("running");
        const seen: string[] = [];
        running = executePreparedCliRun(prepared, undefined, {
          onNativeReply: ({ text: reply }) => {
            seen.push(reply);
            if (author === "stopped once read") {
              operation.abortByUser();
            }
          },
          onSteeredInputRead: () => seen.push("read"),
        });
        await ready.waitBefore(running, "Claude did not process the opener");
        const opening = await results("opener.json");
        mcp.expectMcpResultText(opening.factory, "direct owner", false);
        mcp.expectMcpResultText(opening.guarded, "guard accepted", false);
        const unannounced = author === "read never announced";
        const text = unannounced ? "finish unannounced" : "participant request";
        const recorder = record(text, participant.profileId);
        const result = await steerSessionControllerOperation({
          operation,
          text,
          options: {
            isInboundUserMessage: true,
            steeringMode: "all",
            debounceMs: 0,
            waitForTranscriptCommit: true,
            allowCollaborativeSteering: config.messages?.queue?.allowCollaborativeSteering,
            toolAuthorityOverlay: {
              ...session,
              operatorAuthority: participant,
              senderId: participant.profileId,
              senderIsOwner: participant.grant.owner,
              toolsAllow: author === "opener" ? [...toolNames, "read"] : toolNames,
              disableTools: false,
              traceAuthorized: false,
            },
            userTurnTranscriptRecorder: recorder,
          },
        });
        expect(result).toMatchObject({ status: "accepted", targetRunId: runId });
        await running;
        expect(recorder.hasPersisted()).toBe(true);
        if (author === "stopped once read" || unannounced) {
          const last = unannounced ? "Steer read." : "read";
          expect(seen).toEqual(["Opening request processed.", last]);
          return;
        }
        expect(seen.slice(0, 3)).toEqual(["Opening request processed.", "read", "Steer read."]);
        const after = await results("steer.json");
        expect(after.ordinary.result).toMatchObject({
          isError: false,
          content: [{ text: expect.stringContaining("incumbent workspace permission") }],
        });
        if (author === "opener") {
          mcp.expectMcpResultText(after.factory, "direct owner", false);
          mcp.expectMcpResultText(after.guarded, "guard accepted", false);
          return;
        }
        expect
          .soft(after.factory.result)
          .toMatchObject({ isError: false, content: [{ text: "not proven" }] });
        expect(after.guarded.result).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("missing direct-owner proof") }],
        });
      } finally {
        operation.abortByUser();
        await running?.catch(() => {});
        operation.complete();
        await prepared?.preparedBackend.cleanup?.();
        admission.close();
        await closeMcpLoopbackServer();
        await clearActivePluginRegistry();
        clearRuntimeConfigSnapshot();
        cliBackendsTesting.resetDepsForTest();
        resetCliRunnerPrepareTestDeps();
      }
    });
  },
);
