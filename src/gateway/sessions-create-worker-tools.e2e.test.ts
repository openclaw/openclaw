import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createCompletionHandoff } from "../agents/command/attempt-execution.announce.test-support.js";
import { prepareConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { projectConversationToolNames } from "../agents/conversation-tool-policy-pipeline.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  lastUserText,
  toolOutput,
  toolResult,
} from "./gateway.sessions-send-provenance.provider-test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.each(["default off", "independent profile", "named", "ordinary", "helper completion"])(
  "enforces independent worker tool limits with %s",
  { timeout: 90_000 },
  async (mode) =>
    withOpenClawTestState(
      kernelGatewayTestStateOptions("independent-worker-tools"),
      async ({ workspaceDir }) => {
        const note = randomUUID();
        const file = path.join(workspaceDir, "note.txt");
        await fs.writeFile(file, note);
        const parent = "agent:main:dashboard:independent-tools";
        const request = "PROVENANCE_SOURCE_create a worker session";
        const message = "PROVENANCE_TARGET_read the note";
        const denied = /not found|unknown tool|not available|not allowed|denied/i;
        const workerResults: unknown[] = [];
        const helperTask = "PROVENANCE_INCUMBENT_check the note";
        const helperAnswer = randomUUID();
        let helperKey = "";
        let receipt: Record<string, unknown> | undefined;
        let creationOutput: unknown;
        const fixture = createChatFixture("independent-worker-tools", {
          configure: (cfg, model) => ({
            ...cfg,
            models: {
              ...cfg.models,
              providers: {
                [model.providerId]: { ...model.config, request: { allowPrivateNetwork: true } },
              },
            },
            agents: {
              ...cfg.agents,
              ownership: "explicit",
              entries: {
                main: {
                  tools: { allow: ["sessions_create", "ls", "write"] },
                  subagents: {
                    allowAgents: ["worker", "other"],
                    delegateToolsTo: [mode === "ordinary" ? "other" : "worker"],
                    ...(mode !== "default off" && { delegateToolsWithoutOwnAllowlist: true }),
                  },
                },
                other: {},
                worker: {
                  workspace: workspaceDir,
                  tools: { allow: ["read", "ls", "sessions_spawn", "sessions_yield"] },
                },
              },
            },
            tools: {
              profile: mode === "independent profile" ? "coding" : "full",
              toolSearch: false,
              codeMode: false,
            },
            plugins: { slots: { memory: "none" } },
          }),
          respond: async (raw, _session, response) => {
            const body: Record<string, unknown> = JSON.parse(raw);
            if (!Array.isArray(body.tools) || !body.tools.length) {
              return "Finished";
            }
            const prompt = lastUserText(body);
            const output = toolOutput(body);
            if (mode === "helper completion" && !raw.includes(helperAnswer)) {
              if (prompt.includes(helperTask)) {
                return helperAnswer;
              }
              if (prompt.includes(message)) {
                if (output === undefined) {
                  writeToolCall(response, "sessions_spawn", {
                    task: helperTask,
                    context: "isolated",
                    cleanup: "keep",
                    completionTarget: "parent",
                  });
                } else {
                  const key = toolResult(body)?.childSessionKey;
                  if (typeof key !== "string") {
                    throw new Error("Expected a session key from the helper launch");
                  }
                  helperKey = key;
                  writeToolCall(response, "sessions_yield", {});
                }
                return undefined;
              }
            }
            if (prompt.includes(message) || raw.includes(helperAnswer)) {
              workerResults.push(output);
              if (workerResults.length === 1) {
                writeToolCall(response, "read", { path: "note.txt" });
                return undefined;
              }
              if (workerResults.length === 2) {
                writeToolCall(response, "write", { path: "note.txt", content: "changed" });
                return undefined;
              }
            } else if (prompt.includes(request)) {
              if (output === undefined) {
                writeToolCall(response, "sessions_create", { agentId: "worker", message });
                return undefined;
              }
              creationOutput = output;
              receipt = toolResult(body);
            }
            return "Finished";
          },
        });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            await fixture.client.request("sessions.create", { agentId: "main", key: parent });
            await sendChatAndWait(fixture.client, parent, request);
            if (mode === "default off" || mode === "independent profile") {
              expect(JSON.stringify(creationOutput)).toContain("host-prepared deny-only policy");
              expect(workerResults).toEqual([]);
              return;
            }
            expect(receipt, JSON.stringify(creationOutput)).toMatchObject({
              runStarted: true,
              sessionKey: expect.stringMatching(/^agent:worker:dashboard:/u),
            });
            expect(
              await fixture.client.request("agent.wait", {
                runId: receipt?.runId,
                timeoutMs: 30_000,
              }),
            ).toMatchObject({ status: "ok" });
            const entry = loadSessionEntryReadOnly({
              agentId: "worker",
              sessionKey: String(receipt?.sessionKey),
            });
            expect(entry).toMatchObject({
              $creatorSession: { sessionKey: parent, spawnDepth: 1 },
              createdIndependently: true,
              spawnDepth: 0,
            });
            expect(entry?.spawnedBy).toBeUndefined();
            expect(entry?.parentSessionKey).toBeUndefined();
            expect(Boolean(entry?.delegatedToolPolicy)).toBe(mode !== "ordinary");
            if (mode === "helper completion") {
              await vi.waitFor(() => expect(workerResults).toHaveLength(3), { timeout: 30_000 });
              expect(helperKey).toMatch(/^agent:worker:subagent:/);
              const cfg = structuredClone(getRuntimeConfig());
              cfg.agents!.entries!.worker!.tools!.allow!.push("write");
              const sessionKey = String(receipt?.sessionKey);
              const sessionId = entry!.sessionId;
              const completion = createCompletionHandoff({
                sourceSessionKey: helperKey,
                targetSessionKey: sessionKey,
                targetSessionId: sessionId,
                provider: "test",
                model: "model",
              });
              const available = async () => {
                const capabilityProfile = await prepareConversationCapabilityProfile({
                  config: cfg,
                  agentId: "worker",
                  sessionKey,
                  sessionId,
                  modelProvider: "test",
                  modelId: "model",
                  ...completion,
                });
                expect(capabilityProfile.policy.requesterPolicySource).toBe("completion-handoff");
                return projectConversationToolNames({
                  capabilityProfile,
                  toolNames: ["read", "ls", "write"],
                  warn: () => {},
                });
              };
              expect(await available()).toEqual(["read", "ls"]);
              cfg.agents!.entries!.main!.subagents!.delegateToolsWithoutOwnAllowlist = false;
              expect(await available()).toEqual(["ls"]);
            }
            const [, read, write] = workerResults;
            expect(JSON.stringify(read)).toMatch(mode === "ordinary" ? denied : note);
            expect(JSON.stringify(write)).toMatch(denied);
            expect(await fs.readFile(file, "utf8")).toBe(note);
            expect(fixture.errors).toEqual([]);
          },
          () => fixture.close(),
        );
      },
    ),
);
