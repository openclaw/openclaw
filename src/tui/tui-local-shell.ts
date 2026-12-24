import { randomUUID } from "node:crypto";
import type { Component, OverlayHandle, SelectItem } from "@earendil-works/pi-tui";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { truncateToVisibleWidth } from "../../packages/terminal-core/src/ansi.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { getProcessSupervisor, type ManagedRun } from "../process/supervisor/index.js";
import { createSearchableSelectList } from "./components/selectors.js";
import { formatTuiErrorMessage, sanitizeRenderableLine } from "./tui-formatters.js";

type LocalShellDeps = {
  chatLog: {
    children: readonly Component[];
    addSystem: (line: string) => void;
  };
  tui: {
    requestRender: () => void;
  };
  openOverlay: (component: Component) => OverlayHandle;
  closeOverlay: (handle: OverlayHandle) => void;
};

export function createLocalShellRunner(deps: LocalShellDeps) {
  let permission: "unasked" | "denied" | "allowed" = "unasked";
  let closing = false;
  let shutdownPromise: Promise<void> | undefined;
  let cancelPendingApproval: (() => void) | undefined;
  const supervisor = getProcessSupervisor();
  const scopeKey = `tui-local:${randomUUID()}`;
  const cleanupScope = supervisor.acquireScopeCleanup(scopeKey, { processTree: "required-all" });
  const maxChars = 40_000;

  const ensureLocalExecAllowed = async (): Promise<boolean> => {
    if (permission === "denied") {
      deps.chatLog.addSystem("local shell: not enabled for this session");
      deps.tui.requestRender();
      return false;
    }
    if (closing || permission === "allowed") {
      return !closing;
    }
    permission = "denied";

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      deps.chatLog.addSystem("Allow local shell commands for this session?");
      deps.chatLog.addSystem(
        "This runs commands on YOUR machine (not the gateway) and may delete files or reveal secrets.",
      );
      deps.chatLog.addSystem("Select Yes/No (arrows + Enter), Esc to cancel.");
      const selector = createSearchableSelectList(
        [
          { value: "no", label: "No" },
          { value: "yes", label: "Yes" },
        ],
        2,
      );
      const finish = (allowed: boolean, message: string) => {
        if (settled) {
          return;
        }
        settled = true;
        deps.closeOverlay(overlayHandle);
        cancelPendingApproval = undefined;
        if (allowed) {
          permission = "allowed";
        }
        deps.chatLog.addSystem(message);
        deps.tui.requestRender();
        resolve(allowed);
      };
      selector.onSelect = (item: SelectItem) => {
        const allowed = item.value === "yes" && !closing;
        finish(
          allowed,
          allowed ? "local shell: enabled for this session" : "local shell: not enabled",
        );
      };
      selector.onCancel = () => finish(false, "local shell: cancelled");
      const overlayHandle = deps.openOverlay(selector);
      cancelPendingApproval = selector.onCancel;
      deps.tui.requestRender();
    });
  };

  const runLocalShellLine = async (line: string) => {
    const cmd = line.slice(1);
    if (cmd === "") {
      return;
    }

    const allowed = await ensureLocalExecAllowed();
    if (!allowed || closing) {
      return;
    }

    const cwd = tryProcessCwd();
    if (!cwd) {
      deps.chatLog.addSystem(
        "local shell: working directory was deleted; cd to an existing directory first",
      );
      deps.tui.requestRender();
      return;
    }

    deps.chatLog.addSystem(`[local] $ ${cmd}`);
    const commandEntry = deps.chatLog.children.at(-1);
    deps.tui.requestRender();

    let stdout = "";
    let stderr = "";
    let error: unknown;
    let result: Awaited<ReturnType<ManagedRun["wait"]>> | undefined;
    let run: ManagedRun | undefined;
    try {
      run = await supervisor.spawn({
        mode: "anchored-shell",
        command: cmd,
        scopeKey,
        cwd,
        env: { ...process.env, OPENCLAW_SHELL: "tui-local" },
        captureOutput: false,
        onStdout: (chunk) => {
          stdout = sliceUtf16Safe(stdout + chunk, -maxChars);
        },
        onStderr: (chunk) => {
          stderr = sliceUtf16Safe(stderr + chunk, -maxChars);
        },
      });
      if (closing) {
        return;
      }
      result = await run.wait();
    } catch (caught) {
      error = caught;
    } finally {
      run?.detachOutput?.();
    }
    const combined = sliceUtf16Safe(
      stdout + (stderr ? (stdout ? "\n" : "") + stderr : ""),
      -maxChars,
    ).trimEnd();

    if (commandEntry && !deps.chatLog.children.includes(commandEntry)) {
      deps.chatLog.addSystem(
        [
          truncateToVisibleWidth(
            `[local] $ ${sanitizeRenderableLine(cmd)}`,
            Math.max(0, (process.stdout.columns ?? 80) - 2),
          ),
          ...(combined ? combined.split("\n").map((lineLocal) => `[local] ${lineLocal}`) : []),
        ].join("\n"),
      );
    } else if (combined) {
      for (const lineLocal of combined.split("\n")) {
        deps.chatLog.addSystem(`[local] ${lineLocal}`);
      }
    }
    const status = error
      ? `error: ${formatTuiErrorMessage(error)}`
      : `exit ${result?.exitCode ?? "?"}`;
    deps.chatLog.addSystem(
      `[local] ${status}${result?.exitSignal ? ` (signal ${result.exitSignal})` : ""}`,
    );
    deps.tui.requestRender();
  };

  const shutdown = () =>
    (shutdownPromise ??= (async () => {
      closing = true;
      cancelPendingApproval?.();
      await cleanupScope();
    })());

  return { ensureLocalExecAllowed, runLocalShellLine, shutdown };
}
