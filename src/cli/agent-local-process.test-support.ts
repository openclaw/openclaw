import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenAiResponsesModelConfig } from "../../test/helpers/openai-responses-model-fixture.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import type { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

export function toolCall(response: ServerResponse, name: string, args: Record<string, unknown>) {
  const id = randomUUID();
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ]);
}

export function textReply(response: ServerResponse) {
  return (text: string) =>
    writeOpenAiResponsesText(response, {
      text,
      messageId: `msg_${randomUUID()}`,
      responseId: `resp_${randomUUID()}`,
    });
}

export function localAgentModelConfig(root: string, baseUrl: string, allow: string[]) {
  const config = createOpenAiResponsesModelConfig({
    baseUrl,
    providerId: "openai",
    modelId: "gpt-5.2",
    reasoning: false,
    toolProfile: "full",
  });
  config.plugins = { allow };
  config.agents = {
    ...config.agents,
    defaults: { ...config.agents?.defaults, workspace: path.join(root, "workspace") },
    entries: { main: {} },
  };
  return config;
}

export async function runLocalAgent(
  fixture: ReturnType<typeof createCliProcessFixture>,
  config: OpenClawConfig,
  task: string,
) {
  await fixture.writeConfig(config);
  return runCliProcessChild({
    env: fixture.env,
    nodeArgs: [
      ...(process.versions.bun ? [] : ["--import", path.resolve("scripts/tsx.mjs")]),
      fileURLToPath(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
      "agent",
      "--local",
      "--agent",
      "main",
      "--session-id",
      randomUUID(),
      "--message",
      task,
      "--thinking",
      "off",
      "--timeout",
      "60",
      "--json",
    ],
  });
}
