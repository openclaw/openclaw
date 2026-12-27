import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { CliBackendExecute } from "../../plugins/cli-backend.types.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./execute.js";
import { wrapPreparedCliRunWithTestAdmission } from "./execute.test-support.js";

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);
afterEach(() => vi.useRealTimers());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function runWithUserSettingsAttempt(
  variant: "ordinary" | "restricted" | "isolated",
  signal: AbortSignal,
) {
  const root = tempDirs.make("openclaw-cli-user-settings-");
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@fixture/user-settings-cli", version: "0.60.0" }),
  );
  const command = path.join(root, "cli.js");
  await fs.writeFile(command, `#!${process.execPath}\n`, { mode: 0o755 });
  const execute: CliBackendExecute = async function* (context) {
    yield { type: "result", subtype: "success", result: context.env.GEMINI_CLI_HOME ?? "" };
  };
  const context = buildPreparedCliRunContext({
    provider: "google-gemini-cli",
    workspaceDir: root,
    backend: { command },
    preparedEnv: { GEMINI_CLI_HOME: "/staged-home" },
    runtimeArtifact: {
      kind: "bundled-package-tree",
      packageName: "@fixture/user-settings-cli",
      entrypoint: "command",
    },
    ...(variant === "restricted"
      ? { cliToolAvailability: { native: [], openClaw: ["sessions_list"] } }
      : {}),
  });
  if (variant === "isolated") {
    context.params.isolatedCompletion = true;
  }
  context.params.abortSignal = signal;
  context.executionTarget = { kind: "plugin", execute };
  const calls: Array<{
    backendPreparedEnv?: Record<string, string>;
    version?: string;
    restricted?: boolean;
  }> = [];
  const cleanup = vi.fn(async () => {});
  context.preparedBackend.backendPreparedEnv = { GEMINI_CLI_HOME: "/staged-home" };
  context.preparedBackend.prepareUserSettingsAttempt = async (params) => {
    calls.push({
      backendPreparedEnv: params.backendPreparedEnv,
      version: await params.resolvePackageVersion(),
      restricted: params.restricted,
    });
    return { env: { GEMINI_CLI_HOME: "/attempt-home" }, cleanup };
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = await executePreparedCliRun(context);
  return { result, calls, cleanup };
}

it.skipIf(process.platform === "win32")(
  "stages user-scope MCP settings for an ordinary run using the resolved package version",
  async ({ signal }) => {
    const { result, calls, cleanup } = await runWithUserSettingsAttempt("ordinary", signal);
    expect(result.text).toBe("/attempt-home");
    expect(calls).toEqual([
      {
        backendPreparedEnv: { GEMINI_CLI_HOME: "/staged-home" },
        version: "0.60.0",
        restricted: false,
      },
    ]);
    expect(cleanup).toHaveBeenCalledTimes(1);
  },
);

it("lets the Gemini settings owner stage a restricted run's attempt", async ({ signal }) => {
  const { calls } = await runWithUserSettingsAttempt("restricted", signal);
  expect(calls).toEqual([
    {
      backendPreparedEnv: { GEMINI_CLI_HOME: "/staged-home" },
      version: "0.60.0",
      restricted: true,
    },
  ]);
});

it("keeps the existing launch env for isolated runs", async ({ signal }) => {
  const { result, calls, cleanup } = await runWithUserSettingsAttempt("isolated", signal);
  expect(result.text).toBe("/staged-home");
  expect(calls).toEqual([]);
  expect(cleanup).not.toHaveBeenCalled();
});
