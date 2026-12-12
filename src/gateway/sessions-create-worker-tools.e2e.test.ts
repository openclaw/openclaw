import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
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

it.each(["independent profile", "named", "ordinary", "wildcard", "unrestricted"])(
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
                  tools:
                    mode === "unrestricted"
                      ? undefined
                      : { allow: ["sessions_create", "ls", "write"] },
                  subagents: {
                    allowAgents: ["worker"],
                    delegateToolsTo:
                      mode === "ordinary"
                        ? []
                        : [mode === "wildcard" || mode === "unrestricted" ? "*" : "worker"],
                  },
                },
                worker: { workspace: workspaceDir, tools: { allow: ["read", "ls"] } },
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
            if (prompt.includes(message)) {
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
            if (mode === "independent profile") {
              expect(JSON.stringify(creationOutput)).toMatch(
                /profile or another tool restriction prevents this handoff/,
              );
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
            expect(entry).toMatchObject({ spawnedBy: parent, createdIndependently: true });
            expect(Boolean(entry?.delegatedToolPolicy)).toBe(
              mode === "named" || mode === "wildcard",
            );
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
