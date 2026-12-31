import path from "node:path";
import type { Key } from "node:readline";
import { confirm as clackConfirm, isCancel } from "@clack/prompts";
import {
  listSandboxBrowsers,
  listSandboxContainers,
  removeSandboxBrowserContainer,
  removeSandboxContainer,
  type SandboxContainerInfo,
} from "../agents/sandbox/manage.js";
import { createSandboxScopeMatcher, removeSandboxRuntimes } from "../agents/sandbox/recreate.js";
import { formatCliCommand } from "../cli/command-format.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { hasErrnoCode } from "../infra/errno.js";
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
    originalDockerDaemon?: string;
    originalPodmanStore?: string;
    session?: string;
    agent?: string;
    browser: boolean;
    force: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  for (const [flag, value] of [
    ["--runtime", opts.runtime],
    ["--session", opts.session],
    ["--agent", opts.agent],
  ] as const) {
    if (value !== undefined && !value.trim()) {
      runtime.error(`${flag} must not be blank.`);
      runtime.exit(1);
      return;
    }
  }
  if (
    opts.originalDockerDaemon !== undefined &&
    (!opts.runtime || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/u.test(opts.originalDockerDaemon))
  ) {
    runtime.error("--original-docker-daemon requires --runtime and a valid Docker daemon ID.");
    runtime.exit(1);
    return;
  }
  if (
    opts.originalPodmanStore !== undefined &&
    (!opts.runtime ||
      !path.isAbsolute(opts.originalPodmanStore) ||
      opts.browser ||
      opts.originalDockerDaemon !== undefined)
  ) {
    runtime.error(
      "--original-podman-store requires --runtime and an absolute Podman graph-root path. Use it without --browser or --original-docker-daemon.",
    );
    runtime.exit(1);
    return;
  }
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
    onlineAlternative:
      selected.browser || selected.runtime
        ? undefined
        : "The running Gateway can recreate Docker sandboxes: https://docs.openclaw.ai/cli/sandbox#recreate-while-the-gateway-runs.",
    runLocal: async ({ assertCurrent, signal }) => {
      const matches = selected.runtime
        ? (item: Pick<SandboxContainerInfo, "containerName">) =>
            item.containerName === selected.runtime
        : createSandboxScopeMatcher({ sessionKey: selected.session, agent: selected.agent });
      const selection = { matches, liveStatus: selected.runtime ? "skip" : "required" } as const;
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
        const status =
          container.running === null ? "registered" : container.running ? "running" : "stopped";
        runtime.log(`  - ${label} (${status})`);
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
      await removeSandboxRuntimes<{ containerName: string }>(
        containers,
        async ({ containerName }) => {
          assertCurrent();
          if (selected.runtime) {
            await remove(containerName, assertCurrent, {
              signal,
              originalDockerDaemon: selected.originalDockerDaemon,
              originalPodmanStore: selected.originalPodmanStore,
            });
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
