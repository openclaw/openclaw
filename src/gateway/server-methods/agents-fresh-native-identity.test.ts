import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveBootstrapContextForRun } from "../../agents/bootstrap-files.js";
import { prepareReplyWorkspace } from "../../auto-reply/reply/reply-workspace.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  getRuntimeConfigSnapshot,
  registerRuntimeConfigWriteListener,
} from "../../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import { MOLTY_IDENTITY } from "../../shared/first-run-welcome.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { listGatewayAgentsBasic } from "../agent-list.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { callAgentHandler } from "./agents-mutate.test-support.js";
import { agentsHandlers } from "./agents.js";

it.each([
  { seeded: false, welcome: false },
  { seeded: true, welcome: false },
  { seeded: false, welcome: true },
  { seeded: true, welcome: true },
])(
  "sets the fresh agent's name and keeps setup pending only for the welcome (seeded: $seeded, welcome: $welcome)",
  async ({ seeded, welcome }) => {
    await withOpenClawTestState({ label: "native-implicit-identity" }, async (state) => {
      await state.writeConfig({ gateway: { mode: "local" } });
      const snapshot = await readConfigFileSnapshot();
      const cfg = snapshot.runtimeConfig;
      expect(snapshot.sourceConfigBeforeMigrations?.agents).toBeUndefined();
      const dir = resolveAgentWorkspaceDir(cfg, "main");
      const sessionKey = "agent:main:my-first-task";
      const prepare = () =>
        prepareReplyWorkspace({
          dir,
          ensureBootstrapFiles: true,
          useFastTestBootstrap: false,
          provisioningInput: { cfg, agentId: "main", sessionKey },
        });
      const prompt = () =>
        resolveBootstrapContextForRun({ workspaceDir: dir, sessionKey, agentId: "main" });
      if (seeded) {
        expect((await prepare()).bootstrapPending).toBe(true);
        expect(
          (await prompt()).contextFiles.some((file) =>
            file.content.includes("ask what they want to call you"),
          ),
        ).toBe(true);
      }
      const off = registerRuntimeConfigWriteListener((event) => {
        if (event.configPath === state.configPath) {
          getRuntimeConfigWriteApplication(event)
            ?.claim()
            ?.settle(getRuntimeConfigSnapshot() === event.runtimeConfig ? "applied" : "failed");
        }
      });
      try {
        const respond = await callAgentHandler(
          agentsHandlers["agents.update"]!,
          "agents.update",
          { agentId: "main", ...(welcome ? MOLTY_IDENTITY : { name: "Molty" }) },
          { context: createDirectChatContext({ getRuntimeConfig: () => cfg }) },
        );
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          true,
          { ok: true, agentId: "main" },
          undefined,
        );
      } finally {
        off();
      }
      const saved = await readConfigFileSnapshot();
      expect((await listGatewayAgentsBasic(saved.runtimeConfig)).agents).toEqual([
        { id: "main", kind: "agent", name: "Molty" },
      ]);
      expect(
        JSON.parse(await fs.readFile(state.configPath, "utf8")).agents.entries.main.identity.name,
      ).toBe("Molty");
      expect((await prepare()).bootstrapPending).toBe(welcome);
      const { contextFiles } = await prompt();
      expect(
        contextFiles.some(
          (file) => file.path.endsWith("IDENTITY.md") && file.content.includes("Molty"),
        ),
      ).toBe(true);
      expect(
        contextFiles.some((file) => file.content.includes("openclaw agents set-identity")),
      ).toBe(welcome);
    });
  },
);
