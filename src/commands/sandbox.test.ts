import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxBrowserInfo, SandboxContainerInfo } from "../agents/sandbox/manage.js";

const mocks = vi.hoisted(() => ({
  listSandboxContainers: vi.fn(),
  listSandboxBrowsers: vi.fn(),
  removeSandboxContainer: vi.fn(),
  removeSandboxBrowserContainer: vi.fn(),
}));
const { clackConfirm } = vi.hoisted(() => ({ clackConfirm: vi.fn() }));
// mock-isolation: CLI decisions must not inspect or mutate real sandbox containers.
vi.mock("../agents/sandbox/manage.js", () => mocks);

vi.mock("../cli/local-state-owner.js", () => ({
  runWithLocalStateOwner: async ({
    runLocal,
  }: {
    runLocal: (scope: { assertCurrent: () => void }) => Promise<void>;
  }) => runLocal({ assertCurrent: () => {} }),
}));

vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  confirm: clackConfirm,
}));

import { sandboxListCommand, sandboxRecreateCommand } from "./sandbox.js";

const runtimeFields = {
  sessionKey: "test-session",
  imageMatch: true,
  running: true,
  createdAtMs: 0,
  lastUsedAtMs: 0,
};

function createContainer(overrides: Partial<SandboxContainerInfo> = {}): SandboxContainerInfo {
  const containerName = overrides.containerName ?? "openclaw-sandbox-test";
  return {
    containerName,
    backendId: "docker",
    runtimeLabel: containerName,
    image: "openclaw/sandbox:latest",
    configLabelKind: "Image",
    ...runtimeFields,
    ...overrides,
  };
}

function createBrowser(overrides: Partial<SandboxBrowserInfo>): SandboxBrowserInfo {
  return {
    containerName: "openclaw-browser-test",
    image: "openclaw/browser:latest",
    ...runtimeFields,
    cdpPort: 9222,
    noVncPort: 5900,
    ...overrides,
  };
}

let originalExitCode: typeof process.exitCode;
const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;

function setStdin(stream: PassThrough) {
  Object.defineProperty(process, "stdin", { configurable: true, get: () => stream });
}

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  setStdin(Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() }));
  mocks.listSandboxContainers.mockResolvedValue([]);
  mocks.listSandboxBrowsers.mockResolvedValue([]);
  clackConfirm.mockResolvedValue(true);
});
afterEach(() => {
  process.exitCode = originalExitCode;
  Object.defineProperty(process, "stdin", originalStdin);
});

function expectOutput(kind: "log" | "error", ...texts: string[]) {
  const output = runtime[kind].mock.calls.map(([message]) => String(message)).join("\n");
  for (const text of texts) {
    expect(output).toContain(text);
  }
  return output;
}

function list(options: Partial<Parameters<typeof sandboxListCommand>[0]> = {}) {
  return sandboxListCommand({ browser: false, json: false, ...options }, runtime);
}

function recreate(options: Partial<Parameters<typeof sandboxRecreateCommand>[0]>) {
  return sandboxRecreateCommand({ all: false, browser: false, force: false, ...options }, runtime);
}

describe("sandboxListCommand", () => {
  it.each([false, true])(
    "renders runtime state and mismatch advice (browser=%s)",
    async (browser) => {
      const create = browser ? createBrowser : createContainer;
      const selected = browser ? mocks.listSandboxBrowsers : mocks.listSandboxContainers;
      const now = Date.now();
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(now);
      selected.mockResolvedValue([
        create({ containerName: "running", createdAtMs: now - 3_600_000, lastUsedAtMs: now }),
        create({ containerName: "stopped", imageMatch: false, running: false }),
      ]);
      await list({ browser });
      expectOutput(
        "log",
        browser ? "🌐 Sandbox Browser Containers" : "📦 Sandbox Runtimes",
        "running",
        "stopped",
        "Status:  🟢 running",
        "Status:  ⚫ stopped",
        "Age:     1h",
        "Idle:    0s",
        "Age:     unknown",
        "Idle:    unknown",
        `${browser ? "openclaw/browser" : "openclaw/sandbox"}:latest ✓`,
        `${browser ? "openclaw/browser" : "openclaw/sandbox"}:latest ⚠️  mismatch`,
        "Total: 2 (1 running)",
        "1 runtime(s) with config mismatch detected.",
        `sandbox recreate --all${browser ? " --browser" : ""}' to update all runtimes.`,
      );
      if (browser) {
        expectOutput("log", "CDP:     9222");
      }
    },
  );

  it("should display message when no containers found", async () => {
    await list();

    expect(runtime.log).toHaveBeenCalledWith("No sandbox runtimes found.");
  });
  it("preserves the container JSON report", async () => {
    const container = createContainer({ imageMatch: false });
    const browserContainer = createBrowser({ imageMatch: false });
    mocks.listSandboxContainers.mockResolvedValue([container]);
    mocks.listSandboxBrowsers.mockResolvedValue([browserContainer]);

    await list({ json: true });

    expect(runtime.log).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(runtime.log.mock.calls[0]?.[0]);
    expect(parsed).toStrictEqual({ containers: [container], browsers: [] });
  });
});

describe("sandboxRecreateCommand", () => {
  const missingScope =
    "Choose the sandbox scope: --all, --runtime <name>, --session <key>, or --agent <id>";
  const scopes = [
    { browser: false, command: "sandbox list" },
    { browser: true, command: "sandbox list --browser" },
  ];
  it.each([
    [{}, missingScope, "sandbox list to inspect active runtimes first."],
    [{ browser: true }, missingScope, "sandbox list --browser to inspect active runtimes first."],
    [
      { all: true, session: "test" },
      "Choose only one sandbox scope: --all, --runtime, --session, or --agent.",
      undefined,
    ],
    [
      { all: true, originalDockerDaemon: "original" },
      "--original-docker-daemon requires --runtime",
      undefined,
    ],
    [
      { runtime: "previous-shared", originalDockerDaemon: "" },
      "--original-docker-daemon requires --runtime",
      undefined,
    ],
    [
      { all: true, originalPodmanStore: "/original/store" },
      "--original-podman-store requires --runtime",
      undefined,
    ],
    [
      { runtime: "previous-shared", originalPodmanStore: "relative" },
      "--original-podman-store requires --runtime",
      undefined,
    ],
    [
      { runtime: "previous-shared", originalPodmanStore: "/original/store", browser: true },
      "Use it without --browser or --original-docker-daemon.",
      undefined,
    ],
    [
      {
        runtime: "previous-shared",
        originalPodmanStore: "/original/store",
        originalDockerDaemon: "original",
      },
      "Use it without --browser or --original-docker-daemon.",
      undefined,
    ],
  ] as const)("rejects invalid scopes: %j", async (options, message, advice) => {
    await recreate(options);
    expectOutput("error", message);
    if (advice) {
      expectOutput("error", advice);
    }
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.listSandboxContainers).not.toHaveBeenCalled();
    expect(mocks.listSandboxBrowsers).not.toHaveBeenCalled();
  });
  it.each([
    { options: { runtime: "", all: true }, flag: "--runtime" },
    { options: { runtime: "  " }, flag: "--runtime" },
    { options: { agent: "" }, flag: "--agent" },
    { options: { agent: "   ", all: true }, flag: "--agent" },
    { options: { session: "" }, flag: "--session" },
    { options: { session: "   ", all: true }, flag: "--session" },
    {
      options: { all: true, session: "test-session", agent: "" },
      flag: "--agent",
    },
  ])("rejects blank scope options before scope selection: %j", async ({ options, flag }) => {
    await recreate({ force: true, ...options });
    expectOutput("error", `${flag} must not be blank.`);
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.listSandboxContainers).not.toHaveBeenCalled();
    expect(mocks.listSandboxBrowsers).not.toHaveBeenCalled();
    expect(mocks.removeSandboxContainer).not.toHaveBeenCalled();
    expect(mocks.removeSandboxBrowserContainer).not.toHaveBeenCalled();
    expect(clackConfirm).not.toHaveBeenCalled();
  });
  it("selects agent descendants but excludes unrelated sessions", async () => {
    const removed = ["agent:work", "agent:work:subtask"];
    const containers = [...removed, "test-session"].map((sessionKey) =>
      createContainer({ sessionKey, containerName: sessionKey }),
    );
    mocks.listSandboxContainers.mockImplementation(async ({ matches }) =>
      containers.filter(matches),
    );
    await recreate({ agent: "work", force: false });
    expect(mocks.removeSandboxContainer.mock.calls).toEqual(removed.map((name) => [name]));
    expectOutput("log", `${removed.length} removed, 0 failed`);
    expect(clackConfirm).toHaveBeenCalledOnce();
    expect(mocks.listSandboxBrowsers).not.toHaveBeenCalled();
  });

  it.each([{ originalDockerDaemon: "original" }, { originalPodmanStore: "/original/store" }])(
    "removes one named runtime when several use the shared scope (%j)",
    async (confirmation) => {
      const containers = ["previous-shared", "current-shared"].map((containerName) =>
        createContainer({ containerName, sessionKey: "shared" }),
      );
      mocks.listSandboxContainers.mockImplementation(async ({ matches }) =>
        containers.filter(matches),
      );
      await recreate({ runtime: "previous-shared", ...confirmation, force: true });
      expect(mocks.removeSandboxContainer.mock.calls).toEqual([
        ["previous-shared", expect.any(Function), { signal: undefined, ...confirmation }],
      ]);
    },
  );

  it.each(scopes)(
    "handles redirected confirmation and missing input (browser=$browser)",
    async ({ browser, command }) => {
      const { confirm } = await vi.importActual<typeof import("@clack/prompts")>("@clack/prompts");
      clackConfirm.mockImplementation(confirm);
      const container = createContainer();
      const browserContainer = createBrowser({});
      mocks.listSandboxContainers.mockResolvedValue([container]);
      mocks.listSandboxBrowsers.mockResolvedValue([browserContainer]);
      const remove = browser ? mocks.removeSandboxBrowserContainer : mocks.removeSandboxContainer;
      const input = async (answer: string) => {
        const stream = new PassThrough();
        setStdin(stream);
        stream.end(answer);
        await recreate({ all: true, browser });
      };
      for (const answer of ["", "x", "maybe\n", "\r\n", "yes please\n"]) {
        await input(answer);
        expectOutput(
          "error",
          "needs a confirmation answer",
          `${command} to inspect active runtimes`,
          "--force",
        );
        expect(process.exitCode).toBe(1);
        expect(remove).not.toHaveBeenCalled();
        process.exitCode = undefined;
        runtime.error.mockClear();
      }
      for (const answer of ["n\n", "NO\r\n", "\u0003"]) {
        runtime.log.mockClear();
        await input(answer);
        expectOutput("log", "Cancelled.");
        expect(runtime.error).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
      }
      const pending = Object.assign(new PassThrough(), { unref: vi.fn() });
      setStdin(pending);
      runtime.log.mockClear();
      const interrupted = recreate({ all: true, browser });
      try {
        pending.write("partial\u0003");
        await vi.waitFor(() => expect(runtime.log).toHaveBeenCalledWith("Cancelled."));
      } finally {
        pending.end();
        await interrupted;
      }
      expect(pending.unref).toHaveBeenCalledOnce();
      expect(runtime.error).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      await input("y");
      await input("YES\r\n");
      const name = browser ? browserContainer.containerName : container.containerName;
      expect(remove.mock.calls).toEqual([[name], [name]]);
      expect(process.exitCode).toBeUndefined();
      await recreate({ all: true, browser, force: true });
      expect(clackConfirm).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    { label: "Ctrl-D", keys: "\u0004", missing: true },
    { label: "Ctrl-D followed by y", keys: "\u0004y", missing: true },
    { label: "Ctrl-C", keys: "\u0003", missing: false },
  ])("handles terminal $label before removing a runtime", async ({ keys, missing }) => {
    const { confirm } = await vi.importActual<typeof import("@clack/prompts")>("@clack/prompts");
    clackConfirm.mockImplementation(confirm);
    mocks.listSandboxContainers.mockResolvedValue([createContainer()]);
    const terminal = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    setStdin(terminal);
    using output = vi.spyOn(process.stdout, "write");
    output.mockImplementation(() => true);
    const attempt = recreate({ all: true });
    await vi.waitFor(() => expect(terminal.listenerCount("keypress")).toBeGreaterThan(0));
    terminal.write(keys);
    await attempt;
    if (missing) {
      expectOutput("error", "needs a confirmation answer", "--force");
      expect(process.exitCode).toBe(1);
    } else {
      expectOutput("log", "Cancelled.");
      expect(process.exitCode).toBeUndefined();
    }
    expect(mocks.removeSandboxContainer).not.toHaveBeenCalled();
  });

  it.each(scopes)("preserves browser=$browser in no-match advice", async ({ browser, command }) => {
    await recreate({ all: true, browser });

    expectOutput(
      "log",
      "No sandbox runtimes found matching the criteria.",
      `${command} to inspect active runtimes.`,
    );
    expect(clackConfirm).not.toHaveBeenCalled();
    expect(mocks.removeSandboxContainer).not.toHaveBeenCalled();
    expect(mocks.removeSandboxBrowserContainer).not.toHaveBeenCalled();
  });

  it.each(scopes)("reports $browser removal failures", async ({ browser, command }) => {
    mocks.listSandboxContainers.mockResolvedValue([
      createContainer({ containerName: "success" }),
      createContainer({ containerName: "failure", running: false }),
    ]);
    mocks.listSandboxBrowsers.mockResolvedValue([
      createBrowser({ containerName: "success" }),
      createBrowser({ containerName: "failure" }),
    ]);
    const remove = browser ? mocks.removeSandboxBrowserContainer : mocks.removeSandboxContainer;
    remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Removal failed"));

    await recreate({ all: true, browser, force: true });

    expect(remove.mock.calls).toEqual([["success"], ["failure"]]);
    expect(clackConfirm).not.toHaveBeenCalled();
    if (!browser) {
      expect(runtime.log.mock.calls.flat()).toEqual([
        "\nSandbox runtimes to be recreated:\n",
        "📦 Sandbox Runtimes:",
        "  - success [docker] (running)",
        "  - failure [docker] (stopped)",
        "\nTotal: 2 runtime(s)",
        "\nRemoving sandbox runtimes...\n",
        "✓ Removed success",
        "\nDone: 1 removed, 1 failed",
        "\nRuntimes will be automatically recreated when the agent is next used.",
      ]);
    }
    const errorOutput = expectOutput(
      "error",
      "Failed to remove failure: Removal failed.",
      `${command} to inspect what remains.`,
    );
    expect(errorOutput.match(/to inspect what remains\./gu)).toHaveLength(1);
    expectOutput("log", "✓ Removed", "1 removed, 1 failed", "automatically recreated");
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });
});
