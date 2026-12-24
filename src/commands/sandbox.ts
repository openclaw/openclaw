import { confirm as clackConfirm } from "@clack/prompts";
import {
  listSandboxBrowsers,
  listSandboxContainers,
  removeSandboxBrowserContainer,
  removeSandboxContainer,
  type SandboxContainerInfo,
} from "../agents/sandbox/manage.js";
import {
  createDisjointLegacySandboxRecreation,
  prepareLegacySharedWorkspaceRecreation,
} from "../agents/sandbox/shared-workspace-recreate.js";
import { formatCliCommand } from "../cli/command-format.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { formatErrorMessage } from "../infra/errors.js";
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
    runtime?: string;
    session?: string;
    agent?: string;
    browser: boolean;
    force: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  if (!opts.all && !opts.runtime && !opts.session && !opts.agent) {
    runtime.error(
      `Choose the sandbox scope: --all, --runtime <name>, --session <key>, or --agent <id>. Run ${formatCliCommand(`openclaw sandbox list${opts.browser ? " --browser" : ""}`)} to inspect active runtimes first.`,
    );
    runtime.exit(1);
    return;
  }
  if ([opts.all, opts.runtime, opts.session, opts.agent].filter(Boolean).length > 1) {
    runtime.error("Choose only one sandbox scope: --all, --runtime, --session, or --agent.");
    runtime.exit(1);
    return;
  }

  const selected = { ...opts };
  await runWithLocalStateOwner({
    method: "sandbox.recreate",
    params: {},
    target: selected.runtime ?? selected.session ?? selected.agent ?? "all sandbox runtimes",
    onForeignOwner: "refuse",
    runLocal: async ({ assertCurrent, signal }) => {
      const recovery = selected.runtime
        ? await prepareLegacySharedWorkspaceRecreation({
            containerName: selected.runtime,
            browser: selected.browser,
            assertCurrent,
            signal,
          })
        : null;
      if (recovery) {
        runtime.log(
          `Legacy runtime: ${recovery.containerName}\nEngine: ${recovery.engine} ${recovery.target}\nEndpoint: ${recovery.endpoint}\nContainer: ${recovery.id ?? "absent"}${recovery.store ? `\nStore: ${recovery.store}` : ""}${recovery.id ? "" : "\nNo runtime remains on this engine."}`,
        );
        if (
          !selected.force &&
          (await clackConfirm({
            message: recovery.id
              ? "Confirm this is the original engine and runtime. Stop and retain it for recreation?"
              : "Confirm this is the original engine and the runtime is gone. Remove its stale registry entry?",
            initialValue: false,
          })) !== true
        ) {
          runtime.log("Cancelled.");
          return;
        }
        assertCurrent();
        await recovery.run();
        runtime.log(
          recovery.id
            ? `Retained ${recovery.containerName} on its original engine. The runtime will be recreated when its agent is next used.`
            : `Removed the stale registry entry for ${recovery.containerName}. The runtime will be recreated when its agent is next used.`,
        );
        return;
      }
      const agentPrefix = `agent:${selected.agent}`;
      const matches = selected.runtime
        ? (item: Pick<SandboxContainerInfo, "containerName">) =>
            item.containerName === selected.runtime
        : selected.session
          ? (item: Pick<SandboxContainerInfo, "sessionKey">) => item.sessionKey === selected.session
          : selected.agent
            ? (item: Pick<SandboxContainerInfo, "sessionKey">) =>
                item.sessionKey === agentPrefix || item.sessionKey.startsWith(`${agentPrefix}:`)
            : undefined;
      const statusErrors = new Map<string, unknown>();
      const selection = {
        matches,
        requireLiveStatus: true,
        onStatusError: selected.runtime
          ? undefined
          : (entry: Pick<SandboxContainerInfo, "containerName">, error: unknown) => {
              assertCurrent();
              statusErrors.set(entry.containerName, error);
            },
      };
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

      const legacyCommand = (container: SandboxContainerInfo) => {
        const backend = container.backendId ?? "docker";
        return !selected.runtime &&
          container.workspaceLayoutVersion !== 1 &&
          (backend === "docker" || backend === "podman")
          ? formatCliCommand(
              `openclaw sandbox recreate --runtime ${container.containerName}${selected.browser ? " --browser" : ""}`,
            )
          : undefined;
      };
      const reportFailure = (container: SandboxContainerInfo, action: string, error: unknown) => {
        const message = formatErrorMessage(error);
        runtime.error(`Failed to ${action} ${container.containerName}: ${message}.`);
        const command = legacyCommand(container);
        if (command && !message.includes(command)) {
          runtime.error(
            `Select its original engine and use ${command} to preserve and recreate it.`,
          );
        }
      };
      const available = containers.filter((container) => {
        if (!statusErrors.has(container.containerName)) {
          return true;
        }
        reportFailure(container, "inspect", statusErrors.get(container.containerName));
        return false;
      });
      if (!available.length) {
        throw new Error(formatErrorMessage(statusErrors.values().next().value));
      }
      runtime.log("\nSandbox runtimes to be recreated:\n");
      runtime.log(selected.browser ? "\n🌐 Browser Containers:" : "📦 Sandbox Runtimes:");
      for (const container of available) {
        const label = selected.browser
          ? container.containerName
          : formatRecreateRuntimeLabel(container);
        runtime.log(`  - ${label} (${container.running ? "running" : "stopped"})`);
      }
      runtime.log(`\nTotal: ${available.length} runtime(s)`);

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

      let successCount = 0;
      const remove = selected.browser ? removeSandboxBrowserContainer : removeSandboxContainer;
      let removeLegacy: ReturnType<typeof createDisjointLegacySandboxRecreation> | undefined;
      for (const container of available) {
        const { containerName } = container;
        try {
          assertCurrent();
          if (legacyCommand(container)) {
            if (selected.browser) {
              throw new Error("The original browser engine is unverified");
            }
            removeLegacy ??= createDisjointLegacySandboxRecreation({ assertCurrent, signal });
            await removeLegacy(containerName);
          } else {
            await remove(containerName);
          }
          runtime.log(`✓ Removed ${containerName}`);
          successCount++;
        } catch (err) {
          reportFailure(container, "remove", err);
        }
      }

      const failCount = containers.length - successCount;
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
