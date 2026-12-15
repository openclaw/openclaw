import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const task = "LOCAL-TOOL-SCOPE-PROBE";
const routeTools = ["message", "conversations_list", "conversations_send", "conversations_turn"];

async function firstRequestToolNames(channels?: OpenClawConfig["channels"]) {
  const root = tempDirs.make("openclaw-local-tool-scope-");
  const fixture = createCliProcessFixture(root, {
    TMPDIR: root,
    NO_COLOR: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  });
  const requests: string[][] = [];
  const server = await startOpenAiResponsesModelServer({
    modelId: "gpt-5.2",
    bindError: "local tool scope provider did not bind",
    onRequest: async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (JSON.stringify(body.input ?? "").includes(task)) {
        const tools = Array.isArray(body.tools) ? body.tools : [];
        requests.push(tools.map((tool) => String(asRecord(tool).name)));
      }
      writeOpenAiResponsesText(response, {
        text: "done",
        messageId: `msg_${randomUUID()}`,
        responseId: `resp_${randomUUID()}`,
      });
    },
  });
  const claim = await acquireTestPortBlock({ offsets: [0] });
  try {
    const config = createOpenAiResponsesModelConfig({
      baseUrl: server.baseUrl,
      providerId: "openai",
      modelId: "gpt-5.2",
      reasoning: false,
      toolProfile: "full",
    });
    config.plugins = { allow: channels ? ["openai", ...Object.keys(channels)] : ["openai"] };
    config.channels = channels;
    config.tools = { ...config.tools, codeMode: false, toolSearch: false };
    config.agents = {
      ...config.agents,
      defaults: { ...config.agents?.defaults, workspace: path.join(root, "workspace") },
      entries: { main: {} },
    };
    config.gateway = { port: claim.port };
    await fixture.writeConfig(config);
    const result = await runCliProcessChild({
      env: fixture.env,
      nodeArgs: [
        "--import",
        path.resolve("scripts/tsx.mjs"),
        fileURLToPath(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
        "agent",
        "--local",
        "--agent",
        "main",
        "--message",
        task,
        "--thinking",
        "off",
        "--timeout",
        "60",
        "--json",
      ],
    });
    expect(result, result.stderr).toMatchObject({ code: 0, signal: null });
    expect(requests, result.stderr).toHaveLength(1);
    return requests[0] ?? [];
  } finally {
    await claim.release();
    await server.close();
  }
}

it(
  "agent --local lists messaging and node tools only when a route or paired node exists",
  { timeout: 180_000 },
  async () => {
    const channelless = await firstRequestToolNames();
    expect(channelless).toContain("exec");
    for (const name of [...routeTools, "nodes"]) {
      expect(channelless).not.toContain(name);
    }

    const withChannel = await firstRequestToolNames({
      telegram: {
        enabled: true,
        botToken: "123456:tool-scope",
        dmPolicy: "open",
        allowFrom: ["*"],
      },
    });
    expect(withChannel).toEqual(expect.arrayContaining(routeTools));
    expect(withChannel).not.toContain("nodes");
  },
);
