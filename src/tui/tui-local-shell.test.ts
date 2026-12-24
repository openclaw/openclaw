import type { Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { visibleWidth } from "../../packages/terminal-core/src/ansi.js";
import { createRunExit } from "../agents/bash-tools.exec-runtime.test-support.js";
import * as safeCwd from "../infra/safe-cwd.js";
import {
  getProcessSupervisor,
  type ManagedRun,
  type ProcessSupervisor,
} from "../process/supervisor/index.js";
import { ChatLog } from "./components/chat-log.js";
import { SearchableSelectList } from "./components/searchable-select-list.js";
import { createLocalShellRunner } from "./tui-local-shell.js";
import { createOverlayHandle } from "./tui-overlay-handle.test-support.js";
import "./tui-overlay.test-support.js";

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: vi.fn(),
}));

function createShellSupervisor(
  spawn: ProcessSupervisor["spawn"] = vi.fn<ProcessSupervisor["spawn"]>(),
) {
  const cleanupScope = vi.fn(async (_scopeKey: string) => {});
  const cancelScope = vi.fn<ProcessSupervisor["cancelScope"]>();
  const supervisor = {
    spawn,
    cancel: vi.fn<ProcessSupervisor["cancel"]>(),
    cancelScope,
    release: vi.fn<ProcessSupervisor["release"]>(async () => undefined),
    acquireScopeCleanup: vi.fn<ProcessSupervisor["acquireScopeCleanup"]>((scopeKey) => async () => {
      cancelScope(scopeKey);
      await cleanupScope(scopeKey);
    }),
  } satisfies ProcessSupervisor;
  return { supervisor, cleanupScope };
}

const harnesses: Array<{ shutdown: () => Promise<void>; runs: Promise<void>[] }> = [];

afterEach(async () => {
  try {
    await Promise.all(harnesses.map((harness) => harness.shutdown()));
  } finally {
    await Promise.allSettled(harnesses.flatMap((harness) => harness.runs));
    harnesses.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function createShellHarness(params?: {
  spawn?: ProcessSupervisor["spawn"];
  supervisor?: ReturnType<typeof createShellSupervisor>;
  log?: ChatLog;
}) {
  const messages: string[] = [];
  const children: Component[] = [];
  const overlayHandle = createOverlayHandle();
  const openOverlay = vi.fn((_component: Component) => overlayHandle);
  const closeOverlay = vi.fn();
  const { supervisor, cleanupScope } = params?.supervisor ?? createShellSupervisor(params?.spawn);
  vi.mocked(getProcessSupervisor).mockReturnValue(supervisor);
  const { ensureLocalExecAllowed, runLocalShellLine, shutdown } = createLocalShellRunner({
    chatLog: {
      get children() {
        return params?.log?.children ?? children;
      },
      addSystem: (line) => {
        messages.push(line);
        if (params?.log) {
          params.log.addSystem(line);
        } else {
          children.push({ render: () => [line], invalidate: () => {} });
        }
      },
    },
    tui: { requestRender: vi.fn() },
    openOverlay,
    closeOverlay,
  });
  const runs: Promise<void>[] = [];
  harnesses.push({ shutdown, runs });
  const getLastSelector = () => {
    const selector = openOverlay.mock.calls.at(-1)?.[0];
    return selector instanceof SearchableSelectList ? selector : null;
  };
  const run = (line: string) => {
    const pending = runLocalShellLine(line);
    runs.push(pending);
    return pending;
  };
  return {
    messages,
    children,
    openOverlay,
    overlayHandle,
    closeOverlay,
    supervisor,
    cleanupScope,
    ensureLocalExecAllowed,
    runLocalShellLine: run,
    approve: (line: string, value = "yes") => {
      const pending = run(line);
      getLastSelector()?.onSelect?.({ value, label: value });
      return pending;
    },
    shutdown,
    getLastSelector,
  };
}

function createSettlingSpawn(params: {
  stdout?: string[];
  stderr?: string[];
  error?: Error;
  settlement?: Promise<void>;
}) {
  return vi.fn<ProcessSupervisor["spawn"]>(async (input) => {
    const activity = { resultSettled: false, lastOutputAtMs: 0 };
    return {
      activity,
      runId: "local-shell-run",
      startedAtMs: 0,
      wait: async () => {
        await params.settlement;
        params.stdout?.forEach((chunk) => input.onStdout?.(chunk));
        params.stderr?.forEach((chunk) => input.onStderr?.(chunk));
        activity.resultSettled = true;
        if (params.error) {
          throw params.error;
        }
        return createRunExit({ durationMs: 0 });
      },
      cancel: vi.fn(),
      detachOutput: vi.fn(),
    } satisfies ManagedRun;
  });
}

describe("createLocalShellRunner", () => {
  it("keeps the command associated with output that fills the real chat log", async () => {
    const settlement = Promise.withResolvers<void>();
    const log = new ChatLog();
    const lines = Array.from({ length: 179 }, (_, index) => `result-${index}`);
    const spawn = createSettlingSpawn({
      stdout: [lines.join("\n")],
      settlement: settlement.promise,
    });
    const harness = createShellHarness({ spawn, log });
    const run = harness.approve("!echo original");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    log.clearAll();
    settlement.resolve();
    await run;
    const rendered = log.render(120).join("\n");
    expect(rendered).toContain("$ echo original");
    expect(rendered).toContain("result-0");
    expect(rendered).toContain("result-178");
    expect(rendered).toContain("exit 0");
  });

  it("bounds a repeated command label and removes terminal controls and line breaks", async () => {
    const settlement = Promise.withResolvers<void>();
    const spawn = createSettlingSpawn({ stdout: ["result"], settlement: settlement.promise });
    const harness = createShellHarness({ spawn });
    const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { configurable: true, value: 32 });
    try {
      const run = harness.approve(`!echo \u001b[31mfirst\nsecond ${"界😀".repeat(80)}`);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      harness.children.length = 0;
      harness.messages.length = 0;
      settlement.resolve();
      await run;
      const label = harness.messages[0]?.split("\n")[0] ?? "";
      expect(label).toContain("[local] $ echo");
      expect(label).not.toContain("\u001b");
      expect(label).not.toContain("\r");
      expect(label).not.toContain("\n");
      expect(visibleWidth(label)).toBeLessThanOrEqual(30);
      expect(harness.messages.at(-1)).toBe("[local] exit 0");
    } finally {
      if (columns) {
        Object.defineProperty(process.stdout, "columns", columns);
      } else {
        Reflect.deleteProperty(process.stdout, "columns");
      }
    }
  });

  it.each([false, true])(
    "reports a completed command after its original row is cleared (%s)",
    async (fail) => {
      const settlement = Promise.withResolvers<void>();
      const spawn = createSettlingSpawn({
        stdout: ["command output"],
        stderr: ["command diagnostic"],
        ...(fail ? { error: new Error("command failed") } : {}),
        settlement: settlement.promise,
      });
      const harness = createShellHarness({ spawn });
      const run = harness.approve("!echo original");
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      harness.children.length = 0;
      harness.messages.length = 0;
      settlement.resolve();
      await run;
      expect(harness.messages.join("\n").split("\n")).toEqual([
        "[local] $ echo original",
        "[local] command output",
        "[local] command diagnostic",
        fail ? "[local] error: command failed" : "[local] exit 0",
      ]);
    },
  );

  it("logs denial on subsequent ! attempts without re-prompting", async () => {
    const harness = createShellHarness();

    await harness.approve("!ls", "no");
    await harness.runLocalShellLine("!pwd");

    expect(harness.messages).toEqual(
      expect.arrayContaining([
        "local shell: not enabled",
        "local shell: not enabled for this session",
      ]),
    );
    expect(harness.openOverlay).toHaveBeenCalledTimes(1);
    expect(harness.supervisor.spawn).not.toHaveBeenCalled();
    expect(harness.closeOverlay).toHaveBeenCalledWith(harness.overlayHandle);
  });

  it("asks once for a queued line and reuses the answer when it runs", async () => {
    const harness = createShellHarness({ spawn: createSettlingSpawn({ stdout: ["ran"] }) });
    const consent = harness.ensureLocalExecAllowed();
    expect(harness.supervisor.spawn).not.toHaveBeenCalled();
    harness.getLastSelector()?.onSelect?.({ value: "yes", label: "yes" });

    await expect(consent).resolves.toBe(true);
    expect(harness.supervisor.spawn).not.toHaveBeenCalled();
    await harness.runLocalShellLine("!queued");
    expect(harness.openOverlay).toHaveBeenCalledTimes(1);
    expect(harness.supervisor.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["full stdout cap", "0".repeat(40_000), "FATAL"],
    ["code point at the tail boundary", "x😀" + "a".repeat(39_994), "tail"],
  ])("preserves stderr after %s", async (_name, stdout, stderr) => {
    const harness = createShellHarness({
      spawn: createSettlingSpawn({ stdout: [stdout], stderr: [stderr] }),
    });
    await harness.approve("!noisy");
    expect(harness.messages).toContain(`[local] ${stderr}`);
    expect(harness.messages.join("\n")).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it("refuses to retarget local commands after the working directory is deleted", async () => {
    vi.spyOn(safeCwd, "tryProcessCwd").mockReturnValue(undefined);
    const harness = createShellHarness();

    await harness.approve("!pwd");
    expect(harness.supervisor.spawn).not.toHaveBeenCalled();
    expect(harness.messages).toContain(
      "local shell: working directory was deleted; cd to an existing directory first",
    );
  });

  it.each(["spawn", "wait"])("orders %s failure before the next command", async (failure) => {
    const spawn = createSettlingSpawn({ stdout: ["second\n"] });
    const error = new Error("synthetic failure");
    if (failure === "spawn") {
      spawn.mockRejectedValueOnce(error);
    } else {
      spawn.mockImplementationOnce(createSettlingSpawn({ error }));
    }
    const harness = createShellHarness({ spawn });
    await harness.approve("!echo first");
    await harness.runLocalShellLine("!echo second");

    expect(harness.messages.filter((message) => message.startsWith("[local]"))).toEqual([
      "[local] $ echo first",
      "[local] error: synthetic failure",
      "[local] $ echo second",
      "[local] second",
      "[local] exit 0",
    ]);
  });

  it("fences a pending approval when shutdown begins", async () => {
    const harness = createShellHarness();
    expect(harness.supervisor.acquireScopeCleanup).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      { processTree: "required-all" },
    );
    const run = harness.runLocalShellLine("!echo late");
    const selector = harness.getLastSelector();

    await harness.shutdown();
    selector?.onSelect?.({ value: "yes", label: "Yes" });
    await run;

    expect(harness.supervisor.spawn).not.toHaveBeenCalled();
    expect(harness.cleanupScope).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(harness.closeOverlay).toHaveBeenCalledWith(harness.overlayHandle);
  });

  it("keeps another TUI instance's settled command scope alive during shutdown", async () => {
    const spawn = createSettlingSpawn({});
    const first = createShellHarness({ spawn });
    const second = createShellHarness({ supervisor: first });

    for (const harness of [first, second]) {
      await harness.approve("!echo alive");
    }

    const firstScope = spawn.mock.calls[0]?.[0].scopeKey;
    const secondScope = spawn.mock.calls[1]?.[0].scopeKey;
    expect(firstScope).toBeDefined();
    expect(secondScope).toBeDefined();
    expect(firstScope).not.toBe(secondScope);
    const shutdown = first.shutdown();
    expect(first.shutdown()).toBe(shutdown);
    await shutdown;

    expect(first.cleanupScope).toHaveBeenCalledExactlyOnceWith(firstScope);
  });
});
