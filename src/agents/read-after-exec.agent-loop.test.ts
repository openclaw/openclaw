import path from "node:path";
import { expect, it } from "vitest";
import {
  makeAssistantMessage,
  model,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { usePreparedGatewayShellPath } from "../infra/gateway-shell-path.test-support.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { nodeCommand } from "./bash-tools.lifecycle.test-support.js";
import { Agent } from "./runtime/index.js";
import { createReadTool } from "./sessions/tools/read.js";
import { createImageTool } from "./tools/image-tool.js";

usePreparedGatewayShellPath();

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4byn9HwAFIQIjdQ0PMQAAAABJRU5ErkJggg==";

it.for([
  { tool: "read", order: ["shoot", "look"], found: true },
  { tool: "read", order: ["look", "shoot"], found: false },
  { tool: "view_image", order: ["shoot", "look"], found: true },
  { tool: "view_image", order: ["look", "shoot"], found: false },
])(
  "waits only for earlier calls when a file is missing: $tool, $order",
  async ({ tool, order, found }, { onTestFinished }) => {
    const state = await createOpenClawTestState({ label: "read-after-exec" });
    const scopeKey = "agent-loop:read-after-exec";
    const closeScope = getProcessSupervisor().acquireScopeCleanup(scopeKey, {
      processTree: "required-all",
    });
    onTestFinished(async () => {
      await closeScope();
      resetProcessRegistryForTests();
      await state.cleanup();
    });
    const target = path.join(state.workspaceDir, "shot.png");
    const script = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(target)}, Buffer.from(${JSON.stringify(PNG)}, "base64")), 300)`;
    let request = 0;
    const agent = new Agent({
      initialState: {
        model: { ...model, input: ["text", "image"] },
        tools: [
          createExecTool({
            host: "gateway",
            security: "full",
            ask: "off",
            cwd: state.workspaceDir,
            notifyOnExit: false,
            scopeKey,
          }),
          createReadTool(state.workspaceDir, { modelHasVision: true }),
          createImageTool({
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            modelHasVision: true,
          })!,
        ],
      },
      streamFn: async () =>
        reply(
          makeAssistantMessage(
            request++ === 0
              ? order.map((id) => ({
                  type: "toolCall" as const,
                  id,
                  ...(id === "shoot"
                    ? { name: "exec", arguments: { command: nodeCommand(script) } }
                    : { name: tool, arguments: { path: target } }),
                }))
              : [{ type: "text", text: "done" }],
          ),
        ),
    });

    await agent.prompt("take a screenshot and look at it");

    const result = (id: string) =>
      agent.state.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === id,
      );
    expect(JSON.stringify(result("shoot"))).toContain('"isError":false');
    expect(JSON.stringify(result("look"))).toContain(found ? "image/png" : "ile not found");
    expect(result("look")).toMatchObject({ isError: !found });
  },
);
