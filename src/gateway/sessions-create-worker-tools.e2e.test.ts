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

it.each(["ordinary", "named", "wildcard", "unrestricted requester"])(
  "enforces independent sessions_create tool limits (%s)",
  { timeout: 90_000 },
  async (mode) => {
    await withOpenClawTestState(
      kernelGatewayTestStateOptions("independent-worker-tools"),
      async (state) => {
        const note = randomUUID();
        const file = path.join(state.workspaceDir, "note.txt");
        await fs.writeFile(file, note);
        const parent = "agent:main:dashboard:independent-tools";
        const request = "PROVENANCE_SOURCE_create an independent worker session";
        const opening = "PROVENANCE_TARGET_read the workspace note";
        let creationOutput: unknown;
        let receipt: Record<string, unknown> | undefined;
        let workerCalls = 0;
        let readOutput: unknown;
        let writeOutput: unknown;
        const deniedTool = /not found|unknown tool|not available|not allowed|denied/i;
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
                  ...(mode !== "unrestricted requester" && {
                    tools: { allow: ["sessions_create", "ls", "write"] },
                  }),
                  subagents: {
                    allowAgents: ["worker"],
                    ...(mode !== "ordinary" && {
                      delegateToolsTo: [mode === "named" ? "worker" : "*"],
                    }),
                  },
                },
                worker: { workspace: state.workspaceDir, tools: { allow: ["read", "ls"] } },
              },
            },
            tools: {
              profile: "full",
              toolSearch: false,
              codeMode: false,
              ...(mode === "unrestricted requester" && {
                allow: ["sessions_create", "ls", "read"],
              }),
            },
            plugins: { slots: { memory: "none" } },
          }),
          respond: async (raw, _session, response) => {
            if (!raw.includes(request) && !raw.includes(opening)) {
              return "Independent session";
            }
            const body: Record<string, unknown> = JSON.parse(raw);
            if (!Array.isArray(body.tools) || !body.tools.length) {
              return "Independent session";
            }
            const prompt = lastUserText(body);
            const output = toolOutput(body);
            if (prompt.includes(opening)) {
              workerCalls++;
              if (workerCalls === 1) {
                writeToolCall(response, "read", { path: "note.txt" });
                return undefined;
              }
              if (workerCalls === 2) {
                readOutput = output;
                writeToolCall(response, "write", { path: "note.txt", content: "changed" });
                return undefined;
              }
              writeOutput = output;
            } else if (prompt.includes(request)) {
              if (output === undefined) {
                writeToolCall(response, "sessions_create", { agentId: "worker", message: opening });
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
            await fixture.client.request("sessions.create", {
              agentId: "main",
              key: parent,
            });
            await sendChatAndWait(fixture.client, parent, request);
            expect(receipt, JSON.stringify(creationOutput)).toMatchObject({
              sessionKey: expect.stringMatching(/^agent:worker:dashboard:/u),
              runStarted: true,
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
            if (mode === "unrestricted requester") {
              expect(entry?.delegatedToolPolicy).toBeUndefined();
            }
            expect(fixture.errors).toEqual([]);
            if (mode === "ordinary") {
              expect(JSON.stringify(readOutput)).toMatch(deniedTool);
            } else {
              expect(JSON.stringify(readOutput)).toContain(note);
            }
            expect(JSON.stringify(writeOutput)).toMatch(deniedTool);
            expect(await fs.readFile(file, "utf8")).toBe(note);
          },
          () => fixture.close(),
        );
      },
    );
  },
);
