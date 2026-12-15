import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import * as mcp from "../../gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "../../gateway/mcp-http.js";
import { waitForDiagnosticEventsDrained } from "../../infra/diagnostic-events.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { registerSkillUsageTracking } from "../../skills/runtime/skill-usage.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  createClaudeMcpCliBackend,
  testing as cliBackendsTesting,
} from "../cli-backends.test-support.js";
import {
  createCliRunnerPrepareFixture,
  createWeatherSkillFixture,
} from "../cli-runner.test-helpers.js";
import { scheduledKnowledgeScribeBindings } from "../knowledge-scribe-scope.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import { prepareCliRunContext } from "./prepare.js";

it.each(["plain", "missing", "file URL", "@ reference"])(
  "CLI MCP skill accounting: %s",
  async (file) => {
    const fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
    onTestFinished(() => fixture.cleanup());
    const { dir, sessionTarget } = fixture.session;
    const workspaceDir = join(dir, "workspace");
    mkdirSync(workspaceDir);
    const { skillFilePath, snapshot } = createWeatherSkillFixture(dir, true);
    const config = {
      agents: { defaults: { workspace: workspaceDir, skipBootstrap: true } },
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
    const stop = registerSkillUsageTracking();
    onTestFinished(stop);
    const context = await fixture.prepare({
      config,
      agentId: "main",
      provider: "claude-cli",
      workspaceDir,
      cliToolAvailability: { native: [], openClaw: ["read", "write"] },
      skillsSnapshot: snapshot,
      sessionKey: sessionTarget.sessionKey,
    });
    onTestFinished(async () => {
      await context.preparedBackend.cleanup?.();
    });
    const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "MCP capture");
    const captureKey = "read-skill";
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture(captureKey, () => {});
    onTestFinished(() => tracking.finalizeCapture(() => {}));
    if (file === "missing") {
      unlinkSync(skillFilePath);
    }
    const path =
      file === "file URL"
        ? pathToFileURL(skillFilePath).href
        : file === "@ reference"
          ? `@${skillFilePath}`
          : skillFilePath;
    const call = async (name: string, args: Record<string, unknown>) =>
      mcp.json(
        await mcp.request(mcp.runtime(), mcp.toolCall(name, args), {
          token: capture.transportToken,
          captureKey,
        }),
      );
    if (file === "plain") {
      const sibling = join(dir, "skills", "other");
      mkdirSync(sibling);
      const unselected = join(sibling, "SKILL.md");
      writeFileSync(unselected, "unselected");
      const denied = {
        result: {
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("escapes sandbox root") }],
        },
      };
      expect(await call("read", { path: unselected })).toMatchObject(denied);
      expect(await call("write", { path: skillFilePath, content: "overwritten" })).toMatchObject(
        denied,
      );
    }
    expect(await call("read", { path, optional: true })).toMatchObject({
      result: {
        isError: false,
        content: [
          expect.objectContaining({
            text: expect.stringContaining(
              file === "missing"
                ? "Optional file not found"
                : "Read forecast data before replying.",
            ),
          }),
        ],
      },
    });
    await waitForDiagnosticEventsDrained();
    await stop();
    const { DatabaseSync } = requireNodeSqlite();
    using db = new DatabaseSync(resolveOpenClawStateSqlitePath(), { readOnly: true });
    const rows = db
      .prepare("SELECT skill_name, use_count FROM skill_usage WHERE skill_file = ?")
      .all(skillFilePath);
    expect(rows).toEqual(file === "missing" ? [] : [{ skill_name: "weather", use_count: 1 }]);
  },
);

it.each([false, true])("scopes CLI skill reads for drafts (%s)", async (draft) => {
  const fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
  onTestFinished(() => fixture.cleanup());
  const { dir, sessionTarget } = fixture.session;
  const workspaceDir = join(dir, "workspace");
  mkdirSync(workspaceDir);
  const { skillFilePath, snapshot } = createWeatherSkillFixture(dir, true);
  const config = {
    agents: { defaults: { workspace: workspaceDir, skipBootstrap: true } },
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
  const approved = { ...snapshot.resolvedSkills[0]!, pluginId: "field" };
  const calendar = { ...approved, name: "calendar", readContent: "Other skill." };
  const job = {
    declarationKey: "knowledge:scribe:knowledge:p-field",
    payload: {
      kind: "agentTurn" as const,
      message: "Read the weather.",
      toolsAllowExact: true,
      toolsAllow: ["skills_read"],
      scribeReaders: { pluginId: "field", skills: ["weather"] },
    },
  };
  const context = await fixture.prepare({
    toolBindings: draft ? scheduledKnowledgeScribeBindings(job) : undefined,
    config,
    agentId: "main",
    provider: "claude-cli",
    workspaceDir,
    toolsAllow: resolveCronRunToolsAllow(job),
    skillsSnapshot: {
      ...snapshot,
      ...(draft ? { prompt: "", resolvedSkills: [] } : {}),
      discoverySkills: [approved, calendar],
      skills: [...snapshot.skills, { name: "calendar" }],
    },
    sessionKey: sessionTarget.sessionKey,
  });
  onTestFinished(async () => {
    await context.preparedBackend.cleanup?.();
  });
  const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "MCP capture");
  const tracking = createCliToolTracking(context);
  tracking.beginGatewayCapture("read-skill", () => {});
  onTestFinished(() => tracking.finalizeCapture(() => {}));
  const call = async (name: string, args: Record<string, unknown>) =>
    mcp.json(
      await mcp.request(mcp.runtime(), mcp.toolCall(name, args), {
        token: capture.transportToken,
        captureKey: "read-skill",
      }),
    );
  expect(JSON.stringify(await call("skills_read", { name: "weather" }))).toContain(
    "Read forecast data before replying.",
  );
  expect(await call("skills_read", { name: "calendar" })).toMatchObject({
    result: { isError: draft },
  });
  expect(context.systemPromptReport.tools.entries.map(({ name }) => name)).toEqual(["skills_read"]);
  expect(await call("read", { path: skillFilePath })).toMatchObject({
    result: { isError: true, content: [{ text: "Tool not available: read" }] },
  });
});
