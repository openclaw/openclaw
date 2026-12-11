import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import {
  expectProofIdle,
  gateway,
  patchProofConfig,
  registerProofModelScript,
  waitForProofRun,
} from "./gateway.sessions-send-provenance.test-support.js";

it.each(["existing", "named", "ordinary", "wildcard", "unrestricted"])(
  "enforces native sessions_create tool limits for %s",
  { timeout: 90_000 },
  async (agentId) =>
    withTestDir({ prefix: "worker-tools-" }, async (workspace) => {
      const note = randomUUID();
      const file = path.join(workspace, "note.txt");
      await fs.writeFile(file, note);
      const target = agentId === "wildcard" ? "*" : "worker";
      await patchProofConfig({
        agents: {
          entries: {
            [agentId]: {
              tools:
                agentId === "unrestricted" ? {} : { allow: ["sessions_create", "ls", "write"] },
              subagents: {
                allowAgents: ["worker"],
                delegateToolsTo: agentId === "ordinary" ? [] : [target],
                delegateToolsWithoutOwnAllowlist: agentId === "existing" ? undefined : true,
              },
            },
            worker: { workspace, tools: { allow: ["read", "ls"] } },
          },
        },
        tools: { profile: "coding" },
      });
      const marker = "PROVENANCE_SOURCE_worker_tools_" + agentId;
      const opening = marker + "_read_note";
      const parent = `agent:${agentId}:dashboard:handoff`;
      const workerResults: unknown[] = [];
      let receipt: Record<string, unknown> | undefined;
      let creationOutput: unknown;
      registerProofModelScript(marker, ({ tools, prompt, output, result }) => {
        if (!tools.length) return { text: "Finished" };
        if (prompt.includes(opening)) {
          workerResults.push(output);
          if (workerResults.length === 1)
            return { tool: { name: "read", args: { path: "note.txt" } } };
          if (workerResults.length === 2)
            return { tool: { name: "write", args: { path: "note.txt", content: "changed" } } };
        } else if (output === undefined) {
          return {
            tool: { name: "sessions_create", args: { agentId: "worker", message: opening } },
          };
        } else {
          creationOutput = output;
          receipt = result;
        }
        return { text: "Finished" };
      });
      await gateway.client.request("sessions.create", { key: parent, agentId });
      await sendChatAndWait(gateway.client, parent, marker);
      if (agentId === "existing") {
        expect(JSON.stringify(creationOutput)).toMatch(/host-prepared deny-only policy/);
        expect(workerResults).toEqual([]);
        return;
      }
      expect(receipt, JSON.stringify(creationOutput)).toMatchObject({
        runStarted: true,
        sessionKey: expect.stringMatching(/^agent:worker:dashboard:/u),
      });
      expect(await waitForProofRun(receipt?.runId)).toMatchObject({ status: "ok" });
      await expectProofIdle();
      const entry = loadSessionEntryReadOnly({
        agentId: "worker",
        sessionKey: String(receipt?.sessionKey),
      });
      expect(entry).toMatchObject({ spawnedBy: parent, createdIndependently: true });
      expect(Boolean(entry?.delegatedToolPolicy)).toBe(
        agentId === "named" || agentId === "wildcard",
      );
      const denied = /not found|unknown tool|not available|not allowed|denied/i;
      const [, read, write] = workerResults;
      expect(JSON.stringify(read)).toMatch(agentId === "ordinary" ? denied : note);
      expect(JSON.stringify(write)).toMatch(denied);
      expect(await fs.readFile(file, "utf8")).toBe(note);
    }),
);
