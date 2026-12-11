import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  lastUserText,
  toolOutput,
  toolResult,
} from "./gateway.sessions-send-provenance.provider-test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.each(["default", "opt-in"])(
  "enforces independent sessions_create tool limits (%s)",
  { timeout: 90_000 },
  async (mode) => {
    await withOpenClawTestState(
      kernelGatewayTestStateOptions("independent-worker-tools"),
      async (state) => {
        const note = randomUUID();
        const file = await state.writeText("worker/note.txt", note);
        const parent = "agent:main:dashboard:independent-tools";
        const request = "PROVENANCE_SOURCE_create an independent worker session";
        const opening = "PROVENANCE_TARGET_read the workspace note";
        let creationOutput: unknown;
        let receipt: Record<string, unknown> | undefined;
        let workerCalls = 0;
        let writeOutput: unknown;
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
                  tools: { allow: ["sessions_create", "write"] },
                  subagents: {
                    allowAgents: ["worker"],
                    delegateToolsTo: ["worker"],
                    ...(mode === "opt-in" && { delegateToolsWithoutOwnAllowlist: true }),
                  },
                },
                worker: { workspace: path.dirname(file), tools: { allow: ["read"] } },
              },
            },
            tools: { profile: "full", toolSearch: false, codeMode: false },
            plugins: { slots: { memory: "none" } },
          }),
          respond: async (raw, _session, response) => {
            if (!raw.includes(request) && !raw.includes(opening)) return "Independent session";
            const body: Record<string, unknown> = JSON.parse(raw);
            if (!Array.isArray(body.tools) || !body.tools.length) return "Independent session";
            const prompt = lastUserText(body);
            const output = toolOutput(body);
            if (prompt.includes(opening)) {
              workerCalls++;
              if (workerCalls === 1) {
                writeToolCall(response, "read", { path: file });
                return;
              }
              if (workerCalls === 2) {
                expect(JSON.stringify(output)).toContain(note);
                writeToolCall(response, "write", { path: file, content: "changed" });
                return;
              }
              writeOutput = output;
            } else if (prompt.includes(request)) {
              if (output === undefined) {
                expect(body.tools).not.toContainEqual(expect.objectContaining({ name: "read" }));
                writeToolCall(response, "sessions_create", { agentId: "worker", message: opening });
                return;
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
            if (mode === "default") {
              expect(JSON.stringify(creationOutput)).toContain("host-prepared deny-only policy");
              expect(workerCalls).toBe(0);
              return;
            }
            expect(receipt).toMatchObject({
              sessionKey: expect.stringMatching(/^agent:worker:dashboard:/u),
              runStarted: true,
            });
            expect(
              await fixture.client.request("agent.wait", {
                runId: receipt?.runId,
                timeoutMs: 30_000,
              }),
            ).toMatchObject({ status: "ok" });
            expect(
              loadSessionEntry({ agentId: "worker", sessionKey: String(receipt?.sessionKey) }),
            ).toMatchObject({ spawnedBy: parent, createdIndependently: true });
            expect(fixture.errors).toEqual([]);
            expect(JSON.stringify(writeOutput)).toMatch(
              /not found|unknown tool|not available|not allowed|denied/i,
            );
            expect(await fs.readFile(file, "utf8")).toBe(note);
          },
          () => fixture.close(),
        );
      },
    );
  },
);
