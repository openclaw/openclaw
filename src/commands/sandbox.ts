import { confirm as clackConfirm } from "@clack/prompts";
import {
  listSandboxBrowsers,
  listSandboxContainers,
  type SandboxContainerInfo,
} from "../agents/sandbox/manage.js";
import {
  createSandboxRecreateMatcher,
  removeSandboxRuntimes,
  type SandboxRecreateScope,
} from "../agents/sandbox/recreate.js";
import { formatCliCommand } from "../cli/command-format.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";

function displayStatus(container: SandboxContainerInfo, runtime: RuntimeEnv): void {
  const status =
    container.running === null
      ? "unknown (Docker not found)"
      : container.running
        ? "🟢 running"
        : "⚫ stopped";
  const match = container.imageMatch === null ? "" : container.imageMatch ? " ✓" : " ⚠️  mismatch";
  runtime.log(`    Status:  ${status}`);
  runtime.log(`    ${container.configLabelKind ?? "Image"}:   ${container.image}${match}`);
}

function displayUsage(container: SandboxContainerInfo, runtime: RuntimeEnv): void {
  const now = Date.now();
  const elapsed = (timestamp: number) =>
    Number.isFinite(timestamp) && timestamp > 0
      ? (formatDurationCompact(now - timestamp, { spaced: true }) ?? "0s")
      : "unknown";
  runtime.log(`    Age:     ${elapsed(container.createdAtMs)}`);
  runtime.log(`    Idle:    ${elapsed(container.lastUsedAtMs)}`);
  runtime.log(`    Session: ${container.sessionKey}`);
  runtime.log("");
}

function formatRecreateRuntimeLabel(container: SandboxContainerInfo): string {
  return `${container.runtimeLabel ?? container.containerName} [${container.backendId ?? "docker"}]`;
}

export async function sandboxListCommand(
  opts: {
    browser: boolean;
    json: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  const containers = opts.browser ? [] : await listSandboxContainers();
  const browsers = opts.browser ? await listSandboxBrowsers() : [];

  if (opts.json) {
    writeRuntimeJson(runtime, { containers, browsers });
    return;
  }

  if (opts.browser) {
    if (browsers.length === 0) {
      runtime.log("No sandbox browser containers found.");
    } else {
      runtime.log("\n🌐 Sandbox Browser Containers:\n");
      for (const browser of browsers) {
        runtime.log(`  ${browser.containerName}`);
        displayStatus(browser, runtime);
        runtime.log(`    CDP:     ${browser.cdpPort}`);
        if (browser.noVncPort) {
          runtime.log(`    noVNC:   ${browser.noVncPort}`);
        }
        displayUsage(browser, runtime);
      }
    }
  } else if (containers.length === 0) {
    runtime.log("No sandbox runtimes found.");
  } else {
    runtime.log("\n📦 Sandbox Runtimes:\n");
    for (const container of containers) {
      runtime.log(`  ${container.runtimeLabel ?? container.containerName}`);
      displayStatus(container, runtime);
      runtime.log(`    Backend: ${container.backendId ?? "docker"}`);
      displayUsage(container, runtime);
    }
  }

  const entries = opts.browser ? browsers : containers;
  const runningCount = entries.filter((entry) => entry.running).length;
  const unknownCount = entries.filter((entry) => entry.running === null).length;
  const mismatchCount = entries.filter((entry) => entry.imageMatch === false).length;
  runtime.log(
    `Total: ${entries.length} (${runningCount} running${unknownCount ? `, ${unknownCount} unknown` : ""})`,
  );
  if (mismatchCount > 0) {
    runtime.log(`\n⚠️  ${mismatchCount} runtime(s) with config mismatch detected.`);
    const command = formatCliCommand(
      `openclaw sandbox recreate --all${opts.browser ? " --browser" : ""}`,
    );
    runtime.log(`   Run '${command}' to update all runtimes.`);
  }
}

export async function sandboxRecreateCommand(
  opts: {
    all: boolean;
    session?: string;
    agent?: string;
    browser: boolean;
    force: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  if (!opts.all && !opts.session && !opts.agent) {
    runtime.error(
      `Choose the sandbox scope: --all, --session <key>, or --agent <id>. Run ${formatCliCommand(`openclaw sandbox list${opts.browser ? " --browser" : ""}`)} to inspect active runtimes first.`,
    );
    runtime.exit(1);
    return;
  }
  if ([opts.all, opts.session, opts.agent].filter(Boolean).length > 1) {
    runtime.error("Choose only one sandbox scope: --all, --session, or --agent.");
    runtime.exit(1);
    return;
  }

  const selected = { ...opts };
  await runWithLocalStateOwner({
    method: "sandbox.recreate",
    params: {},
    target: selected.session ?? selected.agent ?? "all sandbox runtimes",
    onForeignOwner: "refuse",
    runLocal: async ({ assertCurrent }) => {
      const scope: SandboxRecreateScope = selected.session
        ? { sessionKey: selected.session }
        : selected.agent
          ? { agent: selected.agent }
          : { all: true };
      const matches = createSandboxRecreateMatcher(scope);
      const selection = { matches, requireLiveStatus: true };
      const containers = selected.browser
        ? await listSandboxBrowsers(selection)
        : await listSandboxContainers(selection);
      assertCurrent();

      if (containers.length === 0) {
        runtime.log(
          `No sandbox runtimes found matching the criteria. Run ${formatCliCommand(`openclaw sandbox list${selected.browser ? " --browser" : ""}`)} to inspect active runtimes.`,
        );
        return;
      }

      runtime.log("\nSandbox runtimes to be recreated:\n");
      runtime.log(selected.browser ? "\n🌐 Browser Containers:" : "📦 Sandbox Runtimes:");
      for (const container of containers) {
        const label = selected.browser
          ? container.containerName
          : formatRecreateRuntimeLabel(container);
        runtime.log(`  - ${label} (${container.running ? "running" : "stopped"})`);
      }
      runtime.log(`\nTotal: ${containers.length} runtime(s)`);

      if (
        !selected.force &&
        (await clackConfirm({
          message: "This will stop and remove these containers. Continue?",
          initialValue: false,
        })) !== true
      ) {
        runtime.log("Cancelled.");
        return;
      }

      assertCurrent();
      runtime.log("\nRemoving sandbox runtimes...\n");

      const result = await removeSandboxRuntimes({
        containerNames: containers.map(({ containerName }) => containerName),
        browser: selected.browser,
        beforeEach: assertCurrent,
        onRemoved: (containerName) => {
          runtime.log(`✓ Removed ${containerName}`);
        },
        onError: (containerName, message) => {
          runtime.error(`Failed to remove ${containerName}: ${message}.`);
        },
      });

      const successCount = result.removed.length;
      const failCount = result.errors.length;
      runtime.log(`\nDone: ${successCount} removed, ${failCount} failed`);
      if (successCount > 0) {
        runtime.log("\nRuntimes will be automatically recreated when the agent is next used.");
      }
      if (failCount > 0) {
        runtime.error(
          `Run ${formatCliCommand(`openclaw sandbox list${selected.browser ? " --browser" : ""}`)} to inspect what remains.`,
        );
        runtime.exit(1);
      }
    },
  });
}
