import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as mcp from "../../gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "../../gateway/mcp-http.js";
import { createCanonicalFixtureSkill } from "../../skills/test-support/test-helpers.js";
import {
  createClaudeMcpCliBackend,
  testing as cliBackendsTesting,
} from "../cli-backends.test-support.js";
import { createCliRunnerPrepareFixture } from "../cli-runner.test-helpers.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import { prepareCliRunContext } from "./prepare.js";

// A CLI backend resolves its skills for the prompt and then reads them through
// the loopback MCP bridge. Under `tools.fs.workspaceOnly` that read must still
// work for a skill that lives outside the workspace, while everything else
// outside it stays refused.
async function prepareWorkspaceOnlyRun() {
  const fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
  onTestFinished(() => fixture.cleanup());
  const { dir, sessionTarget } = fixture.session;
  const externalRoot = path.join(dir, "..", `${path.basename(dir)}-external-skills`);
  const skillDir = path.join(externalRoot, "weather");
  const skillFilePath = path.join(skillDir, "SKILL.md");
  const siblingFilePath = path.join(externalRoot, "notes.md");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(skillFilePath, "Read forecast data before replying.\n", "utf-8");
  fs.writeFileSync(siblingFilePath, "Unrelated notes.\n", "utf-8");
  onTestFinished(() => fs.rmSync(externalRoot, { recursive: true, force: true }));
  const config = {
    agents: { defaults: { workspace: dir, skipBootstrap: true } },
    tools: { fs: { workspaceOnly: true } },
    plugins: { enabled: false },
  };
  setRuntimeConfigSnapshot(config);
  onTestFinished(clearRuntimeConfigSnapshot);
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [createClaudeMcpCliBackend()],
  });
  onTestFinished(() => cliBackendsTesting.resetDepsForTest());
  onTestFinished(closeMcpLoopbackServer);
  const context = await fixture.prepare({
    config,
    agentId: "main",
    provider: "claude-cli",
    cliToolAvailability: { native: [], openClaw: ["read"] },
    skillsSnapshot: {
      prompt: [
        "<available_skills>",
        "  <skill>",
        "    <name>weather</name>",
        "    <description>Use weather tools for forecasts.</description>",
        `    <location>${skillFilePath}</location>`,
        "  </skill>",
        "</available_skills>",
      ].join("\n"),
      skills: [{ name: "weather" }],
      resolvedSkills: [
        createCanonicalFixtureSkill({
          name: "weather",
          description: "Use weather tools for forecasts.",
          filePath: skillFilePath,
          baseDir: skillDir,
          source: "test",
        }),
      ],
    },
    sessionKey: sessionTarget.sessionKey,
  });
  onTestFinished(async () => {
    await context.preparedBackend.cleanup?.();
  });
  const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "MCP capture");
  return { context, capture, skillFilePath, siblingFilePath };
}

it("CLI MCP read of a skill outside the workspace under workspaceOnly", async () => {
  const { context, capture, skillFilePath } = await prepareWorkspaceOnlyRun();
  const captureKey = "read-skill";
  const tracking = createCliToolTracking(context);
  tracking.beginGatewayCapture(captureKey, () => {});
  onTestFinished(() => tracking.finalizeCapture(() => {}));
  const response = await mcp.request(mcp.runtime(), mcp.toolCall("read", { path: skillFilePath }), {
    token: capture.transportToken,
    captureKey,
  });
  expect(await mcp.json(response)).toMatchObject({
    result: {
      isError: false,
      content: [expect.objectContaining({ text: expect.stringContaining("Read forecast data") })],
    },
  });
});

it("keeps a sibling of the resolved skill refused", async () => {
  const { context, capture, siblingFilePath } = await prepareWorkspaceOnlyRun();
  const captureKey = "read-sibling";
  const tracking = createCliToolTracking(context);
  tracking.beginGatewayCapture(captureKey, () => {});
  onTestFinished(() => tracking.finalizeCapture(() => {}));
  const response = await mcp.request(
    mcp.runtime(),
    mcp.toolCall("read", { path: siblingFilePath }),
    { token: capture.transportToken, captureKey },
  );
  expect(JSON.stringify(await mcp.json(response))).toContain("escapes");
});
