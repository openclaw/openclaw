import type { Key } from "node:readline";
import { isatty } from "node:tty";
import { confirm as clackConfirm, isCancel, text as clackText } from "@clack/prompts";
import {
  listSandboxBrowsers,
  listSandboxContainers,
  removeSandboxBrowserContainer,
  removeSandboxContainer,
  type SandboxContainerInfo,
} from "../agents/sandbox/manage.js";
import { createSandboxScopeMatcher, removeSandboxRuntimes } from "../agents/sandbox/recreate.js";
import { formatCliCommand } from "../cli/command-format.js";
import { holdsOfflineLocalState, runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";

function unknownStatus(container: SandboxContainerInfo) {
  if (container.unknownReason === "docker-identity") {
    return "unknown (Docker container identity unverified)";
  }
  if (container.unknownReason === "docker-inspection") {
    return "unknown (Docker inspection failed)";
  }
  if (container.unknownReason === "inspection") {
    return "unknown (runtime inspection failed)";
  }
  if (container.backendId === "ssh" || container.backendId === "openshell") {
    return container.backendId === "ssh"
      ? "unknown (check SSH ownership and connection)"
      : "unknown (check OpenShell ownership and connection)";
  }
  return container.sessionKey === "shared" && !container.backendTarget && !container.dockerDaemonId
    ? "unknown (original Docker daemon unverified)"
    : "unknown (Docker not found)";
}

function displayStatus(container: SandboxContainerInfo, runtime: RuntimeEnv): void {
  const status =
    container.running === null
      ? unknownStatus(container)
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

function formatRuntimeName({
  runtimeLabel,
  containerName,
  retainedFrom,
}: SandboxContainerInfo): string {
  if (retainedFrom) {
    return containerName + " (saved for recovery from " + retainedFrom + ")";
  }
  return runtimeLabel && runtimeLabel !== containerName
    ? `${runtimeLabel} (${containerName})`
    : containerName;
}

function formatRecreateRuntimeLabel(container: SandboxContainerInfo): string {
  return `${formatRuntimeName(container)} [${container.backendId ?? "docker"}]`;
}

async function confirmRecreate(): Promise<boolean | symbol | undefined> {
  const input = process.stdin;
  if (input.readableEnded || input.destroyed) {
    return undefined;
  }
  if (!input.isTTY) {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of input.iterator({ destroyOnReturn: false })) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const end = bytes.findIndex((byte) => byte === 0x03 || byte === 0x0a || byte === 0x0d);
        if (end < 0) {
          chunks.push(bytes);
          continue;
        }
        if (bytes[end] === 0x03) {
          return false;
        }
        chunks.push(bytes.subarray(0, end));
        break;
      }
    } catch (error) {
      if (hasErrnoCode(error, "ERR_STREAM_PREMATURE_CLOSE")) {
        return undefined;
      }
      throw error;
    } finally {
      input.pause();
      input.unref?.();
    }
    const answer = Buffer.concat(chunks).toString("utf8").trim().toLowerCase();
    if (answer === "y" || answer === "yes") {
      return true;
    }
    if (answer === "n" || answer === "no") {
      return false;
    }
    return undefined;
  }

  const eof = new AbortController();
  let pendingEof: NodeJS.Immediate | undefined;
  const inputClosed = () => {
    pendingEof ??= setImmediate(() => eof.abort());
  };
  const onKeypress = (text: string | undefined, key: Key | undefined) => {
    if (text === "\u0004" || (key?.ctrl === true && key.name === "d")) {
      eof.abort();
    }
  };
  input.once("end", inputClosed);
  input.once("close", inputClosed);
  input.on("keypress", onKeypress);
  try {
    const answer = await clackConfirm({
      message: "This will stop and remove these containers. Continue?",
      initialValue: false,
      input,
      signal: eof.signal,
    });
    return isCancel(answer) && eof.signal.aborted ? undefined : answer;
  } finally {
    clearImmediate(pendingEof);
    input.off("end", inputClosed);
    input.off("close", inputClosed);
    input.off("keypress", onKeypress);
  }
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
        runtime.log(`  ${formatRuntimeName(browser)}`);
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
      runtime.log(`  ${formatRuntimeName(container)}`);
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

export async function sandboxRetireOrphanCommand(
  opts: { runtime: string; browser: boolean },
  runtime: RuntimeEnv,
): Promise<void> {
  return manageLegacyDockerRuntime(opts, runtime);
}

type OriginalDockerIdentity = { daemon: string; instance: string };

export async function sandboxBindOriginalCommand(
  opts: { runtime: string; browser: boolean } & OriginalDockerIdentity,
  runtime: RuntimeEnv,
) {
  if (!/^[a-f0-9]{64}$/u.test(opts.instance) || !/^[a-zA-Z0-9:_.-]+$/u.test(opts.daemon)) {
    throw new Error("Specify the original Docker daemon ID and full container ID.");
  }
  return manageLegacyDockerRuntime(opts, runtime, opts);
}

async function manageLegacyDockerRuntime(
  opts: { runtime: string; browser: boolean },
  runtime: RuntimeEnv,
  original?: OriginalDockerIdentity,
) {
  const name = opts.runtime;
  const kind = opts.browser ? "browser" : "container";
  const method = original ? "sandbox.bind-original" : "sandbox.retire-orphan";
  const requireTerminal = () => {
    if (
      !isatty(0) ||
      !isatty(1) ||
      process.env.OPENCLAW_SHELL ||
      process.env.OPENCLAW_SUBAGENT_EXEC ||
      process.env.OPENCLAW_CHANNEL_CONTEXT
    ) {
      throw new Error(
        "Run this command as the host administrator in a local terminal with the Gateway stopped.",
      );
    }
  };
  requireTerminal();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(name)) {
    throw new Error("Select one exact shared Docker registration by name.");
  }
  await runWithLocalStateOwner({
    method,
    params: {},
    target: name,
    onForeignOwner: "refuse",
    runLocal: async ({ localGatewayAbsent, assertCurrent, signal }) => {
      const assertOwner = () => {
        assertCurrent();
        requireTerminal();
        if (!localGatewayAbsent || !holdsOfflineLocalState([method])) {
          throw new Error("Stop the Gateway and acquire exclusive local state ownership first.");
        }
      };
      assertOwner();
      const {
        readSharedSandboxMounts,
        withSandboxRegistryEntryLock,
        removeSandboxRegistryGeneration,
        bindSharedSandboxRuntime,
        assertSandboxRegistryRetirementCurrent,
      } = await import("../agents/sandbox/registry.js");
      const selected = (await readSharedSandboxMounts()).find(
        (row) => row.kind === kind && row.entry.containerName === name,
      );
      if (
        !selected ||
        (selected.kind === "container" &&
          (selected.entry.backendId !== "docker" ||
            (selected.entry.runtimeState && selected.entry.runtimeState !== "ready"))) ||
        selected.entry.backendTarget ||
        selected.entry.dockerDaemonId ||
        selected.entry.instanceId
      ) {
        throw new Error(
          "Select one legacy shared Docker registration without a recorded origin. Use ordinary recreation for a known runtime.",
        );
      }
      const { entry } = selected;
      const { withSandboxRuntimePrune } = await import("../agents/sandbox/registry-lifecycle.js");
      const { hasActiveContainerUsage } = await import("../agents/sandbox/container-usage.js");
      const { hasSandboxPersistentExecCustody } =
        await import("../agents/sandbox/persistent-exec.js");
      const { BROWSER_BRIDGES } = await import("../agents/sandbox/browser-bridges.js");
      const { containerState } = await import("../agents/sandbox/container-inspect.js");
      const { DOCKER_SANDBOX_ENGINE } = await import("../agents/sandbox/container-engine.js");
      const { sandboxInspectionSignal } =
        await import("../agents/sandbox/docker-persistent-target.js");
      assertOwner();
      const inspectOriginal = async (identity: OriginalDockerIdentity) => {
        const { bindSelectedDockerDaemon } =
          await import("../agents/sandbox/docker-persistent-target.js");
        const { inspectSharedParent } =
          await import("../agents/sandbox/shared-workspace-transition.js");
        const inspection = sandboxInspectionSignal(signal);
        const { engine } = await bindSelectedDockerDaemon(identity.daemon, inspection);
        await inspectSharedParent(selected, engine, inspection, identity.instance, identity.daemon);
        assertOwner();
      };
      if (original) {
        await inspectOriginal(original);
      }
      const target = `${kind} ${name} ${entry.createdAtMs}`;
      const phrase = original
        ? `bind ${target} ${original.daemon} ${original.instance}`
        : `retired ${target}`;
      runtime.log(
        `Shared Docker ${kind} ${name}, created ${new Date(entry.createdAtMs).toISOString()}`,
      );
      runtime.log(
        original
          ? `Only confirm if you know this is the original Docker daemon and container for ${entry.workspaceDir}. OpenClaw will record both IDs. The next chat can reuse an unchanged read-write workspace or stop an idle container that still mounts the old shared root.`
          : "This removes only the local registration. You must ensure the original runtime can never access these workspaces again, even if its host or daemon is restored. Use ordinary recreation if the original is available.",
      );
      const answer = await clackText({
        message:
          (original
            ? "To confirm the original runtime, type "
            : "To attest that this exact runtime is permanently retired, type ") + phrase,
        signal,
      });
      if (answer !== phrase) {
        throw new Error("The action was not acknowledged. The registration was kept.");
      }
      let completed = false;
      await withSandboxRuntimePrune(entry, async (assertIdle) => {
        await withSandboxRegistryEntryLock(entry, async () => {
          const check = () => {
            assertOwner();
            assertIdle();
            assertSandboxRegistryRetirementCurrent(kind, entry);
            if (
              hasActiveContainerUsage(entry) ||
              [...BROWSER_BRIDGES.values()].some((bridge) => bridge.containerName === name)
            ) {
              throw new Error("The sandbox still has active work.");
            }
          };
          check();
          if (await hasSandboxPersistentExecCustody({ containerName: name })) {
            throw new Error(
              "Finish the persistent sandbox commands before changing this registration.",
            );
          }
          if (original) {
            await inspectOriginal(original);
            check();
            await bindSharedSandboxRuntime(
              selected,
              { instanceId: original.instance, dockerDaemonId: original.daemon },
              check,
            );
            completed = true;
            return;
          }
          const state = await containerState(DOCKER_SANDBOX_ENGINE, name, {
            strict: true,
            signal: sandboxInspectionSignal(signal),
          });
          if (state.exists) {
            throw new Error(
              "A container with this name still exists. Verify its owner and use ordinary recreation.",
            );
          }
          check();
          await removeSandboxRegistryGeneration(kind, entry, check, { requireUnchangedUse: true });
          completed = true;
        });
      });
      if (!completed) {
        throw new Error("The sandbox has active work. Try again after it finishes.");
      }
      runtime.log(
        original
          ? `Recorded the original Docker daemon and instance for ${name}. No container was stopped or removed.`
          : `Retired the local registration for ${name}. Files and Docker containers were left in place.`,
      );
    },
  });
}

export async function sandboxRecreateCommand(
  opts: {
    all: boolean;
    session?: string;
    runtime?: string;
    agent?: string;
    browser: boolean;
    force: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  for (const [flag, value] of [
    ["--session", opts.session],
    ["--agent", opts.agent],
    ["--runtime", opts.runtime],
  ] as const) {
    if (value !== undefined && !value.trim()) {
      runtime.error(`${flag} must not be blank.`);
      runtime.exit(1);
      return;
    }
  }
  if (opts.runtime !== undefined && !opts.session) {
    runtime.error("--runtime requires --session with an exact scope key.");
    runtime.exit(1);
    return;
  }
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
    onlineAlternative: selected.browser
      ? undefined
      : "The running Gateway can recreate Docker sandboxes: https://docs.openclaw.ai/cli/sandbox#recreate-while-the-gateway-runs.",
    runLocal: async ({ assertCurrent }) => {
      const matchesScope = createSandboxScopeMatcher({
        sessionKey: selected.session,
        agent: selected.agent,
      });
      const selection = {
        matches: (entry: Pick<SandboxContainerInfo, "sessionKey" | "containerName">) =>
          matchesScope(entry) &&
          (selected.runtime === undefined || entry.containerName === selected.runtime),
        requireLiveStatus: true,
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

      runtime.log("\nSandbox runtimes to be recreated:\n");
      runtime.log(selected.browser ? "\n🌐 Browser Containers:" : "📦 Sandbox Runtimes:");
      for (const container of containers) {
        const label = selected.browser
          ? formatRuntimeName(container)
          : formatRecreateRuntimeLabel(container);
        runtime.log(
          `  - ${label} (${container.running === null ? unknownStatus(container) : container.running ? "running" : "stopped"})`,
        );
      }
      runtime.log(`\nTotal: ${containers.length} runtime(s)`);

      if (!selected.force) {
        const answer = await confirmRecreate();
        if (answer === undefined) {
          runtime.error(
            `Sandbox recreate needs a confirmation answer. Run ${formatCliCommand(`openclaw sandbox list${selected.browser ? " --browser" : ""}`)} to inspect active runtimes, then confirm in a terminal or add --force to remove them non-interactively.`,
          );
          process.exitCode = 1;
          return;
        }
        if (answer !== true) {
          runtime.log("Cancelled.");
          return;
        }
      }

      assertCurrent();
      runtime.log("\nRemoving sandbox runtimes...\n");

      let successCount = 0;
      const remove = selected.browser ? removeSandboxBrowserContainer : removeSandboxContainer;
      await removeSandboxRuntimes<SandboxContainerInfo>(
        containers,
        async ({ containerName, inspectionFailure }) => {
          assertCurrent();
          if (inspectionFailure) {
            throw inspectionFailure.error;
          }
          if (selected.session === "shared" && selected.runtime === containerName) {
            await remove(containerName, assertCurrent, true);
          } else {
            await remove(containerName);
          }
        },
        ({ containerName }, failure) => {
          if (failure) {
            runtime.error(
              `Failed to remove ${containerName}: ${formatErrorMessage(failure.error)}.`,
            );
            return;
          }
          runtime.log(`✓ Removed ${containerName}`);
          successCount++;
        },
      );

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
