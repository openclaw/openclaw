#!/usr/bin/env node
// Sealed CLI composition root for the private macOS app node-host worker.
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ensureCliExecutionBootstrap } from "../cli/command-execution-startup.js";
import { resolveCliStartupPolicy } from "../cli/command-startup-policy.js";
import { prepareCliDatabaseEngine } from "../cli/database-engine-selection.js";
import { loadCliDotEnv } from "../cli/dotenv.js";
import { withConsoleLogsRoutedToStderrForJson } from "../cli/json-output-mode.js";
import { createNodeWorkerCommand } from "../cli/node-cli/command-options.js";
import { runCliWithExitFinalization } from "../cli/one-shot-exit.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { withCliPluginInvocation } from "../cli/run-main-plugin-cache.js";
import { withCliProcessScope } from "../cli/runtime-cleanup-scope.js";
import { closeCliResources } from "../cli/runtime-cleanup.js";
import { installDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { normalizeEnv } from "../infra/env.js";
import { isMainModule } from "../infra/is-main.js";
import { ensureOpenClawExecMarkerOnProcess } from "../infra/openclaw-exec-env.js";
import { assertSupportedRuntime } from "../infra/runtime-guard.js";
import { installProcessWarningFilter } from "../infra/warning-filter.js";
import { enableConsoleCapture } from "../logging.js";
import { defaultRuntime } from "../runtime.js";
import { runNodeHostWorker } from "./worker.js";

const COMMAND_PATH = ["node", "worker"] as const;

export function resolveMacNodeWorkerArgv(argv: string[]): {
  argv: string[];
  profile: string | null;
  desktopSharingEnabled?: boolean;
} {
  const parsed = parseCliProfileArgs(argv);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const command = parsed.argv.slice(2);
  // Share the CLI's option semantics without registering its other commands.
  const worker = createNodeWorkerCommand();
  const remaining = worker.parseOptions(command.slice(COMMAND_PATH.length));
  if (
    !COMMAND_PATH.every((value, index) => command[index] === value) ||
    remaining.operands.length ||
    remaining.unknown.length
  ) {
    throw new Error("Private macOS worker accepts only: node worker");
  }
  return {
    argv: parsed.argv,
    profile: parsed.profile,
    desktopSharingEnabled: worker.opts<{ desktopSharing?: boolean }>().desktopSharing,
  };
}

async function runMacNodeWorkerEntry(argv: string[] = process.argv): Promise<void> {
  const parsed = resolveMacNodeWorkerArgv(argv);
  process.title = "openclaw-node-worker";
  ensureOpenClawExecMarkerOnProcess();
  installProcessWarningFilter();
  normalizeEnv();
  if (parsed.profile) {
    applyCliProfileEnv({ profile: parsed.profile });
  }
  loadCliDotEnv();
  enableConsoleCapture();
  await assertSupportedRuntime(undefined, undefined, parsed.argv, true, { ...process.env });
  const startupPolicy = resolveCliStartupPolicy({
    argv: parsed.argv,
    commandPath: [...COMMAND_PATH],
    jsonOutputMode: false,
    machineOutputMode: true,
  });
  await withConsoleLogsRoutedToStderrForJson(
    parsed.argv,
    async () => {
      await prepareCliDatabaseEngine(parsed.argv);
      await ensureCliExecutionBootstrap({
        runtime: defaultRuntime,
        commandPath: [...COMMAND_PATH],
        startupPolicy,
      });
      await runNodeHostWorker({ desktopSharingEnabled: parsed.desktopSharingEnabled });
    },
    { machineOutput: true, retainRoutingUntilProcessExit: true },
  );
}

if (isMainModule({ currentFile: fileURLToPath(import.meta.url) })) {
  // Like the CLI's `node worker`, release SQLite handles after each read. The
  // app can stay open while a Gateway update needs exclusive state access.
  installDatabaseProcessRole("cli-oneshot");
  // This sealed entry bypasses runMain. Give its registrations and plugin
  // children the same explicit executable lifetime, including failed startup.
  await runCliWithExitFinalization({
    run: () =>
      withCliProcessScope(() =>
        withCliPluginInvocation(false, async (cleanup) => {
          const resources = cleanup?.pluginResources;
          try {
            await (resources
              ? resources.run(() => runMacNodeWorkerEntry())
              : runMacNodeWorkerEntry());
          } finally {
            try {
              await closeCliResources(cleanup);
            } finally {
              await resources?.release();
            }
          }
        }),
      ),
    onError: (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  });
}
