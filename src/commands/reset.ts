// Stop managed Gateway services before deleting broader state.
import fs from "node:fs/promises";
import path from "node:path";
import { cancel, confirm, isCancel } from "@clack/prompts";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { selectStyled } from "../../packages/terminal-core/src/prompt-select-styled.js";
import {
  stylePromptMessage,
  stylePromptTitle,
} from "../../packages/terminal-core/src/prompt-style.js";
import { formatCliCommand } from "../cli/command-format.js";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { resolveConfigPath } from "../config/config.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { readPackageName } from "../infra/package-json.js";
import { packageReleaseGlobalRoot } from "../infra/package-release-slot-path.js";
import { isOpenClawOwnedPackagePrefix } from "../infra/package-release-slot.js";
import { lstatIfExists, realpathOrResolve } from "../infra/path-existence.js";
import type { RuntimeEnv } from "../runtime.js";
import { shellEscapeBackslash as quote } from "../shared/shell-quote.js";
import { resolveCleanupPlanForDryRun, resolveCleanupPlanForRemoval } from "./cleanup-plan.js";
import { stopGatewayForCleanup } from "./cleanup-service.js";
import {
  removeConfigCredentialsAndSessions,
  removePath,
  removeStateAndLinkedPaths,
  removeWorkspaceDirs,
} from "./cleanup-utils.js";

type ResetScope = "config" | "config+creds+sessions" | "full";

type ResetOptions = {
  scope?: ResetScope;
  yes?: boolean;
  nonInteractive?: boolean;
  dryRun?: boolean;
};

// November's OpenClaw.app installs a profile shim and a relative runtime/current
// link. Keep the exact link and its build, not every file below bin or runtime.
async function macosAppCliPaths(state: string): Promise<string[]> {
  if (process.platform !== "darwin") {
    return [];
  }
  const runtime = path.join(state, "runtime");
  const current = path.join(runtime, "current");
  const launcher = path.join(state, "bin", "openclaw");
  const link = await fs.lstat(current).catch(ignoreMissingPath);
  if (!link?.isSymbolicLink()) {
    return [];
  }
  const build = await fs.readlink(current);
  if (
    !build ||
    build.startsWith(".") ||
    build.includes(".partial-") ||
    path.basename(build) !== build ||
    ["current", "previous", "service"].includes(build)
  ) {
    return [];
  }
  const target = path.join(runtime, build);
  const root = path.join(current, "lib/node_modules/openclaw");
  if (
    !(await fs.lstat(runtime)).isDirectory() ||
    !(await fs.lstat(target).catch(ignoreMissingPath))?.isDirectory() ||
    (await readInstallOwner(root))?.owner !== "macos-app" ||
    !(await fs.lstat(path.dirname(launcher)).catch(ignoreMissingPath))?.isDirectory()
  ) {
    return [];
  }
  const entry = await fs.lstat(launcher).catch(ignoreMissingPath);
  if (!entry?.isFile() || !(entry.mode & 0o111) || entry.size > 16_384) {
    return [];
  }
  const profile = normalizeProfileName(process.env.OPENCLAW_PROFILE);
  const profileLine = profile ? `export OPENCLAW_PROFILE=${quote(profile)}\n` : "";
  const expected = `#!/bin/sh
# OpenClaw.app managed CLI (bundled runtime)
${profileLine}export OPENCLAW_SQLITE_LIBRARY=${quote(path.join(current, "lib/libsqlite3.dylib"))}
exec ${quote(path.join(current, "bin/bun"))} ${quote(path.join(root, "openclaw.mjs"))} "$@"
`;
  const { buffer } = await readRegularFile({ filePath: launcher, maxBytes: 16_384 });
  return buffer.toString("utf8") === expected ? [launcher, current, target] : [];
}

async function resolveCliInstallation(stateDir: string): Promise<string[]> {
  const root = await realpathOrResolve(stateDir);
  const launcher = path.join(root, "bin", "openclaw");
  const tools = path.join(root, "tools");
  const node = path.join(tools, "node");
  const prefix = await realpathOrResolve(node);
  if (
    path.dirname(prefix) !== tools ||
    !isOpenClawOwnedPackagePrefix(prefix, root) ||
    !(await lstatIfExists(launcher))?.isFile() ||
    (await readPackageName(path.join(packageReleaseGlobalRoot(prefix), "openclaw"))) !== "openclaw"
  ) {
    return [];
  }
  // The removal walk preserves link entries, not their targets.
  return [launcher, node, prefix];
}

export async function resetCommand(runtime: RuntimeEnv, opts: ResetOptions) {
  const interactive = !opts.nonInteractive;
  if (!interactive && !opts.yes) {
    runtime.error("Non-interactive mode requires --yes.");
    runtime.exit(1);
    return;
  }

  let scope = opts.scope;
  if (!scope) {
    if (!interactive) {
      runtime.error("Non-interactive mode requires --scope.");
      runtime.exit(1);
      return;
    }
    const selection = await selectStyled<ResetScope>({
      message: "Reset scope",
      options: [
        {
          value: "config",
          label: "Config only",
          hint: "openclaw.json",
        },
        {
          value: "config+creds+sessions",
          label: "Config + credentials + sessions",
          hint: "keeps workspace + auth profiles",
        },
        {
          value: "full",
          label: "Full reset",
          hint: "state dir + workspace",
        },
      ],
      initialValue: "config+creds+sessions",
    });
    if (typeof selection === "symbol") {
      cancel(stylePromptTitle("Reset cancelled.") ?? "Reset cancelled.");
      runtime.exit(0);
      return;
    }
    scope = selection;
  }

  if (!["config", "config+creds+sessions", "full"].includes(scope)) {
    runtime.error('Invalid --scope. Expected "config", "config+creds+sessions", or "full".');
    runtime.exit(1);
    return;
  }

  if (interactive && !opts.yes) {
    const ok = await confirm({
      message: stylePromptMessage(`Proceed with ${scope} reset?`),
    });
    if (isCancel(ok) || !ok) {
      cancel(stylePromptTitle("Reset cancelled.") ?? "Reset cancelled.");
      runtime.exit(0);
      return;
    }
  }

  const dryRun = Boolean(opts.dryRun);
  if (scope === "config") {
    const configPath = resolveConfigPath();
    if (!(await removePath(configPath, runtime, { dryRun, configFile: true })).ok) {
      runtime.error("Reset incomplete. Resolve the removal error above, then retry reset.");
      runtime.exit(1);
    }
    return;
  }

  runtime.log(`Recommended first: ${formatCliCommand("openclaw backup create")}`);
  if (dryRun) {
    runtime.log("[dry-run] stop gateway service");
  } else if (!(await stopGatewayForCleanup(runtime, "reset"))) {
    runtime.exit(1);
    return;
  }

  const cleanupPlan = dryRun
    ? await resolveCleanupPlanForDryRun()
    : await resolveCleanupPlanForRemoval(runtime);
  if (!cleanupPlan) {
    runtime.exit(1);
    return;
  }
  let failed = false;
  if (scope === "config+creds+sessions") {
    try {
      failed = !(await removeConfigCredentialsAndSessions(cleanupPlan, runtime, { dryRun }));
    } catch (error) {
      runtime.error(error instanceof Error ? error.message : String(error));
      runtime.exit(1);
      return;
    }
  }

  if (scope === "full") {
    const stateRemoved = await removeStateAndLinkedPaths(cleanupPlan, runtime, {
      dryRun,
      preservePaths: [
        ...(await resolveCliInstallation(cleanupPlan.stateDir)),
        ...(await macosAppCliPaths(cleanupPlan.stateDir)),
      ],
    });
    const workspaceFailures = await removeWorkspaceDirs(cleanupPlan.workspaceDirs, runtime, {
      dryRun,
      removeStateRows: !stateRemoved,
    });
    failed = !stateRemoved || workspaceFailures.length > 0;
  }
  if (failed) {
    runtime.error("Reset incomplete. Resolve the cleanup errors above, then retry reset.");
    runtime.exit(1);
    return;
  }
  runtime.log(`Next: ${formatCliCommand("openclaw onboard --install-daemon")}`);
}
