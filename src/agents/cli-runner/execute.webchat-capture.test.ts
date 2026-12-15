import { expect, it } from "vitest";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { getCliMessagingDeliveryEvidence } from "./delivery-evidence.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";

it.each([
  { kind: "dashboard", sessionKey: "agent:main:dashboard:webchat-capture", bound: false },
  { kind: "bound", sessionKey: "agent:main:telegram:direct:123", bound: true },
  { kind: "ambient", sessionKey: "agent:main:telegram:direct:123", bound: false },
])(
  "records unresolved automatic WebChat delivery only for an external route ($kind)",
  async ({ kind, sessionKey, bound }) => {
    const registry = createEmptyPluginRegistry();
    registry.providers.push({
      pluginId: "fixture-cli-provider",
      provider: { id: "claude-cli", label: "Fixture CLI provider", auth: [] },
      source: "test",
    });
    setActivePluginRegistry(registry);
    const context = createPreparedCliContext(
      {
        provider: "claude-cli",
        model: "model",
        runId: "run-webchat-capture",
        agentId: "main",
        sessionKey,
        config: {},
        messageChannel: "webchat",
        currentChannelId: bound ? sessionKey : undefined,
        sourceReplyDeliveryMode: "automatic",
      },
      {
        id: "claude-cli",
        config: {
          command: "agent-cli",
          args: [],
          output: "jsonl",
          input: "stdin",
          serialize: true,
        },
        bundleMcp: false,
      },
    );
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      input.onStdout?.(
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "mcp_tool_use",
                id: "webchat-unresolved",
                name: "mcp__openclaw__message",
                input: { action: "send", channel: "webchat", target: sessionKey, message: "done" },
              },
            ],
          },
        }) + "\n",
      );
      return createManagedRun({ ...createSuccessfulProcessExit(), exitCode: 1, stderr: "failed" });
    });
    const failure = await wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(getCliMessagingDeliveryEvidence(failure)?.didSendViaMessagingTool).toBe(
      kind === "ambient" ? true : undefined,
    );
  },
);
